/**
 * The node links: one authenticated connection per node, its handshake (`hello`), its status, the
 * reconnect grace and the inbound commands an active node may send (doc/design/protocol.md "Node registration",
 * doc/design/protocol.md "Commands"). A link is `ready` only once its hello was reconciled, which is when tasks
 * may be dispatched over it.
 */
import {
	type AfterResponse,
	afterResponse,
	ConnectionError,
	type Facts,
	factsToJson,
	type Hello,
	type NodeStatus,
	type OutputAck,
	RemoteError,
	type TaskStatus,
	type Welcome,
} from "@crh/protocol";
import { getServerLogger } from "../logging/logging.ts";
import type { NodeConnection } from "./connection.ts";
import type { ClusterCore } from "./core.ts";
import { dropLive, newLive, ownLive } from "./live-output.ts";
import { getNode, markNodeSeen, type NodeRow, updateNodeFacts } from "./nodes.ts";
import {
	DISPATCH_INTERRUPTED,
	DISPATCH_INTERRUPTED_MESSAGE,
	endTask,
	groupEnded,
	markUnknown,
	onAccepted,
	onExit,
} from "./task-end.ts";
import { onTrustSummary } from "./trust-cache.ts";
import { recorded, TERMINAL } from "./types.ts";

const log = getServerLogger("cluster");

/** One node's live connection and what crhs knows about it. */
export interface NodeLink {
	conn: NodeConnection;
	active: boolean;
	/** Set once Hello has been reconciled; tasks are dispatched only after that. */
	ready: boolean;
	/** Task ids we asked about with TaskQuery after Hello. */
	queried: Set<string>;
	/**
	 * Whether this connection has reported its trust summary. Shown in the node view; the first report on
	 * a connection syncs the node's waiting authorizations (doc/design/privilege.md "Trust cache").
	 */
	trustFresh: boolean;
	/**
	 * The task kinds the node's hello listed. A kind outside the base set is sent only when listed here
	 * (doc/design/protocol.md "Version negotiation").
	 */
	taskKinds: ReadonlySet<string>;
}

export function isConnected(core: ClusterCore, nodeId: string): boolean {
	return core.links.get(nodeId)?.ready === true;
}

/** Whether the cached trust report of the node came from the current connection (otherwise it is stale). */
export function trustFresh(core: ClusterCore, nodeId: string): boolean {
	return core.links.get(nodeId)?.trustFresh === true;
}

/**
 * Settles the tasks a previous process left unfinished (doc/design/execution.md "Reconnect"). A task it
 * left between its claim and its task.start is ended as errored(dispatch_interrupted): nobody waits to
 * approve it, and its input is gone. A client node's dispatched or running tasks are treated as
 * detached now, so the reconnect grace they get is the same as after a disconnect: a node that comes
 * back within it resolves them through hello, and one that does not leaves them `unknown`. An SSH node
 * has no connection to resume: its tasks are `unknown(connection_lost)` at once. Called at startup,
 * before any node connects.
 */
export async function recover(core: ClusterCore): Promise<void> {
	if (core.closing) return;
	await endInterruptedDispatches(core);
	const rows = await core.db
		.selectFrom("tasks")
		.select(["id", "node_id"])
		.where("state", "in", ["dispatched", "running"])
		.execute();
	const nodes = new Map<string, NodeRow | undefined>();
	for (const row of rows) {
		if (!nodes.has(row.node_id)) nodes.set(row.node_id, await getNode(core.db, row.node_id));
		if (nodes.get(row.node_id)?.transport === "ssh") {
			await core.taskQueue.run(row.id, () => markUnknown(core, row.id, "connection_lost"));
			continue;
		}
		armGrace(core, row.node_id);
	}
}

/**
 * Ends the tasks a previous process left between their claim and their task.start. A task allowed to
 * dispatch is written as `awaiting_approval` with no handler for that instant, so nobody could decide
 * it and its input is gone; leaving it there would also make a reattached tool call wait forever
 * (doc/design/execution.md "Reconnect").
 */
async function endInterruptedDispatches(core: ClusterCore): Promise<void> {
	const rows = await core.db
		.selectFrom("tasks")
		.select(["id", "task_group_id", "actor_id"])
		.where("state", "=", "awaiting_approval")
		.where("handler_type", "is", null)
		.execute();
	for (const row of rows) {
		await core.taskQueue.run(row.id, () =>
			endTask(core, row.id, {
				write: {
					from: ["awaiting_approval"],
					set: {
						state: "errored",
						error_code: DISPATCH_INTERRUPTED,
						error_message: DISPATCH_INTERRUPTED_MESSAGE,
						pending_input: null,
						handler_type: null,
						handler_session_id: null,
					},
				},
				group: row.task_group_id,
				awaitGroup: true,
				onChange: row.actor_id,
			}),
		);
	}
}

/**
 * Arms the grace timer of a node that has no usable connection, unless one is armed already. A pending
 * link (a re-enrolled node awaiting approval) does not count: it cannot report or run the node's tasks
 * (doc/design/execution.md "Reconnect").
 */
function armGrace(core: ClusterCore, nodeId: string): void {
	if (core.links.get(nodeId)?.active === true || core.graceTimers.has(nodeId)) return;
	core.graceTimers.set(
		nodeId,
		setTimeout(() => {
			core.graceTimers.delete(nodeId);
			core.background("node expiry failed", expireNode(core, nodeId));
		}, core.graceMs),
	);
}

/** Called by AgentServer after a successful handshake. */
export function attach(core: ClusterCore, conn: NodeConnection, node: NodeRow, clientIp?: string): void {
	if (core.closing) {
		conn.close("server shutting down");
		return;
	}
	const previous = core.links.get(node.id);
	const link: NodeLink = {
		conn,
		active: node.status === "active",
		ready: false,
		queried: new Set(),
		trustFresh: false,
		taskKinds: new Set(),
	};
	core.links.set(node.id, link);
	// A dispatch waiting out the offline grace re-checks the link now, then waits for hello.
	core.notifyLink(node.id);
	previous?.conn.close("replaced by a new connection");
	// The old connection's grace covers tasks it was running. A pending link cannot report them, so it
	// keeps the grace armed (and arms one when it replaces an active link); only an active link ends it.
	if (link.active) {
		const timer = core.graceTimers.get(node.id);
		if (timer) clearTimeout(timer);
		core.graceTimers.delete(node.id);
	} else if (previous?.active === true) {
		armGrace(core, node.id);
	}

	const idle = setTimeout(() => conn.close("idle timeout"), core.idleMs);
	conn.onActivity(() => idle.refresh());
	if (link.active) registerActive(core, conn, link);
	else registerRestricted(core, conn);
	conn.onClose(() => {
		clearTimeout(idle);
		detach(core, link);
	});
	core.background("markNodeSeen failed", markNodeSeen(core.db, node.id));
	log.info("node {nodeId} ({hostname}) connected (status={status}, clientIp={clientIp}, connectionId={connectionId})", {
		nodeId: node.id,
		hostname: node.hostname,
		status: node.status,
		clientIp: clientIp ?? "unknown",
		connectionId: conn.id,
	});
	if (link.active) auditConnection(core, link, "node.connected");
}

/** Closes a node's connection, e.g. after approval (crha reconnects as active) or deletion. */
export function disconnect(core: ClusterCore, nodeId: string, reason: string): void {
	core.links.get(nodeId)?.conn.close(reason);
}

/**
 * Tells a connected node about a status change, then closes the connection: crha reconnects as an
 * active node after approval, or stops (rejected) after deletion. See doc/design/protocol.md "Node registration".
 */
export function notifyNodeStatus(core: ClusterCore, nodeId: string, state: NodeStatus["state"], message: string): void {
	const link = core.links.get(nodeId);
	if (!link) return;
	try {
		link.conn.peer.emit("node.status", { nodeId, state, message });
	} catch {
		// The peer is already going away; the close below finishes it.
	}
	link.conn.close(message);
}

/** Closes every node link and clears the reconnect grace of the nodes that have none. */
export function closeLinks(core: ClusterCore): void {
	for (const link of core.links.values()) link.conn.close("server shutting down");
	for (const t of core.graceTimers.values()) clearTimeout(t);
	core.graceTimers.clear();
}

function detach(core: ClusterCore, link: NodeLink): void {
	const nodeId = link.conn.nodeId;
	if (core.links.get(nodeId) !== link) return; // already replaced
	core.links.delete(nodeId);
	log.info("node {nodeId} disconnected (connectionId={connectionId})", {
		nodeId,
		connectionId: link.conn.id,
	});
	core.terminals?.onLinkLost(nodeId);
	core.metrics?.onLinkLost(nodeId);
	core.notifyLink(nodeId);
	if (!link.active) return;
	auditConnection(core, link, "node.disconnected");
	core.background("markNodeSeen failed", markNodeSeen(core.db, nodeId));
	armGrace(core, nodeId);
}

function auditConnection(core: ClusterCore, link: NodeLink, action: "node.connected" | "node.disconnected"): void {
	core.auditLater({
		actor: { type: "system", id: "cluster" },
		action,
		target: { type: "node", id: link.conn.nodeId },
	});
}

/** The node did not come back in time: its unfinished tasks become unknown. */
async function expireNode(core: ClusterCore, nodeId: string): Promise<void> {
	// A pending link is not the node coming back: it cannot report the tasks of its previous identity.
	if (core.links.get(nodeId)?.active === true) return;
	const rows = await core.db
		.selectFrom("tasks")
		.select(["id", "state"])
		.where("node_id", "=", nodeId)
		.where("state", "in", ["dispatched", "running"])
		.execute();
	for (const row of rows) {
		const reason = row.state === "dispatched" ? "dispatch_unconfirmed" : "connection_lost";
		await core.taskQueue.run(row.id, () => markUnknown(core, row.id, reason));
	}
}

// ---- incoming commands and events ----

/** An active node: the full command and event set of doc/design/protocol.md. */
function registerActive(core: ClusterCore, conn: NodeConnection, link: NodeLink): void {
	const peer = conn.peer;
	peer.onRequest("hello", (hello: Hello) => core.trackHandler(onHello(core, link, hello)));
	peer.onRequest("ping", (ping) => ping);
	peer.onEvent("task.output", (output) => {
		const live = ownLive(core, conn.nodeId, output.taskId);
		if (!live) return;
		// A gap means the client could not resend; keep going, the record shows the byte count.
		live.output.append(output.offset, output.data);
	});
	peer.onEvent("task.exit", (exit) =>
		core.trackHandler(core.taskQueue.run(exit.taskId, () => onExit(core, conn, exit))),
	);
	peer.onEvent("facts", (facts) => core.trackHandler(onFacts(core, conn.nodeId, facts)));
	// Pushed once after hello and again on every change (doc/design/protocol.md "Privilege messages").
	peer.onEvent("trust.summary", (report) => core.trackHandler(onTrustSummary(core, link, report)));
	// The terminal names are optional: only a node that offered them may send them.
	if (peer.negotiated.has("pty.list")) {
		peer.onEvent("pty.list", (list) => core.terminals?.onPtyList(conn.nodeId, list.terminals));
	}
	if (peer.negotiated.has("pty.exited")) {
		peer.onEvent("pty.exited", (exit) => core.terminals?.onPtyExited(conn.nodeId, exit));
	}
}

/**
 * A pending node may only report facts and ping; hello is answered with an empty welcome. Everything
 * else is `node_pending` (doc/design/protocol.md "Restricted connections").
 */
function registerRestricted(core: ClusterCore, conn: NodeConnection): void {
	const peer = conn.peer;
	peer.onRequest("hello", () => afterResponse<Welcome>({ acks: [] }, () => {}));
	peer.onRequest("ping", (ping) => ping);
	peer.onEvent("facts", (facts) => core.trackHandler(onFacts(core, conn.nodeId, facts)));
	const pending = () => {
		throw new RemoteError("node_pending", "node is pending approval");
	};
	peer.onRequest("task.start", pending);
	peer.onRequest("task.input", pending);
	peer.onRequest("task.cancel", pending);
	peer.onRequest("task.query", pending);
}

async function onFacts(core: ClusterCore, nodeId: string, facts: Facts): Promise<void> {
	await updateNodeFacts(core.db, nodeId, { facts: factsToJson(facts) });
	// A clock far from crhs only makes authorization deadlines unreliable; warn, do nothing else
	// (doc/design/privilege.md "Clock"). The offset is an optional fact: an absent one says nothing.
	const offset = facts.clockOffsetMs;
	const clockWarnMs = core.clockWarnMs;
	if (clockWarnMs > 0 && offset !== undefined && Math.abs(offset) > clockWarnMs) {
		const ms = Math.abs(offset);
		const seconds = ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1);
		log.warn("node {nodeId}: clock differs from crhs by {seconds} s (more than {thresholdSeconds} s)", {
			nodeId,
			seconds,
			thresholdSeconds: clockWarnMs / 1000,
		});
	}
}

/** Reconciles the client's task list with ours, answers with Welcome, then queries the rest. */
async function onHello(core: ClusterCore, link: NodeLink, hello: Hello): Promise<AfterResponse<Welcome>> {
	const nodeId = link.conn.nodeId;
	link.taskKinds = new Set(hello.taskKinds);
	// How the node handles privileged tasks is reported here and nowhere else (doc/design/protocol.md "Commands").
	if (hello.privilegedMode) {
		await core.db
			.updateTable("nodes")
			.set({ privileged_mode: hello.privilegedMode })
			.where("id", "=", nodeId)
			.execute();
	}
	const acks: OutputAck[] = [];
	const reported = new Set<string>();
	// Every member of the same group reports it, so the group's state is read once.
	const endedGroups = new Map<string, boolean>();
	const groupHasEnded = async (groupId: string | null): Promise<boolean> => {
		if (groupId === null) return false;
		let ended = endedGroups.get(groupId);
		if (ended === undefined) {
			ended = await groupEnded(core, groupId);
			endedGroups.set(groupId, ended);
		}
		return ended;
	};
	for (const t of hello.tasks) {
		const row = await core.row(t.taskId);
		if (!row || row.node_id !== nodeId) continue;
		reported.add(t.taskId);
		// It ran because the client had accepted it, but the success response never reached us.
		if (row.state === "dispatched") await core.taskQueue.run(t.taskId, () => onAccepted(core, nodeId, t.taskId));
		// A recorded result needs no output: ack the stored totals, so crha drops its buffer instead of
		// resending it and charging the group budget a second time. An `unknown` task still accepts a late
		// result, so it keeps the old behaviour and may resend (doc/design/execution.md "Output").
		if (recorded(row.state)) {
			acks.push({ taskId: t.taskId, offset: Number(row.output_bytes) });
			continue;
		}
		// After a crhs restart the output is gone from memory: start over and let the client resend it all.
		const live =
			core.live.get(t.taskId) ??
			newLive(core, t.taskId, nodeId, row.output_mode, row.task_group_id, row.max_lines, row.max_bytes, {
				groupEnded: await groupHasEnded(row.task_group_id),
			});
		acks.push({ taskId: t.taskId, offset: live.output.end });
	}
	// The queries must not overtake the welcome, so they start only once it has been sent.
	const open = await core.db
		.selectFrom("tasks")
		.select("id")
		.where("node_id", "=", nodeId)
		.where("state", "in", ["dispatched", "running"])
		.execute();
	// An unknown task whose output is still kept is asked about as well: when the client does not know
	// it either, no task.exit will ever complete it and its buffer can go (onStatus drops it).
	const buffered = [...core.live.values()].filter((live) => live.nodeId === nodeId).map((live) => live.id);
	if (buffered.length > 0) {
		open.push(
			...(await core.db
				.selectFrom("tasks")
				.select("id")
				.where("id", "in", buffered)
				.where("node_id", "=", nodeId)
				.where("state", "=", "unknown")
				.execute()),
		);
	}
	return afterResponse({ acks }, () => {
		link.ready = true;
		// The metrics collector takes its baseline now, before the first due sample (doc/design/metrics.md
		// "Collection"). Pending links never get here: they stay restricted.
		core.metrics?.onLinkUp(nodeId);
		core.notifyLink(nodeId);
		for (const { id } of open) {
			if (reported.has(id)) continue;
			link.queried.add(id);
			link.conn.peer.request("task.query", { taskId: id }).then(
				(status) => {
					core.background(
						"task.query status failed",
						core.taskQueue.run(id, () => onStatus(core, link, status)),
					);
				},
				(err: unknown) => {
					if (err instanceof ConnectionError) return;
					log.error("task.query failed: {error}", { error: err });
				},
			);
		}
	});
}

/**
 * Confirms whether a node that reconnected after our task.start failed with ConnectionError knows the
 * task (cluster/task-start.ts). Its hello either already settled the row or still will; but when hello
 * ran before this row was claimed its open-task query missed the row, and a ready link disarms the
 * reconnect grace, so nothing else would ever settle the row. The answer goes through the same onStatus
 * path as hello's queries. Without a ready link the row stays `dispatched`: when that link closes,
 * detach arms the grace and expireNode reports dispatch_unconfirmed
 * (doc/design/execution.md "No duplicate execution and authorization retry").
 */
export async function confirmAfterReconnect(core: ClusterCore, nodeId: string, taskId: string): Promise<void> {
	const ready = await core.readyNode(nodeId);
	const link = ready?.link;
	if (!link) return;
	const row = await core.row(taskId);
	if (!row || row.node_id !== nodeId || row.state !== "dispatched") return;
	link.queried.add(taskId);
	let status: TaskStatus;
	try {
		status = await link.conn.peer.request("task.query", { taskId });
	} catch (err) {
		if (err instanceof ConnectionError) return;
		throw err;
	}
	await core.taskQueue.run(taskId, () => onStatus(core, link, status));
}

async function onStatus(core: ClusterCore, link: NodeLink, status: TaskStatus): Promise<void> {
	if (!link.queried.delete(status.taskId)) return;
	if (status.state === "running" || status.state === "exited") {
		// The node has the task: a confirmation after a reconnect accepts the row even though hello's
		// query may have run before it was claimed (confirmAfterReconnect).
		const row = await core.row(status.taskId);
		if (row?.node_id === link.conn.nodeId && row.state === "dispatched") {
			await onAccepted(core, link.conn.nodeId, status.taskId);
			return;
		}
	}
	if (status.state !== "unknown") return; // it will show up in the next Hello or send TaskExit
	const row = await core.row(status.taskId);
	if (!row || row.node_id !== link.conn.nodeId) return;
	if (row.state === "unknown") {
		// Already reported unknown, and the client does not know it either: no exit can arrive, so the
		// output kept for a late result goes now (doc/design/execution.md "Output").
		dropLive(core, row.id);
		return;
	}
	if (TERMINAL.has(row.state)) return;
	// Not accepted: the start may never have arrived. Accepted: the client restarted and lost it.
	await markUnknown(core, row.id, row.state === "dispatched" ? "dispatch_unconfirmed" : "executor_restarted");
	// Nothing will ever complete this buffer: the client has no such task (see above).
	dropLive(core, row.id);
}
