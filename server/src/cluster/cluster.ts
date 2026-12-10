/**
 * The Cluster: crhs's execution plane, the node connections and the task state machine
 * (doc/design/execution.md, doc/design/privilege.md). This class is the facade the rest of crhs programs
 * against; the work is done by the modules next to it:
 *
 * - `core.ts`: the state and helpers every module shares;
 * - `links.ts`: node connections, hello, the reconnect grace;
 * - `trust-cache.ts`: the trust reports;
 * - `authorization-flow.ts`: the authorization of privileged tasks (the entry points of `authorization/`);
 * - `ssh-runner.ts`: SSH nodes;
 * - `task-state.ts`: the task state machine (the entry points of `task-dispatch.ts`, `task-end.ts`,
 *   `task-approval.ts`, `task-wait.ts` and `live-output.ts`);
 * - `approval.ts`: what the approval of a task and of a task group share.
 */
import type { TransportCiphers } from "@crh/noise";
import type { DataConnectionInit, NodeStatus, TaskSpec } from "@crh/protocol";
import type { WebSocket } from "ws";
import type { SessionUser } from "../auth/sessions.ts";
import type { LibraryBackend } from "../library/backend.ts";
import type { TransferContext, TransferLocationJson } from "../library/transfer-location.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { MetricsHost } from "../metrics/collector.ts";
import type { Evaluation } from "../policy/rules.ts";
import type { RuleRef } from "../policy/store.ts";
import type { SubmittedAuthorization } from "../privilege/submission.ts";
import type { Db } from "../storage/db.ts";
import type { ReadAnchors } from "../util/read-anchors.ts";
import type { ApprovalReview } from "./approval.ts";
import * as authorizations from "./authorization-flow.ts";
import type { NodeConnection } from "./connection.ts";
import { ClusterCore } from "./core.ts";
import { acceptDataConnection } from "./data-transfer.ts";
import {
	type PullFileInput,
	type PullLibraryFileInput,
	type PushFileInput,
	type PushLibraryFileInput,
	pullFile,
	pullLibraryFile,
	pushFile,
	pushLibraryFile,
	stageBytesForPush,
	stageLibrarySource,
	stagingLocation,
} from "./file-plane.ts";
import * as links from "./links.ts";
import { getNode, type NodeRow } from "./nodes.ts";
import { closeSsh, closeSshNode, dropPooledSshSession, pooledSshSession } from "./ssh-runner.ts";
import { abandonReview as abandonTaskReview } from "./task-approval.ts";
import * as tasks from "./task-state.ts";
import {
	planTerminalAuthorization,
	type TerminalAuthorizationPlan,
	type TerminalNodeLink,
	type TerminalPlanInput,
	type TerminalSink,
	terminalNodeLink,
} from "./terminal-link.ts";
import type {
	Actor,
	ApprovalDecision,
	ApprovalExpect,
	ClusterOptions,
	CreateTaskInput,
	DecisionResult,
	TaskView,
} from "./types.ts";

const log = getServerLogger("cluster");

export { countOutputLines } from "./output.ts";
export { EMPTY_INPUT_REF, operationOfJson, specFromRow, summarize } from "./spec.ts";
export type {
	Actor,
	AgentRequest,
	ApprovalDecision,
	ApprovalExpect,
	ApprovalRecord,
	ClusterOptions,
	CreateTaskInput,
	DecisionResult,
	TaskView,
} from "./types.ts";
export {
	AUTHORIZATION_CODES,
	AUTHORIZATION_WAIT_MS,
	NODE_OFFLINE_GRACE_MS,
	TASK_CANCELLED_CODE,
	TERMINAL,
	UNKNOWN_OUTPUT_KEEP_MS,
} from "./types.ts";

/**
 * The Cluster core's execution side: node connections, task dispatch, the task state machine and its
 * failure semantics. See doc/design/execution.md.
 */
export class Cluster {
	readonly #core: ClusterCore;

	constructor(db: Db, options: ClusterOptions = {}) {
		this.#core = new ClusterCore(db, options);
	}

	/** Called once for every task that starts waiting for approval (Auto Review hooks in here). */
	get onAwaitingApproval(): ((task: TaskView, signal?: AbortSignal) => Promise<void>) | undefined {
		return this.#core.onAwaitingApproval;
	}

	set onAwaitingApproval(hook: ((task: TaskView, signal?: AbortSignal) => Promise<void>) | undefined) {
		this.#core.onAwaitingApproval = hook;
	}

	/** Whether Auto Review will judge a request on this chain; the row gets the pending marker before it is written. */
	get onReviewPlanned(): ((chain: RuleRef[] | null) => Promise<boolean>) | undefined {
		return this.#core.onReviewPlanned;
	}

	set onReviewPlanned(hook: ((chain: RuleRef[] | null) => Promise<boolean>) | undefined) {
		this.#core.onReviewPlanned = hook;
	}

	/** Whether Auto Review will judge a request on this chain (see `onReviewPlanned`). */
	async willReview(chain: RuleRef[] | null): Promise<boolean> {
		return (await this.#core.onReviewPlanned?.(chain)) ?? false;
	}

	/** Drops a pending Auto Review marker when the review will not run; the task then waits for the user. */
	abandonReview(id: string): Promise<void> {
		return abandonTaskReview(this.#core, id);
	}

	/** Called on every task state change, after the waiters are woken (the job layer projects the task's job). */
	get onTaskChanged(): ((taskId: string) => void) | undefined {
		return this.#core.onTaskChanged;
	}

	set onTaskChanged(hook: ((taskId: string) => void) | undefined) {
		this.#core.onTaskChanged = hook;
	}

	/** Called when a task's group changes state through its member's signature wait (the job layer projects it). */
	get onGroupChanged(): ((groupId: string) => void) | undefined {
		return this.#core.onGroupChanged;
	}

	set onGroupChanged(hook: ((groupId: string) => void) | undefined) {
		this.#core.onGroupChanged = hook;
	}

	/** Called after a task starts waiting or its approval state/handler changes (the runtime refreshes its inbox). */
	get onChange(): ((actorId: string) => void) | undefined {
		return this.#core.onChange;
	}

	set onChange(hook: ((actorId: string) => void) | undefined) {
		this.#core.onChange = hook;
	}

	isConnected(nodeId: string): boolean {
		return links.isConnected(this.#core, nodeId);
	}

	/** Whether the cached trust report of the node came from the current connection (otherwise it is stale). */
	trustFresh(nodeId: string): boolean {
		return links.trustFresh(this.#core, nodeId);
	}

	/**
	 * Settles the tasks a previous process left unfinished (doc/design/execution.md "Reconnect"). A client
	 * node's dispatched or running tasks are treated as detached now, so the reconnect grace they get is
	 * the same as after a disconnect: a node that comes back within it resolves them through hello, and
	 * one that does not leaves them `unknown`. An SSH node has no connection to resume: its tasks are
	 * `unknown(connection_lost)` at once. Called at startup, before any node connects.
	 */
	recover(): Promise<void> {
		return links.recover(this.#core);
	}

	/** Whether close() has begun; new connections are refused and no task starts afterwards. */
	get closing(): boolean {
		return this.#core.closing;
	}

	/** Whether endWaits() has run: waitTask no longer sleeps and the catalog wait loops stop. */
	get waitsEnded(): boolean {
		return this.#core.waitsEnded;
	}

	/**
	 * Ends every waitTask at once without closing anything: each returns the task's current view, and so does
	 * every waitTask started afterwards. Shutdown calls it after the agent runtime closes, so a handler holding
	 * a long wait (an HTTP `wait`, an MCP tool call) returns and its request can finish (main.ts). An agent tool
	 * call is ended by the Harness through its signal instead: ending its wait would record an outcome for it.
	 */
	endWaits(): void {
		this.#core.endWaits();
	}

	/**
	 * Closes an SSH node's pooled connection, e.g. after its route changed: the next task dials the new
	 * route, and tasks running on the old connection end as `unknown` through the session's close.
	 */
	closeSshNode(nodeId: string): void {
		closeSshNode(this.#core, nodeId);
	}

	/** Called by AgentServer after a successful handshake. */
	attach(conn: NodeConnection, node: NodeRow, clientIp?: string): void {
		links.attach(this.#core, conn, node, clientIp);
	}

	/** Installs the terminal subsystem's event sink; called once when the service is created. */
	setTerminalSink(sink: TerminalSink): void {
		this.#core.terminals = sink;
	}

	/**
	 * The host metrics collector's view of the cluster (doc/design/metrics.md "Collection"): the link
	 * state and its reconnect grace, the pooled SSH connection, and the link event sink. The collector
	 * lives in metrics/ and only sees this interface, so the rest of the cluster's state stays private.
	 */
	metricsHost(): MetricsHost {
		const core = this.#core;
		return {
			graceMs: core.graceMs,
			link: (nodeId) => {
				const link = core.links.get(nodeId);
				if (link === undefined || link.conn.closed || !link.ready) return undefined;
				return { peer: link.conn.peer, upgradeOnly: link.conn.upgradeOnly };
			},
			connected: (nodeId) => {
				const link = core.links.get(nodeId);
				return link !== undefined && !link.conn.closed;
			},
			waitLink: (nodeId, timeoutMs) => core.waitLink(nodeId, timeoutMs),
			sshSession: async (nodeId) => {
				const node = await getNode(core.db, nodeId);
				if (node === undefined) throw new Error("the node no longer exists");
				return (await pooledSshSession(core, node)).session;
			},
			dropSshSession: (nodeId, session) => {
				dropPooledSshSession(core, nodeId, session);
			},
			setSink: (sink) => {
				core.metrics = sink;
			},
		};
	}

	/** The node's link, when it can take terminal commands now (doc/design/pty.md "crha"). */
	terminalNodeLink(nodeId: string): TerminalNodeLink | undefined {
		return terminalNodeLink(this.#core, nodeId);
	}

	/** The authorization plan of a privileged terminal, over the same planner a privileged task uses. */
	planTerminalAuthorization(input: TerminalPlanInput): Promise<TerminalAuthorizationPlan> {
		return planTerminalAuthorization(this.#core, input);
	}

	/** Called by AgentServer after a data connection's handshake: checks the task and runs the transfer. */
	attachData(ws: WebSocket, ciphers: TransportCiphers, nodeId: string, init: DataConnectionInit): void {
		void acceptDataConnection(this.#core, nodeId, ws, ciphers, init).catch((err: unknown) => {
			log.error("data connection failed: {error}", { error: err });
			ws.terminate();
		});
	}

	/** A held terminal's output offset, for a terminal data connection's handshake response. */
	ptyConnectionOffset(nodeId: string, ptyId: string): number | undefined {
		return this.#core.terminals?.ptyConnectionOffset(nodeId, ptyId);
	}

	/** Called by AgentServer after a terminal data connection's handshake. */
	attachPtyData(
		ws: WebSocket,
		ciphers: TransportCiphers,
		nodeId: string,
		init: { ptyId: string; inputReceived: number },
	): void {
		this.#core.terminals?.onDataConnection(nodeId, ws, ciphers, init);
	}

	/** Closes a node's connection, e.g. after approval (crha reconnects as active) or deletion. */
	disconnect(nodeId: string, reason: string): void {
		links.disconnect(this.#core, nodeId, reason);
	}

	/**
	 * Tells a connected node about a status change, then closes the connection: crha reconnects as an
	 * active node after approval, or stops (rejected) after deletion. See doc/design/protocol.md "Node registration".
	 */
	notifyNodeStatus(nodeId: string, state: NodeStatus["state"], message: string): void {
		links.notifyNodeStatus(this.#core, nodeId, state, message);
	}

	/**
	 * Closes every node link and SSH session and resolves once the work the closes started has been
	 * written (disconnect audits, last_seen updates, task and task group state). No database write is
	 * started after it resolves, so the caller may destroy the database afterwards.
	 */
	async close(): Promise<void> {
		if (!this.#core.closing) {
			this.#core.closing = true;
			closeSsh(this.#core);
			links.closeLinks(this.#core);
			for (const t of this.#core.unknownTimers.values()) clearTimeout(t);
			this.#core.unknownTimers.clear();
			for (const t of this.#core.authorizationRefresh.values()) clearTimeout(t);
			this.#core.authorizationRefresh.clear();
			this.#core.cancelledBy.clear();
			for (const transfer of this.#core.dataTransfers.values()) {
				transfer.close();
				// The discard can fail (the file's directory is gone); it is still tracked so close()
				// waits for it and its failure is logged instead of rejecting unhandled.
				const write = transfer.write;
				if (write) this.#core.background("discarding a transfer failed", write.discard());
			}
			this.#core.dataTransfers.clear();
			// Let waitTask callers (task groups, tools) return instead of holding a timer for an hour.
			this.#core.endWaits();
		}
		await this.#core.drain();
		await this.#core.audit?.flush();
	}

	/**
	 * Waits until the background work and the keyed queues have settled. close() does this before the
	 * database is destroyed; a caller that must know a fire-and-forget dispatch is done (a submitted
	 * authorization's dispatch runs in the background) can await it as well.
	 */
	drain(): Promise<void> {
		return this.#core.drain();
	}

	/** How the rule chain judges running `spec` on a node. */
	evaluateFor(node: NodeRow, spec: TaskSpec, chain: RuleRef[], privileged: boolean): Promise<Evaluation> {
		return tasks.evaluateFor(this.#core, node, spec, chain, privileged);
	}

	/** How the rule chain judges `spec` on each node, loading the chain and the nodes' groups once. */
	evaluateForNodes(
		nodes: readonly NodeRow[],
		spec: TaskSpec,
		chain: RuleRef[],
		privileged: boolean,
	): Promise<Map<string, Evaluation>> {
		return tasks.evaluateForNodes(this.#core, nodes, spec, chain, privileged);
	}

	/**
	 * Creates a task. With a rule chain it is first judged: denied, left waiting for approval, or
	 * dispatched. A node that is not connected at dispatch gets the offline grace and then
	 * fails with node_offline.
	 */
	createTask(input: CreateTaskInput): Promise<TaskView> {
		return tasks.createTask(this.#core, input);
	}

	/** Where earlier read pages ended (doc/design/agent-runtime.md "Read anchors"). */
	get readAnchors(): ReadAnchors {
		return this.#core.readAnchors;
	}

	/** The library object store; absent when this crhs has no library backend. */
	get libraryBackend(): LibraryBackend | undefined {
		return this.#core.libraryBackend;
	}

	/** Where a stored transfer location opens against: the staging root and the library backend. */
	transferContext(): TransferContext {
		return this.#core.transferContext();
	}

	/** A new empty staging destination for a pull (doc/design/library.md "File plane"). */
	stagingLocation(): TransferLocationJson {
		return stagingLocation();
	}

	/** Writes bytes into crhs's staging directory, for a push source. */
	stageBytesForPush(data: Uint8Array): Promise<TransferLocationJson> {
		return stageBytesForPush(this.#core, data);
	}

	/**
	 * Starts a file.push task: crhs streams the location's bytes to the node's path. The bytes travel
	 * on a data connection, and the task's result and approvals arrive like any other task.
	 */
	pushFile(input: PushFileInput): Promise<TaskView> {
		return pushFile(this.#core, input);
	}

	/** Starts a file.pull task: crhs receives the node's regular file into the location. */
	pullFile(input: PullFileInput): Promise<TaskView> {
		return pullFile(this.#core, input);
	}

	/** Starts a file.push task whose source is a library file (library → node). */
	pushLibraryFile(input: PushLibraryFileInput): Promise<TaskView> {
		return pushLibraryFile(this.#core, input);
	}

	/** The location of a stored library file, for a task group that pushes it to several nodes. */
	stageLibrarySource(libraryId: string, path: string): Promise<TransferLocationJson> {
		return stageLibrarySource(this.#core, libraryId, path);
	}

	/** Starts a file.pull task whose destination is a library path (node → library). */
	pullLibraryFile(input: PullLibraryFileInput): Promise<TaskView> {
		return pullLibraryFile(this.#core, input);
	}

	/**
	 * POST /api/authorizations: checks a user's authorization and stores it (for display and reuse). The
	 * waiting units it may cover are synced in the background, so this returns once the authorization
	 * is stored; their outcome shows up in the task states (doc/design/privilege.md "Authorizations").
	 */
	submitAuthorization(user: SessionUser, submitted: SubmittedAuthorization): Promise<{ id: string }> {
		return authorizations.submitAuthorization(this.#core, user, submitted);
	}

	/**
	 * Settles a task waiting for approval. Returns false if it is not waiting with the handler `expect`
	 * names (already settled, or the handler changed since the caller's read); `node_deleted` when the
	 * approval was recorded but the node was gone, so the task ended without dispatching. The expectation
	 * is checked again in the task's turn; omitted, any handler will do, but the row must have one.
	 */
	decide(id: string, decision: ApprovalDecision, expect?: ApprovalExpect): Promise<DecisionResult> {
		return tasks.decide(this.#core, id, decision, expect);
	}

	endTasksWithoutNodeAccess(): Promise<void> {
		return tasks.endTasksWithoutNodeAccess(this.#core);
	}

	/** Ends waiting tasks of a node that was deleted and notifies its terminals and metrics. */
	endNodeTasks(nodeId: string): Promise<number> {
		this.#core.terminals?.onNodeRemoved(nodeId);
		this.#core.metrics?.onNodeRemoved(nodeId);
		return tasks.endNodeTasks(this.#core, nodeId);
	}

	/**
	 * A node's key was revoked by re-enrollment: its terminals close with `node_removed`, like a deleted
	 * node's (doc/design/pty.md "Lifecycle"). The node record stays and can be approved again.
	 */
	nodeRevoked(nodeId: string): void {
		this.#core.terminals?.nodeRevoked(nodeId);
	}

	/** Stores Auto Review's verdict on a waiting task. */
	recordReview(id: string, review: ApprovalReview): Promise<void> {
		return tasks.recordReview(this.#core, id, review);
	}

	/** The durable tool task that created a task, for Auto Review's operation; null when no tool call did. */
	async sourceToolTask(id: string): Promise<string | null> {
		const row = await this.#core.db
			.selectFrom("tasks")
			.select("source_tool_task")
			.where("id", "=", id)
			.executeTakeFirst();
		return row?.source_tool_task ?? null;
	}

	/**
	 * Hands a waiting task's approval to an ancestor session's agent. False when it is no longer waiting (Auto Review
	 * or the user settled it first).
	 */
	requestAgentDecision(id: string, session: string): Promise<boolean> {
		return tasks.requestAgentDecision(this.#core, id, session);
	}

	/** The agent passed the request on to the user: the approval page takes it from here. */
	escalateAgentDecision(id: string, session: string): Promise<boolean> {
		return tasks.escalateAgentDecision(this.#core, id, session);
	}

	/**
	 * Judges waiting tasks again after rules on their chain changed (doc/design/access-control.md "Approvals"): allow
	 * dispatches them, deny ends them, require-approval leaves them waiting.
	 */
	reevaluate(ref: RuleRef): Promise<void> {
		return tasks.reevaluate(this.#core, ref);
	}

	getTask(id: string): Promise<TaskView | undefined> {
		return tasks.getTask(this.#core, id);
	}

	/** Several tasks in one query, in the input order; missing ids are omitted. */
	getTasks(ids: readonly string[]): Promise<TaskView[]> {
		return tasks.getTasks(this.#core, ids);
	}

	/** A task group's tasks in creation order, in one query. */
	groupTasks(groupId: string): Promise<TaskView[]> {
		return tasks.groupTasks(this.#core, groupId);
	}

	/** Several task groups' tasks in one query; each group is in creation order. */
	groupTasksMany(groupIds: readonly string[]): Promise<Map<string, TaskView[]>> {
		return tasks.groupTasksMany(this.#core, groupIds);
	}

	/**
	 * Waits until the task is in a final state, the timeout passes or endWaits() ends the waits; returns its
	 * current view (never undefined for an existing task). A wait ended by shutdown returns at once, so a
	 * handler holding it does not hold the drain; close() runs before the database is destroyed, so that
	 * read is safe.
	 */
	waitTask(id: string, timeoutMs: number, signal?: AbortSignal): Promise<TaskView | undefined> {
		return tasks.waitTask(this.#core, id, timeoutMs, signal);
	}

	/**
	 * Asks the node to cancel a running task. A task that still waits for its approval or its
	 * authorization signature was never dispatched, so it ends here instead (there is no node-side task).
	 * A task claimed for dispatch records the request on its row and returns true even while the node is
	 * offline, so the dispatch path ends it instead of sending its task.start
	 * (doc/design/execution.md "Task cancellation"). Returns false if the task already ended, or when it already runs
	 * and the node is offline. `message` replaces the default reason of a task that ends before dispatch
	 * (e.g. its session was stopped). `by` is the actor who asked for the cancellation: the task.finished
	 * audit event names it, or the system when it is absent.
	 */
	cancelTask(id: string, message?: string, by?: Actor): Promise<boolean> {
		return tasks.cancelTask(this.#core, id, message, by);
	}

	/**
	 * POST /api/tasks/:id/authorization/reject: the owner declines to sign a waiting task. The task ends
	 * `rejected`/`authorization_declined` with the reason. Returns false when the task is no longer waiting
	 * (doc/design/privilege.md "Waiting for signatures"). Without a reason the default message is stored.
	 * A task group's members pass `audit: false`: the group's one event names the group instead.
	 */
	rejectAuthorization(id: string, reason: string, by: Actor, options: { audit?: boolean } = {}): Promise<boolean> {
		return authorizations.rejectAuthorizationWait(this.#core, id, reason, by, options);
	}

	/**
	 * Where a task group's authorization sync reads the owner's rejection of a group that still runs, so a
	 * member that waits again is rejected instead of planned (doc/design/privilege.md "Waiting for
	 * signatures"). TaskGroups, which owns the runs, sets it.
	 */
	set groupAuthorizationRejection(read: (groupId: string) => { reason: string; by: Actor } | undefined) {
		this.#core.groupRejection = read;
	}

	/**
	 * Ends the tasks whose authorization has not arrived within AUTHORIZATION_WAIT_MS since they began to
	 * wait, and asks for a sync of the waits a pass or a refresh timer missed (doc/design/privilege.md
	 * "Waiting for signatures"). Run at startup and by the periodic sweep; returns how many tasks it ended.
	 */
	sweepAuthorizationWaits(nowMs?: number): Promise<number> {
		return authorizations.sweepAuthorizationWaits(this.#core, nowMs);
	}

	/**
	 * Releases the output budget a batch `text` group shares. TaskGroups calls this when the group itself is
	 * done (finished, interrupted, rejected or cancelled), not when its last task ends: with `parallel: 1` every node
	 * would otherwise get a fresh budget. Returns whether a budget was still held.
	 */
	releaseGroupBudget(groupId: string): boolean {
		return tasks.releaseGroupBudget(this.#core, groupId);
	}
}
