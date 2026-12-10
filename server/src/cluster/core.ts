/**
 * The state every Cluster module works on and the helpers they all need: the database, the resolved
 * options, the per-node and per-task maps, the keyed queues that serialize work, and the tracking of
 * background writes that close() drains. The behaviour lives in the sibling modules; this is only the
 * core they share.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_IDLE_TIMEOUT_MS } from "@crh/protocol";
import type { Selectable } from "kysely";
import type { Audit, AuditInput } from "../audit/audit.ts";
import type { LibraryBackend } from "../library/backend.ts";
import type { TransferContext } from "../library/transfer-location.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { MetricsSink } from "../metrics/collector.ts";
import type { RuleRef } from "../policy/store.ts";
import { AuthorizationSigningKeyStore } from "../privilege/key.ts";
import type { Db } from "../storage/db.ts";
import type { TasksTable } from "../storage/schema.ts";
import { KeyedQueue } from "../util/keyed-queue.ts";
import { KeyedReconciler } from "../util/keyed-reconciler.ts";
import { ReadAnchors } from "../util/read-anchors.ts";
import type { GroupBudget } from "./batch-output.ts";
import type { DataTransfer } from "./data-transfer.ts";
import type { NodeLink } from "./links.ts";
import type { Live } from "./live-output.ts";
import { getNode, type NodeRow } from "./nodes.ts";
import type { SshConnection } from "./ssh-runner.ts";
import { TASK_QUEUE_LABEL } from "./task-rows.ts";
import type { TerminalSink } from "./terminal-link.ts";
import { TransferScheduler } from "./transfer-scheduler.ts";
import {
	type Actor,
	type ClusterOptions,
	NODE_OFFLINE_GRACE_MS,
	type TaskView,
	UNKNOWN_OUTPUT_KEEP_MS,
} from "./types.ts";

const log = getServerLogger("cluster");

/** A node that is ready to take a task.start, with its current connection (none for SSH). */
export interface ReadyNode {
	node: NodeRow;
	link?: NodeLink;
}

/** The timestamp every write of a state change records, as the database keeps it. */
export function now(): string {
	return new Date().toISOString();
}

/** One Cluster's shared state; the modules take it as their first argument. */
export class ClusterCore {
	readonly db: Db;
	/** How long a node may stay disconnected before its tasks are reported unknown (doc/design/execution.md "Reconnect"). */
	readonly graceMs: number;
	/** How long a task waits for its offline node before failing node_offline. */
	readonly nodeOfflineGraceMs: number;
	readonly unknownKeepMs: number;
	/** TaskInput chunk size; one frame stays under MAX_FRAME_BYTES. */
	readonly chunkBytes: number;
	readonly idleMs: number;
	readonly sshRoute: ClusterOptions["sshRoute"];
	readonly audit: Audit | undefined;
	/** The signing keys crhs may use; `add`/`delete` update it live (doc/design/privilege.md "Authorization signing key"). */
	readonly signingKeys: AuthorizationSigningKeyStore;
	/** System settings, read per event so a clock_warn change applies without a restart. */
	readonly settings: ClusterOptions["settings"];
	readonly #clockWarnMs: number;

	/** Called once for every task that starts waiting for approval (Auto Review hooks in here). */
	onAwaitingApproval: ((task: TaskView, signal?: AbortSignal) => Promise<void>) | undefined;
	/**
	 * Whether Auto Review will judge a request on this chain (its root preset and model are resolved here), so
	 * the row that enters awaiting approval already carries the pending-review marker.
	 */
	onReviewPlanned: ((chain: RuleRef[] | null) => Promise<boolean>) | undefined;
	/** Called after a task starts waiting or its approval state/handler changes (the runtime refreshes its inbox). */
	onChange: ((actorId: string) => void) | undefined;
	/** Called on every task state change, after the waiters are woken (the job layer projects the task's job). */
	onTaskChanged: ((taskId: string) => void) | undefined;
	/** Called when a member's signature wait moves a group between running and awaiting_authorization. */
	onGroupChanged: ((groupId: string) => void) | undefined;

	/** The live connection of each node (one at a time). */
	readonly links = new Map<string, NodeLink>();
	/**
	 * The pooled SSH connection of each SSH node, created on its first task: a connection cache whose entry
	 * lives as long as the session, so not SingleFlight (that forgets the entry when creation settles).
	 */
	readonly sshSessions = new Map<string, Promise<SshConnection>>();
	/** The settled session behind each pooled entry, for closing a node's connection without racing a dial. */
	readonly sshConnections = new Map<string, SshConnection>();
	/**
	 * The route generation of each SSH node, bumped when its route changes. A connection created for an older
	 * generation is closed instead of pooled, so a task cannot cache the route it read before the change.
	 */
	readonly sshRouteGenerations = new Map<string, number>();
	/** The abort of each running SSH task, so a cancel can stop it. */
	readonly sshCancels = new Map<string, AbortController>();
	/** Where earlier read pages ended, for SSH nodes and libraries (doc/design/agent-runtime.md "Read anchors"). */
	readonly readAnchors = new ReadAnchors();
	/** A task between dispatch and its recorded end: output accumulates here, not in the database. */
	readonly live = new Map<string, Live>();
	/** One output budget per running `text` group, created lazily (doc/design/execution.md "Output"). */
	readonly budgets = new Map<string, GroupBudget>();
	/** The grace timer of a node that has no connection. */
	readonly graceTimers = new Map<string, NodeJS.Timeout>();
	/** Drops the kept output of an unknown task after UNKNOWN_OUTPUT_KEEP_MS. */
	readonly unknownTimers = new Map<string, NodeJS.Timeout>();
	/** The actor of a cancel in flight, named by the task.finished audit event that ends it. */
	readonly cancelledBy = new Map<string, Actor>();
	/** The waiters of waitTask, woken on every state change. */
	readonly waiters = new Map<string, Set<() => void>>();
	/** Tasks waiting for a node's link to change (the offline grace). */
	readonly linkWaiters = new Map<string, Set<() => void>>();
	/** Serializes database updates per task, since frames are handled asynchronously. */
	readonly taskQueue = new KeyedQueue(TASK_QUEUE_LABEL);
	/** Serializes trust.summary processing per node, so a rejection never plans against an older report. */
	readonly trustQueue = new KeyedQueue("trust queue");
	/**
	 * The authorization sync passes, one unit (a task group, or a task in none) at a time
	 * (doc/design/privilege.md "Authorization path"). Never awaited inside a task turn or a pass.
	 */
	readonly authorizationSync = new KeyedReconciler<void>();
	/** The timer that syncs a unit again when its sign payload is due for a refresh, by unit key. */
	readonly authorizationRefresh = new Map<string, NodeJS.Timeout>();
	/**
	 * The owner's rejection of a task group's authorization while the group still runs, as TaskGroups
	 * records it: a member that waits again is rejected instead of planned. A group's run does not
	 * outlive the process, so neither does this.
	 */
	groupRejection: ((groupId: string) => { reason: string; by: Actor } | undefined) | undefined;
	/** The staging directory of file plane transfers (doc/design/library.md "File plane"). */
	readonly transferRoot: string;
	/** How long a data connection may stay silent before its transfer fails (DATA_IDLE_TIMEOUT_MS). */
	readonly dataIdleTimeoutMs: number;
	/** The library object backend, used by library transfer locations. */
	readonly libraryBackend: LibraryBackend | undefined;
	/** The per-node and global transfer slots (doc/design/library.md "Data connections"). */
	readonly transferScheduler: TransferScheduler;
	/** The terminal subsystem's event sink, installed once at startup (doc/design/pty.md). */
	terminals: TerminalSink | undefined;
	/** The host metrics collector's event sink, installed once at startup (doc/design/metrics.md "Collection"). */
	metrics: MetricsSink | undefined;
	/** The live data connection of each transfer task. */
	readonly dataTransfers = new Map<string, DataTransfer>();
	/** The transfer id of every live transfer task on this process: a transfer id opens one data connection. */
	readonly usedTransfers = new Set<string>();
	/** Set when close() begins: no connection is attached and no task starts afterwards. */
	closing = false;
	/** Set by endWaits(): every current and later waitTask returns the current view at once. */
	waitsEnded = false;
	/** Fire-and-forget writes started by the connection and close paths; close() waits for them. */
	readonly pending = new Set<Promise<void>>();
	/** The turn violations already logged; production logs each call site once, never crashes. */
	readonly #turnWarnings = new Set<string>();

	constructor(db: Db, options: ClusterOptions = {}) {
		this.db = db;
		this.graceMs = options.reconnectGraceMs ?? 120_000;
		this.nodeOfflineGraceMs = options.nodeOfflineGraceMs ?? NODE_OFFLINE_GRACE_MS;
		this.unknownKeepMs = options.unknownOutputKeepMs ?? UNKNOWN_OUTPUT_KEEP_MS;
		this.chunkBytes = options.inputChunkBytes ?? 48 * 1024;
		this.idleMs = options.idleTimeoutMs ?? 90_000;
		this.sshRoute = options.sshRoute;
		this.audit = options.audit;
		this.signingKeys = options.signingKeys ?? AuthorizationSigningKeyStore.fromKey(options.authorizationKey);
		this.settings = options.settings;
		this.transferRoot = options.transferRoot ?? join(tmpdir(), "crhs-staging");
		this.dataIdleTimeoutMs = options.dataIdleTimeoutMs ?? DATA_IDLE_TIMEOUT_MS;
		this.libraryBackend = options.libraryBackend;
		this.transferScheduler = new TransferScheduler(options.transferLimits);
		this.#clockWarnMs = options.clockWarnMs ?? 60_000;
	}

	/** The context a stored transfer location opens against. */
	transferContext(): TransferContext {
		return {
			root: this.transferRoot,
			db: this.db,
			...(this.libraryBackend ? { backend: this.libraryBackend } : {}),
		};
	}

	/** The current clock warning threshold: System settings when present, the static fallback otherwise. */
	get clockWarnMs(): number {
		return this.settings?.current().clockWarnMs ?? this.#clockWarnMs;
	}

	/**
	 * Tracks a fire-and-forget write: a failure is logged instead of becoming an unhandled rejection,
	 * and close() waits for the write before the database is destroyed.
	 */
	background(what: string, work: Promise<unknown>): void {
		const tracked: Promise<void> = work
			.catch((err: unknown) => log.error("{what}: {error}", { what, error: err }))
			.then(() => {
				this.pending.delete(tracked);
			});
		this.pending.add(tracked);
	}

	/** Fire-and-forget audit write that close() waits for. */
	auditLater(input: AuditInput): void {
		if (this.audit) this.background(`audit: failed to record ${input.action}`, this.audit.record(input));
	}

	/**
	 * Tracks an in-flight protocol handler so close() waits for its writes, but returns the handler's own
	 * promise: the peer still handles its errors exactly as before.
	 */
	trackHandler<T>(work: Promise<T>): Promise<T> {
		const tracked: Promise<void> = work.then(
			() => {
				this.pending.delete(tracked);
			},
			() => {
				this.pending.delete(tracked);
			},
		);
		this.pending.add(tracked);
		return work;
	}

	/**
	 * A task queue turn only reads the row, decides and writes it. A path that would wait for a
	 * node (`waitNodeReady`) or send a request that waits for an answer (`task.start`) calls this first. Under tests it throws, so a regression fails the suite; in
	 * production it is logged once with a stack and the work continues (a violation must never crash
	 * the cluster).
	 */
	assertOutsideTaskTurn(what: string): void {
		if (!this.taskQueue.inTurn()) return;
		const message = `${what} inside a task queue turn`;
		if (process.env.VITEST) throw new Error(message);
		if (this.#turnWarnings.has(what)) return;
		this.#turnWarnings.add(what);
		log.error("{message}\n{stack}", { message, stack: new Error(message).stack ?? "" });
	}

	async row(id: string): Promise<Selectable<TasksTable> | undefined> {
		return this.db.selectFrom("tasks").selectAll().where("id", "=", id).executeTakeFirst();
	}

	notify(id: string): void {
		for (const w of this.waiters.get(id) ?? []) w();
		this.waiters.delete(id);
		this.onTaskChanged?.(id);
	}

	/** Wakes the tasks waiting for this node's link (attach, detach, hello ready, trust report). */
	notifyLink(nodeId: string): void {
		const waiters = this.linkWaiters.get(nodeId);
		if (!waiters) return;
		this.linkWaiters.delete(nodeId);
		for (const wake of [...waiters]) wake();
	}

	/** Waits for a node's link to change, at most `timeoutMs`; the offline grace also polls. */
	waitLink(nodeId: string, timeoutMs: number): Promise<void> {
		return new Promise<void>((resolve) => {
			const waiters = this.linkWaiters.get(nodeId) ?? new Set<() => void>();
			this.linkWaiters.set(nodeId, waiters);
			const done = () => {
				clearTimeout(timer);
				waiters.delete(done);
				// A timed-out wait must not leave an empty set behind: nothing would remove it until the next
				// link change, and a node that is never seen again would keep one.
				if (waiters.size === 0 && this.linkWaiters.get(nodeId) === waiters) this.linkWaiters.delete(nodeId);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			waiters.add(done);
		});
	}

	/** A node that is ready right now, without waiting: an online link (or an SSH route). */
	readyNodeNow(nodeId: string): Promise<ReadyNode | undefined> {
		return this.#readyNode(nodeId);
	}

	/** A node ready to take a task.start: at once when it is connected, else after waitNodeReady. */
	async readyNode(nodeId: string): Promise<ReadyNode | undefined> {
		return (await this.readyNodeNow(nodeId)) ?? (await this.waitNodeReady(nodeId));
	}

	/**
	 * Waits up to NODE_OFFLINE_GRACE_MS for a node to be ready to take a task.start: an active,
	 * ready link. SSH nodes have no
	 * connection to wait for: they are ready while a route exists. Returns undefined when the grace
	 * ran out, the server is closing or waits were ended.
	 */
	async waitNodeReady(nodeId: string): Promise<ReadyNode | undefined> {
		this.assertOutsideTaskTurn("waitNodeReady");
		// An SSH node has no standing connection to wait for: without a route it can never become ready, so
		// fail at once instead of polling for the whole grace (doc/design/execution.md "Node offline").
		const node = await getNode(this.db, nodeId);
		if (node?.transport === "ssh" && this.sshRoute === undefined) return undefined;
		const deadline = Date.now() + this.nodeOfflineGraceMs;
		for (;;) {
			const ready = await this.#readyNode(nodeId);
			if (ready) return ready;
			if (this.closing || this.waitsEnded) return undefined;
			const left = deadline - Date.now();
			if (left <= 0) return undefined;
			// A link change wakes the wait at once; the short timer catches a status change in the database.
			await this.waitLink(nodeId, Math.min(left, 250));
		}
	}

	async #readyNode(nodeId: string): Promise<ReadyNode | undefined> {
		const node = await getNode(this.db, nodeId);
		if (!node) return undefined;
		if (node.transport === "ssh") {
			return node.status === "active" && this.sshRoute !== undefined ? { node } : undefined;
		}
		const link = this.links.get(nodeId);
		if (node.status !== "active" || !link || link.conn.closed || !link.ready) return undefined;
		return { node, link };
	}

	/**
	 * Ends every waitTask at once without closing anything: each returns the task's current view, and so does
	 * every waitTask started afterwards. Shutdown calls it after the agent runtime closes, so a handler holding
	 * a long wait (an HTTP `wait`, an MCP tool call) returns and its request can finish (main.ts). An agent tool
	 * call is ended by the Harness through its signal instead: ending its wait would record an outcome for it.
	 */
	endWaits(): void {
		if (this.waitsEnded) return;
		this.waitsEnded = true;
		for (const waiters of [...this.waiters.values()]) for (const wake of [...waiters]) wake();
		this.waiters.clear();
		for (const nodeId of [...this.linkWaiters.keys()]) this.notifyLink(nodeId);
	}

	/** Waits until the pending background writes and the keyed task queues have settled. */
	async drain(): Promise<void> {
		for (;;) {
			const pending = [...this.pending, ...this.taskQueue.pending, ...this.trustQueue.pending];
			if (pending.length === 0) return;
			await Promise.all(pending);
			if (this.pending.size === 0 && this.taskQueue.size === 0 && this.trustQueue.size === 0) return;
		}
	}
}
