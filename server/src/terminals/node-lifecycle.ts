/**
 * Managed-node PTY lifecycle collaborator (doc/design/pty.md): node validation, quota checks,
 * privileged authorization planning/retries, `pty.open` dispatch, `pty.list` reconciliation,
 * and node data-connection acceptance.
 */
import type { TransportCiphers } from "@crh/noise";
import type { PtyStatus, TaskSpec } from "@crh/protocol";
import type { WebSocket } from "ws";
import type { Audit } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { AUTHORIZATION_CODES, type Cluster } from "../cluster/cluster.ts";
import { nodeAccess } from "../cluster/node-access.ts";
import { getNode, listNodesForUser, type NodeRow } from "../cluster/nodes.ts";
import { parseTrustReport } from "../cluster/trust.ts";
import { windowIdentity } from "../privilege/planner.ts";
import type { SettingsStore } from "../settings/settings.ts";
import type { Db } from "../storage/db.ts";
import { APPROVAL_REJECTED_MESSAGE } from "../util/tool-result.ts";
import type { RuleApprovalRequest, TerminalApprovals } from "./approval.ts";
import { DEFAULT_COLS, DEFAULT_ROWS } from "./defaults.ts";
import type { BuildTerminalInput } from "./guest-lifecycle.ts";
import type { TerminalIo } from "./io.ts";
import type { AgentOpenInput, PersonOpenInput } from "./registry.ts";
import { asNodeId, type Terminal, type TerminalCloseReason, TerminalError } from "./types.ts";
import { awaitingSignature } from "./view.ts";

/** The pieces of a validated open, before the record exists. */
interface PreparedOpen {
	node: NodeRow;
	user: SessionUser;
	argv: string[];
	privileged: boolean;
	rows: number;
	cols: number;
	creatingSessionId: string | null;
	idleTimeoutMs: number | null;
	callKey: string | null;
}

/** A usable privileged authorization, ready for `pty.open`. */
export interface ApprovedOpen {
	authorization: Uint8Array;
	authorizationId: string;
	payloadBytes: Uint8Array;
	cosign: Uint8Array | null;
	via: "crhs" | "user";
	deadline: string;
}

export interface NodeTerminalLifecycleOptions {
	db: Db;
	cluster: Cluster;
	settings: SettingsStore;
	audit: Audit | undefined;
	approvals: TerminalApprovals;
	io: TerminalIo;
	terminals: () => Iterable<Terminal>;
	terminalById: (id: string) => Terminal | undefined;
	terminalCount: () => number;
	sessionCount: (sessionId: string) => number;
	requireEnabled: () => void;
	checkNodeAccess: (terminal: Terminal) => Promise<boolean>;
	notifyAuthorization: (terminal: Terminal) => void;
	background: (what: string, work: Promise<unknown>) => void;
	buildTerminal: (input: BuildTerminalInput) => Terminal;
	registerTerminal: (terminal: Terminal) => Terminal;
	deduplicateOpen: <T>(
		sessionId: string,
		callKey: string | undefined,
		onExisting: (existing: Terminal) => T,
		start: () => Promise<T>,
	) => Promise<T>;
	failOpen: (terminal: Terminal, error: Error) => void;
	discardOpening: (terminal: Terminal) => void;
	closeTerminal: (terminal: Terminal, reason: TerminalCloseReason, options: { send: boolean; audit: boolean }) => void;
	markExited: (terminal: Terminal, exitCode: number, reason: "exited" | "helper_lost") => void;
	auditOpen: (terminal: Terminal, plan: ApprovedOpen | null) => void;
}

/** Sends a terminal command to a node, ignoring a missing link. */
export async function linkRequest(
	cluster: Cluster,
	nodeId: string,
	command: "pty.close" | "pty.resize",
	body: { ptyId: string; reason?: string; rows?: number; cols?: number },
): Promise<void> {
	const link = cluster.terminalNodeLink(nodeId);
	if (!link) return;
	try {
		if (command === "pty.close") {
			await link.peer.request("pty.close", { ptyId: body.ptyId, reason: body.reason ?? "manual" });
		} else {
			await link.peer.request("pty.resize", { ptyId: body.ptyId, rows: body.rows ?? 0, cols: body.cols ?? 0 });
		}
	} catch {
		// The node is gone or refused; the terminal copy is settled locally anyway.
	}
}

function remoteCode(err: unknown): string | null {
	if (
		typeof err === "object" &&
		err !== null &&
		"code" in err &&
		typeof (err as { code?: unknown }).code === "string"
	) {
		return (err as { code: string }).code;
	}
	return null;
}

function isTimeout(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "RequestTimeoutError";
}

function mapOpenErrorCode(code: string | null): string {
	if (code === null) return "node_offline";
	if (
		code === "busy" ||
		code === "invalid_spec" ||
		code === "privileged_unsupported" ||
		code === "privileged_unavailable"
	) {
		return code;
	}
	return "open_failed";
}

function openErrorMessage(code: string | null, err: unknown): string {
	if (code === "busy") return "the node holds too many terminals";
	if (code === "privileged_unsupported") {
		return "the node's privileged mode does not support terminals; upgrade its crha";
	}
	if (code === "privileged_unavailable") return "the node has no privileged channel for the terminal";
	return err instanceof Error ? err.message : String(err);
}

function trustWindowOf(node: NodeRow): number | null {
	const report = parseTrustReport(node.trust_report);
	return report?.kind === "ok" ? windowIdentity(report.summary) : null;
}

export class NodeTerminalLifecycle {
	readonly #options: NodeTerminalLifecycleOptions;

	constructor(options: NodeTerminalLifecycleOptions) {
		this.#options = options;
	}

	async openForPerson(input: PersonOpenInput): Promise<Terminal> {
		this.#options.requireEnabled();
		const prepared = await this.#prepare(input.user, input.node, {
			argv: input.argv ?? [],
			privileged: input.privileged === true,
			rows: input.rows ?? DEFAULT_ROWS,
			cols: input.cols ?? DEFAULT_COLS,
			creatingSessionId: null,
			idleTimeoutMs: null,
			callKey: null,
		});
		const terminal = this.#createTerminal(prepared, input.user.username);
		if (this.#beginAuthorization(terminal, prepared)) {
			await this.#planAndOpen(terminal);
			if (terminal.openError !== null) {
				const error = terminal.openError;
				this.#options.discardOpening(terminal);
				throw error;
			}
			return terminal;
		}
		await this.#sendOpenOrFail(terminal, null);
		return terminal;
	}

	async openForAgent(input: AgentOpenInput): Promise<Terminal> {
		this.#options.requireEnabled();
		const idleMax = this.#options.settings.current().pty.agentIdleTimeoutMaxMs;
		if (!Number.isFinite(input.idleTimeoutMs) || input.idleTimeoutMs <= 0) {
			throw new TerminalError("idle_timeout_required", "an agent-opened terminal needs a positive idle_timeout");
		}
		if (input.idleTimeoutMs > idleMax) {
			throw new TerminalError(
				"idle_timeout_too_large",
				`idle_timeout must be at most ${Math.floor(idleMax / 1000)} seconds`,
			);
		}
		return this.#options.deduplicateOpen(
			input.sessionId,
			input.callKey,
			(existing) => {
				if (existing.host.kind !== "node") {
					throw new TerminalError("invalid_argument", "call key already belongs to a guest terminal");
				}
				return existing;
			},
			async () => {
				const prepared = await this.#prepare(input.user, input.node, {
					argv: input.argv ?? [],
					privileged: input.privileged === true,
					rows: input.rows ?? DEFAULT_ROWS,
					cols: input.cols ?? DEFAULT_COLS,
					creatingSessionId: input.sessionId,
					idleTimeoutMs: input.idleTimeoutMs,
					callKey: input.callKey ?? null,
				});
				const evaluation = await this.#options.cluster.evaluateFor(
					prepared.node,
					{ kind: "pty.create", argv: prepared.argv } as TaskSpec,
					input.chain,
					prepared.privileged,
				);
				if (evaluation.result === "deny") {
					throw new TerminalError("rule_denied", "the session's rules deny opening this terminal");
				}
				const terminal = this.#createTerminal(prepared, input.user.username);
				try {
					if (evaluation.result === "require-approval") {
						if (terminal.host.kind !== "node") throw new Error("expected node terminal");
						const request: RuleApprovalRequest = {
							method: "pty.create",
							privileged: terminal.privileged,
							host: { kind: "node", nodeId: terminal.host.nodeId, nodeName: terminal.host.nodeName },
							sessionId: input.sessionId,
							argv: [...terminal.argv],
							input: null,
							keys: [],
							screen: "",
							chain: [...input.chain],
							attempt: terminal.authorization?.attempt ?? (terminal.privileged ? 1 : 0),
						};
						const outcome = await this.#options.approvals.ruleOutcome(terminal, request, input.authorize, input.signal);
						if (outcome.decision !== "approved") {
							const reason = outcome.reason?.trim() || undefined;
							throw (
								terminal.openError ??
								new TerminalError("approval_rejected", reason ?? APPROVAL_REJECTED_MESSAGE, {
									...(outcome.by ? { by: outcome.by } : {}),
									...(reason ? { reason } : {}),
								})
							);
						}
					}
					if (this.#beginAuthorization(terminal, prepared)) {
						await this.#planAndOpen(terminal);
						await this.#waitForRunning(terminal);
					} else {
						await this.#sendOpenOrFail(terminal, null);
					}
					return terminal;
				} catch (err) {
					this.#options.discardOpening(terminal);
					throw err;
				}
			},
		);
	}

	onTrustSummary(nodeId: string): void {
		for (const terminal of [...this.#options.terminals()]) {
			if (terminal.host.kind !== "node" || terminal.host.nodeId !== nodeId || !awaitingSignature(terminal)) continue;
			this.#options.background("planning a terminal authorization failed", this.#planAndOpen(terminal));
		}
	}

	onAuthorizationSubmitted(userId: string, payload: { taskIds: readonly string[] | null }): void {
		for (const terminal of [...this.#options.terminals()]) {
			if (terminal.userId !== userId || !awaitingSignature(terminal)) continue;
			if (payload.taskIds !== null && !payload.taskIds.includes(terminal.id)) continue;
			this.#options.background("planning a terminal authorization failed", this.#planAndOpen(terminal));
		}
	}

	onPtyList(nodeId: string, statuses: readonly PtyStatus[]): void {
		const seen = new Set<string>();
		for (const status of statuses) {
			seen.add(status.ptyId);
			const existing = this.#options.terminalById(status.ptyId);
			if (existing && existing.host.kind === "node" && existing.host.nodeId === nodeId && !existing.closing) {
				if (status.exited && existing.state !== "exited") {
					this.#options.markExited(existing, status.exitCode, "exited");
				}
				continue;
			}
			this.#rejectListed(nodeId, status.ptyId, "crhs_restarted");
		}
		for (const terminal of [...this.#options.terminals()]) {
			if (
				terminal.host.kind !== "node" ||
				terminal.host.nodeId !== nodeId ||
				seen.has(terminal.id) ||
				terminal.closing
			) {
				continue;
			}
			this.#options.closeTerminal(terminal, "crha_restarted", { send: false, audit: true });
		}
	}

	ptyConnectionOffset(nodeId: string, ptyId: string): number | undefined {
		const terminal = this.#options.terminalById(ptyId);
		if (terminal?.host.kind !== "node" || terminal.host.nodeId !== nodeId || terminal.closing) {
			return undefined;
		}
		return terminal.outputReceived;
	}

	onPtyExited(nodeId: string, exit: { ptyId: string; exitCode: number; reason: string }): void {
		const terminal = this.#options.terminalById(exit.ptyId);
		if (terminal?.host.kind !== "node" || terminal.host.nodeId !== nodeId) return;
		this.#options.markExited(terminal, exit.exitCode, exit.reason === "helper_lost" ? "helper_lost" : "exited");
	}

	onDataConnection(
		nodeId: string,
		ws: WebSocket,
		ciphers: TransportCiphers,
		init: { ptyId: string; inputReceived: number },
	): void {
		if (!this.#options.cluster.terminalNodeLink(nodeId)) {
			try {
				ws.close(1008, "no active control connection");
			} catch {}
			return;
		}
		const terminal = this.#options.terminalById(init.ptyId);
		if (terminal?.host.kind !== "node" || terminal.host.nodeId !== nodeId || terminal.closing) {
			try {
				ws.close(1008, "unknown terminal");
			} catch {}
			return;
		}
		this.#options.io.acceptDataConnection(terminal, asNodeId(nodeId), ws, ciphers, init);
	}

	async #prepare(
		user: SessionUser,
		nodeRef: string,
		input: {
			argv: readonly string[];
			privileged: boolean;
			rows: number;
			cols: number;
			creatingSessionId: string | null;
			idleTimeoutMs: number | null;
			callKey: string | null;
		},
	): Promise<PreparedOpen> {
		if (input.rows < 1 || input.cols < 1 || input.rows > 1000 || input.cols > 1000) {
			throw new TerminalError("invalid_size", "rows and cols must be between 1 and 1000");
		}
		if (input.argv.length > 64) throw new TerminalError("invalid_argv", "argv holds at most 64 entries");
		for (const arg of input.argv) {
			if (typeof arg !== "string" || arg === "") {
				throw new TerminalError("invalid_argv", "argv entries must be non-empty");
			}
		}
		const nodes = await listNodesForUser(this.#options.db, user);
		const publicNode =
			nodes.find((node) => node.id === nodeRef) ??
			nodes.find((node) => node.name.toLowerCase() === nodeRef.toLowerCase());
		const row = publicNode ? await getNode(this.#options.db, publicNode.id) : undefined;
		if (!row || !(await nodeAccess(this.#options.db, user, row.id))) {
			throw new TerminalError("node_not_found", `no node ${nodeRef} you have access to`);
		}
		if (row.transport === "ssh") throw new TerminalError("unsupported_node", "SSH nodes have no terminals");
		if (row.status !== "active") throw new TerminalError("node_offline", `node ${row.name} is not active`);
		const link = this.#options.cluster.terminalNodeLink(row.id);
		if (!link) throw new TerminalError("node_offline", `node ${row.name} is offline`);
		if (!link.peer.negotiated.has("pty.open")) {
			throw new TerminalError("unsupported_node", `node ${row.name} does not offer terminals (upgrade its crha)`);
		}
		this.#checkLimits(row.id, input.creatingSessionId);
		return {
			node: row,
			user,
			argv: [...input.argv],
			privileged: input.privileged,
			rows: input.rows,
			cols: input.cols,
			creatingSessionId: input.creatingSessionId,
			idleTimeoutMs: input.idleTimeoutMs,
			callKey: input.callKey,
		};
	}

	#createTerminal(prepared: PreparedOpen, username: string): Terminal {
		const nodeId = asNodeId(prepared.node.id);
		return this.#options.registerTerminal(
			this.#options.buildTerminal({
				host: { kind: "node", nodeId, nodeName: prepared.node.name },
				userId: prepared.user.userId,
				username,
				privileged: prepared.privileged,
				argv: prepared.argv,
				rows: prepared.rows,
				cols: prepared.cols,
				creatingSessionId: prepared.creatingSessionId,
				idleTimeoutMs: prepared.idleTimeoutMs,
				callKey: prepared.callKey,
				state: "pending",
			}),
		);
	}

	#checkLimits(nodeId: string, sessionId: string | null): void {
		const settings = this.#options.settings.current().pty;
		let nodeCount = 0;
		for (const terminal of this.#options.terminals()) {
			if (terminal.host.kind === "node" && terminal.host.nodeId === nodeId) nodeCount++;
		}
		if (nodeCount >= settings.maxPerNode) {
			throw new TerminalError("limit_node", `at most ${settings.maxPerNode} terminals can be held on one node`);
		}
		if (this.#options.terminalCount() >= settings.maxTotal) {
			throw new TerminalError("limit_total", `at most ${settings.maxTotal} terminals can be held`);
		}
		if (sessionId !== null && this.#options.sessionCount(sessionId) >= settings.maxPerSession) {
			throw new TerminalError(
				"limit_session",
				`a session may create or be associated with at most ${settings.maxPerSession} terminals`,
			);
		}
	}

	#beginAuthorization(terminal: Terminal, prepared: PreparedOpen): boolean {
		if (!prepared.privileged || prepared.node.privileged_mode !== "forward") return false;
		if (terminal.closing || terminal.state !== "pending" || this.#options.terminalById(terminal.id) !== terminal) {
			return true;
		}
		terminal.authorization = {
			options: [],
			crhsRejected: null,
			rejectedBefore: null,
			attempt: 1,
			lastRejection: null,
			path: null,
			updatedAt: new Date().toISOString(),
		};
		return true;
	}

	async #planAndOpen(terminal: Terminal): Promise<void> {
		if (terminal.closing || !awaitingSignature(terminal) || terminal.host.kind !== "node") return;
		const auth = terminal.authorization;
		if (auth === null) return;
		const plan = await this.#options.cluster.planTerminalAuthorization({
			ptyId: terminal.id,
			userId: terminal.userId,
			nodeId: terminal.host.nodeId,
			argv: terminal.argv,
			attempt: auth.attempt,
			since: terminal.openedAt,
			crhsRejected: auth.crhsRejected,
			rejectedBefore: auth.rejectedBefore,
			currentOptions: auth.options,
		});
		if (terminal.closing || !awaitingSignature(terminal) || this.#options.terminalById(terminal.id) !== terminal)
			return;
		if (plan.kind === "failure") {
			this.#options.failOpen(terminal, new TerminalError(plan.code, plan.message));
			return;
		}
		if (plan.kind === "options") {
			if (!(await this.#options.checkNodeAccess(terminal)) || terminal.state !== "pending") return;
			auth.options = plan.options;
			auth.updatedAt = new Date().toISOString();
			this.#options.notifyAuthorization(terminal);
			return;
		}
		auth.options = [];
		auth.path = plan.via;
		auth.updatedAt = new Date().toISOString();
		this.#options.notifyAuthorization(terminal);
		await this.#sendOpenOrFail(terminal, plan);
	}

	async #sendOpenOrFail(terminal: Terminal, plan: ApprovedOpen | null): Promise<void> {
		if (terminal.host.kind !== "node") throw new Error("expected node terminal");
		const nodeId = terminal.host.nodeId;
		if (!(await this.#options.checkNodeAccess(terminal))) {
			throw terminal.openError ?? new TerminalError("closed", "the terminal was closed");
		}
		const link = this.#options.cluster.terminalNodeLink(nodeId);
		if (!link) {
			const error = new TerminalError("node_offline", "the node is offline");
			this.#options.failOpen(terminal, error);
			throw error;
		}
		const attempt = terminal.authorization?.attempt ?? (terminal.privileged ? 1 : 0);
		try {
			await link.peer.request(
				"pty.open",
				{
					ptyId: terminal.id,
					argv: [...terminal.argv],
					rows: terminal.rows ?? DEFAULT_ROWS,
					cols: terminal.cols ?? DEFAULT_COLS,
					privileged: terminal.privileged,
					scrollbackBytes: terminal.scrollbackBytes,
					attempt,
					authorizations: plan === null ? [] : [plan.authorization],
					cosign: plan?.cosign ?? null,
				},
				{ timeoutMs: 30_000 },
			);
		} catch (err) {
			const code = remoteCode(err);
			if (terminal.privileged && code !== null && AUTHORIZATION_CODES.has(code)) {
				this.#retryAuthorization(terminal, code, err, plan);
				return;
			}
			if (isTimeout(err)) {
				await linkRequest(this.#options.cluster, nodeId, "pty.close", { ptyId: terminal.id, reason: "manual" });
			}
			const error = new TerminalError(mapOpenErrorCode(code), openErrorMessage(code, err));
			this.#options.failOpen(terminal, error);
			throw error;
		}
		if (terminal.closing || this.#options.terminalById(terminal.id) !== terminal) {
			await linkRequest(this.#options.cluster, nodeId, "pty.close", {
				ptyId: terminal.id,
				reason: terminal.openError instanceof TerminalError ? terminal.openError.code : "manual",
			});
			throw terminal.openError ?? new TerminalError("closed", "the terminal was closed");
		}
		terminal.state = "running";
		terminal.lastActivityAt = Date.now();
		this.#options.auditOpen(terminal, plan);
		terminal.openWaiter?.resolve();
		terminal.openWaiter = null;
		this.#options.notifyAuthorization(terminal);
	}

	#retryAuthorization(terminal: Terminal, code: string, err: unknown, plan: ApprovedOpen | null): void {
		const auth = terminal.authorization;
		if (auth === null || terminal.closing) return;
		auth.lastRejection = {
			code,
			message: err instanceof Error ? err.message : String(err),
			attempt: auth.attempt,
			at: new Date().toISOString(),
		};
		if (plan?.via === "user") auth.rejectedBefore = new Date().toISOString();
		else auth.crhsRejected = { window: null };
		auth.attempt += 1;
		auth.options = [];
		auth.path = null;
		auth.updatedAt = new Date().toISOString();
		this.#options.background(
			"planning a terminal authorization after a refusal failed",
			(async () => {
				if (plan?.via !== "user" && terminal.host.kind === "node") {
					const node = await getNode(this.#options.db, terminal.host.nodeId);
					if (node) auth.crhsRejected = { window: trustWindowOf(node) };
				}
				await this.#planAndOpen(terminal);
			})(),
		);
	}

	async #waitForRunning(terminal: Terminal): Promise<void> {
		if (terminal.state === "running") return;
		if (terminal.openError) throw terminal.openError;
		if (this.#options.terminalById(terminal.id) !== terminal) {
			throw terminal.openError ?? new TerminalError("open_failed", "the terminal did not open");
		}
		await new Promise<void>((resolve, reject) => {
			terminal.openWaiter = { resolve, reject };
		});
	}

	#rejectListed(nodeId: string, ptyId: string, reason: TerminalCloseReason): void {
		void linkRequest(this.#options.cluster, nodeId, "pty.close", { ptyId, reason });
		this.#options.audit?.record({
			actor: { type: "system", id: "cluster" },
			action: "pty.closed",
			target: { type: "pty", id: ptyId },
			detail: { reason },
		});
	}
}
