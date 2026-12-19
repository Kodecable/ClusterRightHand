/**
 * The terminal subsystem (doc/design/pty.md "crhs"): the memory-only copy of every terminal crhs
 * knows, the limits and access checks, the audit events, the headless screens, the viewers, the rule
 * approvals and the idle timers.
 *
 * A terminal is not a task: crhs holds the copy and crha holds the process. The two copies agree on
 * which terminals exist, and their byte streams continue from the offsets in the data-connection
 * handshake; a terminal that cannot be continued is closed. Nothing here is persisted.
 */
import type { ApprovalBody, PtyListResponse, PtyView, ReviewVerdict } from "@crh/api";
import type { TransportCiphers } from "@crh/noise";
import type { PtyStatus } from "@crh/protocol";
import type { WebSocket } from "ws";
import type { Audit, AuditActor } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { isAdmin } from "../auth/sessions.ts";
import type { Cluster } from "../cluster/cluster.ts";
import { checkUserNodeAccess, userCanAccessNode } from "../cluster/node-access.ts";
import type { TerminalSink } from "../cluster/terminal-link.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { RuleRef } from "../policy/store.ts";
import type { SettingsStore } from "../settings/settings.ts";
import type { Db } from "../storage/db.ts";
import { newId } from "../util/id.ts";
import { AUTHORIZATION_DECLINED_MESSAGE } from "../util/tool-result.ts";
import { type PendingApproval, type RuleApprovalRequest, TerminalApprovals } from "./approval.ts";
import { START_CURSOR, type StyleScanResult, type StyleScanTarget, TerminalScreen } from "./emulator.ts";
import type { GuestHub, GuestTerminalSink } from "./guest-hub.ts";
import { type BuildTerminalInput, GuestTerminalLifecycle } from "./guest-lifecycle.ts";
import {
	closeViewer,
	INPUT_BUFFER_BYTES,
	OUTPUT_READ_BYTES,
	TerminalIo,
	VIEWER_BUFFER_BYTES,
	type WatchResult,
} from "./io.ts";
import { type ApprovedOpen, linkRequest, NodeTerminalLifecycle } from "./node-lifecycle.ts";
import {
	type ApprovalOutcome,
	type ApprovalPhase,
	type GuestId,
	type NodeId,
	type Terminal,
	type TerminalApproval,
	type TerminalCloseReason,
	TerminalError,
	type TerminalRead,
	type Viewer,
} from "./types.ts";
import { awaitingSignature, buildTerminalView } from "./view.ts";

export { DEFAULT_COLS, DEFAULT_ROWS } from "./defaults.ts";
export { awaitingSignature, INPUT_BUFFER_BYTES, OUTPUT_READ_BYTES, VIEWER_BUFFER_BYTES, type WatchResult };

const log = getServerLogger("terminals");

/** How long an exited terminal stays visible after its process ended (doc/design/pty.md "Lifecycle"). */
export const EXITED_RETENTION_MS = 5 * 60 * 1000;
/** The sweep that starts and checks idle timers. */
export const IDLE_SWEEP_MS = 1_000;

export interface TerminalServiceOptions {
	db: Db;
	cluster: Cluster;
	settings: SettingsStore;
	audit?: Audit;
	/** Test overrides. */
	exitedRetentionMs?: number;
	idleSweepMs?: number;
	/**
	 * A session's stored run state, for the idle rule. The runtime supplies `sessionStateOf`; a caller
	 * without sessions treats every one as idle.
	 */
	sessionState?: (sessionId: string) => Promise<"idle" | "running" | "awaiting" | undefined>;
	/**
	 * Told after a terminal rule approval appears or settles, so the acting session's run state follows
	 * it (doc/design/agent-runtime.md "Session state"): the runtime supplies `refreshState`.
	 */
	onApprovalChanged?: (sessionId: string) => void;
	/**
	 * Told after an agent-created privileged terminal starts or ends its signature wait, for the same
	 * run-state refresh.
	 */
	onAuthorizationChanged?: (sessionId: string) => void;
}

/** What a person asked for when opening a terminal from the WebUI or the API. */
export interface PersonOpenInput {
	user: SessionUser;
	node: string;
	argv?: readonly string[];
	privileged?: boolean;
	rows?: number;
	cols?: number;
}

/** What an agent's `pty_open` asked for. */
export interface AgentOpenInput {
	user: SessionUser;
	sessionId: string;
	chain: RuleRef[];
	node: string;
	argv?: readonly string[];
	privileged?: boolean;
	rows?: number;
	cols?: number;
	idleTimeoutMs: number;
	callKey?: string;
	/** The tool call's abort signal: a stopped session ends its waiting approval. */
	signal?: AbortSignal;
	/**
	 * The one gate of a rule request (doc/design/pty.md "Rules"): the tool layer creates the wait, runs Auto
	 * Review on it and waits for the decision. Absent when the caller has no review to run.
	 */
	authorize?: (terminal: Terminal, request: RuleApprovalRequest) => Promise<ApprovalOutcome>;
}

/**
 * The terminal subsystem. One instance per crhs process; it installs itself as the cluster's
 * terminal sink and is closed before the database is destroyed.
 */
export class TerminalService implements TerminalSink, GuestTerminalSink {
	readonly #db: Db;
	readonly #cluster: Cluster;
	readonly #settings: SettingsStore;
	readonly #audit: Audit | undefined;
	readonly #exitedRetentionMs: number;
	readonly #idleSweepMs: number;
	readonly #sessionState: (sessionId: string) => Promise<"idle" | "running" | "awaiting" | undefined>;
	#onApprovalChanged: (sessionId: string) => void;
	#onAuthorizationChanged: (sessionId: string) => void;
	#guestHub: GuestHub | undefined;
	#serverPublicKey: Uint8Array | undefined;
	readonly #terminals = new Map<string, Terminal>();
	readonly #approvals: TerminalApprovals;
	readonly #io: TerminalIo;
	readonly #guest: GuestTerminalLifecycle;
	readonly #node: NodeTerminalLifecycle;
	/** In-flight agent open requests keyed by `${sessionId}\0${callKey}` so concurrent replays share one creation. */
	readonly #inflightOpens = new Map<string, Promise<unknown>>();
	readonly #retention = new Map<string, NodeJS.Timeout>();
	readonly #nodeNames = new Map<string, string>();
	readonly #usernames = new Map<string, string | null>();
	readonly #pending = new Set<Promise<void>>();
	/** The idle sweep currently running; the interval skips a tick while it is set. */
	#sweepInFlight: Promise<void> | undefined;
	#sweep: NodeJS.Timeout | undefined;
	#closed = false;

	constructor(options: TerminalServiceOptions) {
		this.#db = options.db;
		this.#cluster = options.cluster;
		this.#settings = options.settings;
		this.#audit = options.audit;
		this.#exitedRetentionMs = options.exitedRetentionMs ?? EXITED_RETENTION_MS;
		this.#idleSweepMs = options.idleSweepMs ?? IDLE_SWEEP_MS;
		this.#sessionState = options.sessionState ?? (async () => "idle");
		this.#onApprovalChanged = options.onApprovalChanged ?? (() => {});
		this.#onAuthorizationChanged = options.onAuthorizationChanged ?? (() => {});
		this.#approvals = new TerminalApprovals({
			db: this.#db,
			audit: this.#audit,
			terminals: () => this.#terminals.values(),
			terminalById: (id) => this.#terminals.get(id),
			notifyApprovalChanged: (sessionId) => this.#onApprovalChanged(sessionId),
		});
		this.#io = new TerminalIo({
			cluster: this.#cluster,
			audit: this.#audit,
			guestHub: () => this.#guestHub,
			maybeRetireExited: (terminal) => this.#maybeRetireExited(terminal),
			closeTerminal: (terminal, reason, opts) => this.#closeTerminal(terminal, reason, opts),
		});
		this.#guest = new GuestTerminalLifecycle({
			db: this.#db,
			settings: this.#settings,
			audit: this.#audit,
			approvals: this.#approvals,
			io: this.#io,
			terminals: () => this.#terminals.values(),
			terminalById: (id) => this.#terminals.get(id),
			terminalCount: () => this.#terminals.size,
			sessionCount: (sessionId) => this.#sessionCount(sessionId),
			canSee: (user, terminal) => this.canSee(user, terminal),
			requireEnabled: () => this.#requireEnabled(),
			guestEnabled: () => this.guestEnabled,
			guestHub: () => this.#guestHub,
			serverPublicKey: () => this.#serverPublicKey,
			buildTerminal: (input) => this.#buildTerminal(input),
			registerTerminal: (terminal) => this.#registerTerminal(terminal),
			deduplicateOpen: (sessionId, callKey, onExisting, start) =>
				this.#deduplicateOpen(sessionId, callKey, onExisting, start),
			discardOpening: (terminal) => this.#discardOpening(terminal),
			closeTerminal: (terminal, reason, opts) => this.#closeTerminal(terminal, reason, opts),
			markExited: (terminal, exitCode, reason) => this.#markExited(terminal, exitCode, reason),
			auditOpen: (terminal, plan) => this.#auditOpen(terminal, plan),
			actorOf: (terminal) => this.#actorOf(terminal),
		});
		this.#node = new NodeTerminalLifecycle({
			db: this.#db,
			cluster: this.#cluster,
			settings: this.#settings,
			audit: this.#audit,
			approvals: this.#approvals,
			io: this.#io,
			terminals: () => this.#terminals.values(),
			terminalById: (id) => this.#terminals.get(id),
			terminalCount: () => this.#terminals.size,
			sessionCount: (sessionId) => this.#sessionCount(sessionId),
			requireEnabled: () => this.#requireEnabled(),
			checkNodeAccess: (terminal) => this.checkNodeAccess(terminal),
			notifyAuthorization: (terminal) => this.#notifyAuthorization(terminal),
			background: (what, work) => this.#background(what, work),
			buildTerminal: (input) => this.#buildTerminal(input),
			registerTerminal: (terminal) => this.#registerTerminal(terminal),
			deduplicateOpen: (sessionId, callKey, onExisting, start) =>
				this.#deduplicateOpen(sessionId, callKey, onExisting, start),
			failOpen: (terminal, error) => this.#failOpen(terminal, error),
			discardOpening: (terminal) => this.#discardOpening(terminal),
			closeTerminal: (terminal, reason, opts) => this.#closeTerminal(terminal, reason, opts),
			markExited: (terminal, exitCode, reason) => this.#markExited(terminal, exitCode, reason),
			auditOpen: (terminal, plan) => this.#auditOpen(terminal, plan),
		});
	}

	/**
	 * Follows terminal rule approvals, so the acting session's state becomes `awaiting/approval` and returns
	 * to `running` when it is decided. The runtime is created after the terminal service, so this is set
	 * afterwards instead of through the constructor.
	 */
	setApprovalListener(listener: ((sessionId: string) => void) | undefined): void {
		this.#onApprovalChanged = listener ?? (() => {});
	}

	/**
	 * Follows an agent-created privileged terminal's signature wait, so the acting session becomes
	 * `awaiting/authorization` and returns to `running` when the terminal opens, fails or is closed.
	 */
	setAuthorizationListener(listener: ((sessionId: string) => void) | undefined): void {
		this.#onAuthorizationChanged = listener ?? (() => {});
	}

	/** Installs the GuestHub and server Noise static public key for creating guest invites. */
	setGuestHub(hub: GuestHub | undefined, serverPublicKey?: Uint8Array): void {
		this.#guestHub = hub;
		this.#serverPublicKey = serverPublicKey;
	}

	/** Installs the sink and starts the idle sweep. */
	start(): void {
		this.#cluster.setTerminalSink(this);
		if (this.#sweep === undefined) {
			this.#sweep = setInterval(() => this.#tickIdle(), this.#idleSweepMs);
			this.#sweep.unref();
		}
	}

	/** Stops accepting work, closes every terminal and releases the timers. */
	async shutdown(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#sweep !== undefined) clearInterval(this.#sweep);
		this.#sweep = undefined;
		for (const timer of this.#retention.values()) clearTimeout(timer);
		this.#retention.clear();
		for (const terminal of [...this.#terminals.values()]) {
			this.#closeTerminal(terminal, "manual", { send: false, audit: false });
		}
		// A sweep may already be past its last await; it sees the closed registry and does nothing, but
		// wait for it so it cannot touch the database after it is destroyed.
		const sweep = this.#sweepInFlight;
		await Promise.allSettled(sweep === undefined ? [...this.#pending] : [...this.#pending, sweep]);
	}

	/** Whether the subsystem is on; turning it off closed every terminal already. */
	get enabled(): boolean {
		return this.#settings.current().pty.enabled;
	}

	/** Whether guest terminals are enabled (gated by pty.enabled). */
	get guestEnabled(): boolean {
		const pty = this.#settings.current().pty;
		return pty.enabled && pty.guestEnabled;
	}

	/** The longest `pty_watch` an agent may ask for, in milliseconds. */
	get watchTimeoutMaxMs(): number {
		return this.#settings.current().pty.watchTimeoutMaxMs;
	}

	/** A terminal by id, when it still exists. */
	get(id: string): Terminal | undefined {
		return this.#terminals.get(id);
	}

	/** Applies a settings change: turning the subsystem or guest terminals off closes matching terminals. */
	applySettings(): void {
		if (!this.enabled) this.closeAll("disabled");
		else if (!this.guestEnabled) this.closeAllGuests("disabled");
	}

	/** Every registered terminal the user may see, using the same access rules as requireTerminal. */
	async list(user: SessionUser): Promise<PtyListResponse> {
		const visible = [...this.#terminals.values()].filter((terminal) => this.canSee(user, terminal));
		visible.sort((a, b) => a.openedAt - b.openedAt || (a.id < b.id ? -1 : 1));
		const terminals = await Promise.all(visible.map((terminal) => this.view(terminal)));
		return { enabled: this.enabled, terminals };
	}

	/** Every terminal a user may see, without the subsystem's enabled flag. */
	async views(user: SessionUser): Promise<PtyView[]> {
		return (await this.list(user)).terminals;
	}

	/** A terminal's view, with its host info, user name, authorization wait and approval. */
	async view(terminal: Terminal): Promise<PtyView> {
		return buildTerminalView(terminal, {
			db: this.#db,
			usernameOf: (userId) => this.#username(userId),
			nodeNameOf: (nodeId) => this.#nodeName(nodeId),
		});
	}

	/** Whether a user sees a terminal: its user, or an administrator. Share viewers see nothing. */
	canSee(user: SessionUser, terminal: Terminal): boolean {
		return isAdmin(user) || terminal.userId === user.userId;
	}

	/**
	 * Existing-terminal requests use the in-memory registry to avoid a node-grant query per request.
	 * Grant changes remove revoked terminals from the registry, with periodic revalidation as a fallback.
	 */
	requireTerminal(user: SessionUser, id: string): Terminal {
		const terminal = this.#terminals.get(id);
		if (!terminal || !this.canSee(user, terminal)) {
			throw new TerminalError("not_found", "no such terminal");
		}
		return terminal;
	}

	/** Host-aware access check: node terminals require node access; guest terminals are governed by canSee. */
	async checkHostAccess(terminal: Terminal): Promise<boolean> {
		if (terminal.closing) return false;
		if (terminal.host.kind === "guest") return true;
		return this.checkNodeAccess(terminal);
	}

	/** A node terminal can run only while its owner can reach the node. */
	async checkNodeAccess(terminal: Terminal): Promise<boolean> {
		if (terminal.closing) return false;
		if (terminal.host.kind !== "node") return true;
		const allowed = await userCanAccessNode(this.#db, terminal.userId, terminal.host.nodeId);
		return this.#applyNodeAccess(terminal, allowed);
	}

	#applyNodeAccess(terminal: Terminal, allowed: boolean): boolean {
		if (terminal.closing) return false;
		if (allowed) return true;
		terminal.openError = new TerminalError("node_access_revoked", "access to the node was revoked");
		this.#closeTerminal(terminal, "node_access_revoked", { send: true, audit: true });
		return false;
	}

	async revalidateNodeAccess(): Promise<void> {
		const live = [...this.#terminals.values()].filter(
			(terminal): terminal is Terminal & { host: { kind: "node"; nodeId: NodeId; nodeName: string | null } } =>
				!terminal.closing && terminal.host.kind === "node",
		);
		const allowed = await checkUserNodeAccess(
			this.#db,
			live.map((terminal) => ({ userId: terminal.userId, nodeId: terminal.host.nodeId })),
		);
		for (const terminal of live) {
			this.#applyNodeAccess(terminal, allowed(terminal.userId, terminal.host.nodeId));
		}
	}

	/** Whether a session created or is associated with the terminal. */
	accessForSession(terminal: Terminal, sessionId: string): boolean {
		return terminal.createdBySessionId === sessionId || terminal.sessionIds.includes(sessionId);
	}

	// ---- open ----

	/** A person opens a terminal: only node access is checked, rules do not apply to people. */
	openForPerson(input: PersonOpenInput): Promise<Terminal> {
		return this.#node.openForPerson(input);
	}

	#findByCallKey(sessionId: string, callKey: string): Terminal | undefined {
		for (const existing of this.#terminals.values()) {
			if (existing.callKey === callKey && existing.createdBySessionId === sessionId && !existing.closing) {
				return existing;
			}
		}
		return undefined;
	}

	/**
	 * Deduplicates agent terminal creation by `(sessionId, callKey)`: concurrent or in-approval
	 * replays await the same in-flight promise, and post-creation replays reuse the existing
	 * terminal without allocating a second approval or quota slot.
	 */
	#deduplicateOpen<T>(
		sessionId: string,
		callKey: string | undefined,
		onExisting: (existing: Terminal) => T,
		start: () => Promise<T>,
	): Promise<T> {
		if (callKey === undefined) return start();
		const key = `${sessionId}\0${callKey}`;
		const inflight = this.#inflightOpens.get(key);
		if (inflight !== undefined) return inflight as Promise<T>;
		const existing = this.#findByCallKey(sessionId, callKey);
		if (existing !== undefined) return Promise.resolve(onExisting(existing));
		const promise = start().finally(() => {
			if (this.#inflightOpens.get(key) === promise) this.#inflightOpens.delete(key);
		});
		this.#inflightOpens.set(key, promise);
		return promise;
	}

	/** An agent opens a managed-node terminal via `pty_open(node: ...)`. */
	openForAgent(input: AgentOpenInput): Promise<Terminal> {
		return this.#node.openForAgent(input);
	}

	/** A person creates a guest terminal invite from the WebUI or API. */
	openGuestForPerson(input: {
		user: SessionUser;
		rows?: number;
		cols?: number;
		fallbackOrigin?: string;
	}): Promise<{ terminal: Terminal; inviteUrl: string; inviteExpiresAt: string }> {
		return this.#guest.openForPerson(input);
	}

	/** An agent creates a guest terminal invite via `pty_open(guest: true)`. */
	openGuestForAgent(input: {
		user: SessionUser;
		sessionId: string;
		chain: RuleRef[];
		rows?: number;
		cols?: number;
		idleTimeoutMs: number;
		callKey?: string;
		signal?: AbortSignal;
		authorize?: (terminal: Terminal, request: RuleApprovalRequest) => Promise<ApprovalOutcome>;
	}): Promise<{ terminal: Terminal; inviteUrl: string | null; inviteExpiresAt: string }> {
		return this.#guest.openForAgent(input);
	}

	/** Reissues a guest terminal's one-time invite URL (only in `awaiting_guest/invited` phase). */
	reissueGuestInvite(
		terminal: Terminal,
		user: SessionUser,
		fallbackOrigin?: string,
	): { terminal: Terminal; inviteUrl: string; inviteExpiresAt: string } {
		return this.#guest.reissueInvite(terminal, user, fallbackOrigin);
	}

	#buildTerminal(input: BuildTerminalInput): Terminal {
		const now = Date.now();
		const terminal: Terminal = {
			id: newId(),
			host: input.host,
			userId: input.userId,
			username: input.username,
			privileged: input.privileged,
			argv: [...input.argv],
			rows: input.rows,
			cols: input.cols,
			title: "",
			createdBySessionId: input.creatingSessionId,
			sessionIds: [],
			idleTimeoutMs: input.idleTimeoutMs,
			openedAt: now,
			state: input.state,
			exitCode: null,
			exitReason: null,
			endedAt: null,
			lastActivityAt: now,
			idleSince: null,
			scrollbackBytes: this.#settings.current().pty.scrollbackBytes,
			screen: input.rows !== null && input.cols !== null ? new TerminalScreen(input.rows, input.cols) : null,
			connection: null,
			viewers: new Map(),
			bytesIn: 0,
			bytesOut: 0,
			outputReceived: 0,
			inputSent: 0,
			inputStart: 0,
			inputBuffer: new Uint8Array(0),
			authorization: null,
			approval: null,
			approvalDecision: null,
			watches: new Map(),
			cursors: new Map(),
			openWaiter: null,
			callKey: input.callKey,
			openError: null,
			closing: false,
		};
		if (input.creatingSessionId !== null) {
			terminal.cursors.set(input.creatingSessionId, { read: START_CURSOR, scan: START_CURSOR });
		}
		return terminal;
	}

	#registerTerminal(terminal: Terminal): Terminal {
		this.#terminals.set(terminal.id, terminal);
		if (terminal.screen) this.#io.wireEmulatorAnswers(terminal);
		if (terminal.host.kind === "node" && terminal.host.nodeName !== null) {
			this.#nodeNames.set(terminal.host.nodeId, terminal.host.nodeName);
		}
		this.#usernames.set(terminal.userId, terminal.username);
		return terminal;
	}

	#sessionCount(sessionId: string): number {
		let count = 0;
		for (const terminal of this.#terminals.values()) {
			if (terminal.createdBySessionId === sessionId || terminal.sessionIds.includes(sessionId)) count++;
		}
		return count;
	}

	/** Tells the runtime that an agent-created terminal's signature wait may have started or ended. */
	#notifyAuthorization(terminal: Terminal): void {
		if (terminal.createdBySessionId !== null) this.#onAuthorizationChanged(terminal.createdBySessionId);
	}

	/** Rejected by the user, Auto Review or the node: the opening terminal disappears without a close audit. */
	#failOpen(terminal: Terminal, error: Error): void {
		terminal.openError = error;
		if (this.#terminals.get(terminal.id) === terminal) this.#terminals.delete(terminal.id);
		this.#approvals.finishApproval(terminal, { decision: "rejected", reason: error.message });
		terminal.openWaiter?.reject(error);
		terminal.openWaiter = null;
		this.#retention.delete(terminal.id);
		terminal.screen?.dispose();
		terminal.screen = null;
		for (const viewer of terminal.viewers.values()) closeViewer(viewer, "closed");
		terminal.viewers.clear();
		this.#notifyAuthorization(terminal);
	}

	/** Ends an opening terminal that the rules rejected; the failure is reported by the caller. */
	#discardOpening(terminal: Terminal): void {
		if (this.#terminals.get(terminal.id) === terminal) this.#terminals.delete(terminal.id);
		this.#approvals.finishApproval(terminal, { decision: "rejected", reason: "the open ended" });
		terminal.openWaiter?.reject(new TerminalError("open_failed", "the terminal did not open"));
		terminal.openWaiter = null;
		terminal.screen?.dispose();
		terminal.screen = null;
		this.#notifyAuthorization(terminal);
	}

	#auditOpen(terminal: Terminal, plan: ApprovedOpen | null): void {
		this.#audit?.record({
			actor: this.#actorOf(terminal),
			action: "pty.opened",
			target: { type: "pty", id: terminal.id },
			detail: {
				hostKind: terminal.host.kind,
				...(terminal.host.kind === "node" ? { node: terminal.host.nodeId } : { guestId: terminal.host.guestId }),
				privileged: terminal.privileged,
				argv: terminal.argv,
				size: terminal.rows !== null && terminal.cols !== null ? { rows: terminal.rows, cols: terminal.cols } : null,
				creating_session: terminal.createdBySessionId,
				authorization: plan?.via ?? "none",
				attempt: terminal.authorization?.attempt ?? 0,
			},
		});
	}

	#actorOf(terminal: Terminal): AuditActor {
		return terminal.createdBySessionId === null
			? { type: "user", id: terminal.userId, onBehalfOfUserId: terminal.userId }
			: { type: "session", id: terminal.createdBySessionId, onBehalfOfUserId: terminal.userId };
	}

	// ---- sizing, input, output and viewers ----

	resize(terminal: Terminal, rows: number, cols: number): Promise<void> {
		return this.#io.resize(terminal, rows, cols);
	}

	write(terminal: Terminal, bytes: Uint8Array): Promise<void> {
		return this.#io.write(terminal, bytes);
	}

	screen(
		terminal: Terminal,
	): Promise<{ text: string; cursor: { row: number; col: number }; rows: number; cols: number }> {
		return this.#io.screen(terminal);
	}

	scanStyle(terminal: Terminal, targets: readonly StyleScanTarget[]): Promise<StyleScanResult> {
		return this.#io.scanStyle(terminal, targets);
	}

	read(terminal: Terminal, sessionId: string, options: { matched?: boolean } = {}): Promise<TerminalRead> {
		return this.#io.read(terminal, sessionId, options);
	}

	watch(
		terminal: Terminal,
		sessionId: string,
		options: { timeoutMs: number; keywords: readonly string[]; bell: boolean; signal?: AbortSignal },
	): Promise<WatchResult> {
		return this.#io.watch(terminal, sessionId, options);
	}

	attachViewer(
		terminal: Terminal,
		user: SessionUser,
		socket: WebSocket,
		clientAddress: string | null,
		options: { cancelled?: () => boolean } = {},
	): Promise<Viewer> {
		return this.#io.attachViewer(terminal, user, socket, clientAddress, options);
	}

	detachViewer(terminal: Terminal, viewer: Viewer): void {
		this.#io.detachViewer(terminal, viewer);
	}

	// ---- associations ----

	/** Associates one of the terminal's user's sessions; an administrator may associate the user's. */
	async associate(terminal: Terminal, sessionId: string, actor: SessionUser): Promise<void> {
		if (terminal.sessionIds.includes(sessionId)) return;
		const session = await this.#db
			.selectFrom("sessions")
			.select(["id", "owner_user_id"])
			.where("id", "=", sessionId)
			.executeTakeFirst();
		if (!session) throw new TerminalError("session_not_found", "no such session");
		if (session.owner_user_id !== terminal.userId) {
			throw new TerminalError("session_not_owned", "the session belongs to another user");
		}
		const max = this.#settings.current().pty.maxPerSession;
		if (this.#sessionCount(sessionId) >= max) {
			throw new TerminalError("limit_session", `a session may be associated with at most ${max} terminals`);
		}
		terminal.sessionIds.push(sessionId);
		const now = terminal.screen?.cursorNow() ?? START_CURSOR;
		terminal.cursors.set(sessionId, {
			read: now,
			scan: now,
		});
		this.#audit?.record({
			actor: { type: "user", id: actor.userId, onBehalfOfUserId: actor.userId },
			action: "pty.associated",
			target: { type: "pty", id: terminal.id },
			detail: { session: sessionId },
		});
	}

	async unassociate(terminal: Terminal, sessionId: string, actor: SessionUser): Promise<void> {
		const index = terminal.sessionIds.indexOf(sessionId);
		if (index === -1) return;
		terminal.sessionIds.splice(index, 1);
		terminal.cursors.delete(sessionId);
		this.#audit?.record({
			actor: { type: "user", id: actor.userId, onBehalfOfUserId: actor.userId },
			action: "pty.unassociated",
			target: { type: "pty", id: terminal.id },
			detail: { session: sessionId },
		});
	}

	// ---- closing ----

	/** Closes one terminal with a reason; idempotent. */
	async close(terminal: Terminal, reason: TerminalCloseReason): Promise<void> {
		if (this.#terminals.get(terminal.id) !== terminal) return;
		this.#closeTerminal(terminal, reason, { send: true, audit: true });
	}

	/**
	 * Removes a terminal and tells the node to drop it. `pty.close` is best effort: a node that is
	 * already gone has nothing left to close, and crha drops terminals it does not know as a success.
	 */
	#closeTerminal(
		terminal: Terminal,
		reason: TerminalCloseReason,
		options: { send: boolean; audit: boolean; declineReason?: string },
	): void {
		if (terminal.closing) return;
		terminal.closing = true;
		if (this.#terminals.get(terminal.id) === terminal) this.#terminals.delete(terminal.id);
		const retention = this.#retention.get(terminal.id);
		if (retention) clearTimeout(retention);
		this.#retention.delete(terminal.id);
		for (const viewer of terminal.viewers.values()) closeViewer(viewer, reason);
		terminal.viewers.clear();
		for (const cancel of terminal.watches.values()) cancel();
		terminal.watches.clear();
		if (terminal.openWaiter !== null) {
			const error = terminal.openError ?? new TerminalError("closed", `the terminal was closed (${reason})`);
			terminal.openError = error;
			terminal.openWaiter.reject(error);
			terminal.openWaiter = null;
		}
		this.#approvals.finishApproval(terminal, { decision: "rejected", reason: `the terminal closed (${reason})` });
		this.#notifyAuthorization(terminal);
		terminal.connection?.close();
		terminal.connection = null;
		terminal.screen?.dispose();
		terminal.screen = null;
		if (terminal.host.kind === "node") {
			if (options.send) {
				void linkRequest(this.#cluster, terminal.host.nodeId, "pty.close", {
					ptyId: terminal.id,
					reason,
				});
			}
		} else {
			if (options.send) {
				this.#guestHub?.close(terminal.host.guestId, terminal.id, reason);
			}
			this.#guestHub?.cleanup(terminal.id, terminal.host.guestId);
		}
		if (options.audit) {
			this.#audit?.record({
				actor: this.#actorOf(terminal),
				action: "pty.closed",
				target: { type: "pty", id: terminal.id },
				detail: {
					hostKind: terminal.host.kind,
					reason,
					...(options.declineReason ? { declineReason: options.declineReason } : {}),
					exit_code: terminal.exitCode,
					duration_ms: Date.now() - terminal.openedAt,
					bytes_in: terminal.bytesIn,
					bytes_out: terminal.bytesOut,
				},
			});
		}
	}

	/** Closes every terminal with a reason (subsystem off, node removed). */
	closeAll(reason: TerminalCloseReason, nodeId?: string): void {
		for (const terminal of [...this.#terminals.values()]) {
			if (nodeId !== undefined && (terminal.host.kind !== "node" || terminal.host.nodeId !== nodeId)) continue;
			this.#closeTerminal(terminal, reason, { send: true, audit: true });
		}
	}

	/** Closes every guest terminal with a reason (e.g. `pty.guest_enabled` turned off). */
	closeAllGuests(reason: TerminalCloseReason): void {
		for (const terminal of [...this.#terminals.values()]) {
			if (terminal.host.kind !== "guest") continue;
			this.#closeTerminal(terminal, reason, { send: true, audit: true });
		}
	}

	// ---- rules and approvals ----

	beginRuleApproval(terminal: Terminal, request: RuleApprovalRequest, phase: ApprovalPhase): Promise<PendingApproval> {
		return this.#approvals.beginRuleApproval(terminal, request, phase);
	}

	waitForDecision(terminal: Terminal, approval: PendingApproval, signal?: AbortSignal): Promise<ApprovalOutcome> {
		return this.#approvals.waitForDecision(terminal, approval, signal);
	}

	pendingApproval(terminal: Terminal): PendingApproval | null {
		return this.#approvals.pendingApproval(terminal);
	}

	publishWait(terminal: Terminal, approval: PendingApproval): void {
		this.#approvals.publishWait(terminal, approval);
	}

	recordReview(terminal: Terminal, approval: PendingApproval, review: ReviewVerdict): void {
		this.#approvals.recordReview(terminal, approval, review);
	}

	approveReviewed(terminal: Terminal, approval: PendingApproval, review: ReviewVerdict): void {
		this.#approvals.approveReviewed(terminal, approval, review);
	}

	decideApproval(terminal: Terminal, user: SessionUser, body: ApprovalBody): Promise<void> {
		return this.#approvals.decideApproval(terminal, user, body);
	}

	rejectApprovals(sessionIds: readonly string[], reason: string): void {
		this.#approvals.rejectApprovals(sessionIds, reason);
	}

	pendingApprovals(): { terminal: Terminal; approval: TerminalApproval }[] {
		return this.#approvals.pendingApprovals();
	}

	/**
	 * The agent-created privileged terminals waiting for their owner's signature (doc/design/pty.md
	 * "Approvals"). A rule approval still holds the open, and a person-opened terminal has no session to
	 * dock into: neither is a signature wait yet.
	 */
	pendingAuthorizations(): Terminal[] {
		const waiting: Terminal[] = [];
		for (const terminal of this.#terminals.values()) {
			if (awaitingSignature(terminal) && terminal.createdBySessionId !== null) {
				waiting.push(terminal);
			}
		}
		return waiting;
	}

	hasPendingApproval(sessionId: string): boolean {
		return this.#approvals.hasPendingApproval(sessionId);
	}

	hasPendingAuthorization(sessionId: string): boolean {
		for (const terminal of this.#terminals.values()) {
			if (terminal.createdBySessionId === sessionId && awaitingSignature(terminal)) {
				return true;
			}
		}
		return false;
	}

	pendingAuthorizationSessions(): Set<string> {
		const sessions = new Set<string>();
		for (const terminal of this.#terminals.values()) {
			if (terminal.createdBySessionId !== null && awaitingSignature(terminal)) {
				sessions.add(terminal.createdBySessionId);
			}
		}
		return sessions;
	}

	pendingApprovalSessions(): Set<string> {
		return this.#approvals.pendingApprovalSessions();
	}

	pendingApprovalOf(terminalId: string): { terminal: Terminal; approval: TerminalApproval } | undefined {
		return this.#approvals.pendingApprovalOf(terminalId);
	}

	/** The owner declined to sign an opening privileged terminal: it never opens. */
	rejectAuthorization(terminal: Terminal, reason: string | undefined): void {
		if (!awaitingSignature(terminal)) {
			throw new TerminalError("not_waiting", "the terminal is not waiting for an authorization");
		}
		const trimmed = reason?.trim().slice(0, 1000) || undefined;
		this.#failOpen(
			terminal,
			new TerminalError("authorization_declined", trimmed ?? AUTHORIZATION_DECLINED_MESSAGE, {
				by: { type: "user", id: terminal.userId },
				...(trimmed ? { reason: trimmed } : {}),
			}),
		);
	}

	// ---- session events ----

	/**
	 * A session was deleted: if it created the terminal, the terminal closes (`session_deleted`);
	 * the association disappears otherwise.
	 */
	sessionDeleted(sessionId: string): void {
		for (const terminal of [...this.#terminals.values()]) {
			if (terminal.createdBySessionId === sessionId) {
				this.#closeTerminal(terminal, "session_deleted", { send: true, audit: true });
				continue;
			}
			const index = terminal.sessionIds.indexOf(sessionId);
			if (index === -1) continue;
			terminal.sessionIds.splice(index, 1);
			terminal.cursors.delete(sessionId);
		}
	}

	// ---- cluster sink ----

	onTrustSummary(nodeId: string): void {
		this.#node.onTrustSummary(nodeId);
	}

	onAuthorizationSubmitted(userId: string, payload: { taskIds: readonly string[] | null }): void {
		this.#node.onAuthorizationSubmitted(userId, payload);
	}

	onLinkLost(nodeId: string): void {
		for (const terminal of this.#terminals.values()) {
			if (terminal.host.kind !== "node" || terminal.host.nodeId !== nodeId) continue;
			terminal.connection?.close();
			terminal.connection = null;
		}
	}

	onNodeRemoved(nodeId: string): void {
		this.closeAll("node_removed", nodeId);
	}

	nodeRevoked(nodeId: string): void {
		this.closeAll("node_removed", nodeId);
	}

	userRemoved(userId: string): void {
		for (const terminal of [...this.#terminals.values()]) {
			if (terminal.userId !== userId) continue;
			this.#closeTerminal(terminal, "user_removed", { send: true, audit: true });
		}
	}

	onPtyList(nodeId: string, statuses: readonly PtyStatus[]): void {
		this.#node.onPtyList(nodeId, statuses);
	}

	ptyConnectionOffset(nodeId: string, ptyId: string): number | undefined {
		return this.#node.ptyConnectionOffset(nodeId, ptyId);
	}

	onPtyExited(nodeId: string, exit: { ptyId: string; exitCode: number; reason: string }): void {
		this.#node.onPtyExited(nodeId, exit);
	}

	#markExited(terminal: Terminal, exitCode: number, reason: "exited" | "helper_lost"): void {
		if (terminal.state === "exited") return;
		terminal.state = "exited";
		terminal.exitCode = exitCode;
		terminal.exitReason = reason;
		terminal.endedAt = Date.now();
		terminal.lastActivityAt = terminal.endedAt;
		terminal.idleSince = null;
		for (const cancel of terminal.watches.values()) cancel();
		terminal.watches.clear();
		for (const viewer of terminal.viewers.values()) {
			this.#io.sendJson(viewer.socket, { type: "exited", exitCode, reason });
		}
		this.#io.broadcastState(terminal);
		this.#scheduleRetention(terminal);
	}

	#scheduleRetention(terminal: Terminal): void {
		const existing = this.#retention.get(terminal.id);
		if (existing) clearTimeout(existing);
		const timer = setTimeout(() => this.#maybeRetireExited(terminal), this.#exitedRetentionMs);
		timer.unref();
		this.#retention.set(terminal.id, timer);
	}

	/** An exited terminal goes once five minutes passed and the last viewer detached. */
	#maybeRetireExited(terminal: Terminal): void {
		if (terminal.state !== "exited" || terminal.endedAt === null) return;
		if (terminal.viewers.size > 0) return;
		if (Date.now() - terminal.endedAt < this.#exitedRetentionMs) return;
		this.#closeTerminal(terminal, terminal.exitReason === "helper_lost" ? "helper_lost" : "exited", {
			send: true,
			audit: true,
		});
	}

	onDataConnection(
		nodeId: string,
		ws: WebSocket,
		ciphers: TransportCiphers,
		init: { ptyId: string; inputReceived: number },
	): void {
		this.#node.onDataConnection(nodeId, ws, ciphers, init);
	}

	/** Accepts a guest terminal's data connection (`/guest/pty`). */
	onGuestDataConnection(
		guestId: GuestId,
		ws: WebSocket,
		ciphers: TransportCiphers,
		init: { ptyId: string; inputReceived: number },
	): void {
		this.#guest.onDataConnection(guestId, ws, ciphers, init);
	}

	// ---- GuestTerminalSink ----

	onGuestClaimed(
		guestId: GuestId,
		terminalId: string,
		meta: { claimDeadline: number; hostname: string | null; clientAddress: string | null; crhuVersion: string | null },
	): void {
		this.#guest.onClaimed(guestId, terminalId, meta);
	}

	onGuestClaimConflict(guestId: GuestId, terminalId: string, clientAddress: string | null): void {
		this.#guest.onClaimConflict(guestId, terminalId, clientAddress);
	}

	onGuestConnected(guestId: GuestId, terminalId: string, connected: boolean): void {
		this.#guest.onConnected(guestId, terminalId, connected);
	}

	onGuestAccepted(
		guestId: GuestId,
		terminalId: string,
		meta: { rows: number; cols: number; localAttached: boolean },
	): void {
		this.#guest.onAccepted(guestId, terminalId, meta);
	}

	onGuestDeclined(guestId: GuestId, terminalId: string, reason: string): void {
		this.#guest.onDeclined(guestId, terminalId, reason);
	}

	onGuestResize(guestId: GuestId, terminalId: string, rows: number, cols: number): Promise<void> {
		return this.#guest.onResize(guestId, terminalId, rows, cols);
	}

	onGuestActivity(guestId: GuestId, terminalId: string): void {
		this.#guest.onActivity(guestId, terminalId);
	}

	onGuestExited(guestId: GuestId, terminalId: string, exitCode: number, reason: string): boolean {
		return this.#guest.onExited(guestId, terminalId, exitCode, reason);
	}

	onGuestTimeout(guestId: GuestId, terminalId: string, reason: "guest_expired" | "guest_aborted" | "guest_lost"): void {
		this.#guest.onTimeout(guestId, terminalId, reason);
	}

	guestConnectionOffset(guestId: GuestId, ptyId: string): number | undefined {
		return this.#guest.connectionOffset(guestId, ptyId);
	}

	// ---- idle ----

	/**
	 * One interval tick: skip it while the previous sweep still runs, so two sweeps never interleave on
	 * the same terminals; a failed sweep is logged and the next tick starts a fresh one.
	 */
	#tickIdle(): void {
		if (this.#closed || this.#sweepInFlight !== undefined) return;
		const running = this.#sweepIdle().catch((err: unknown) => log.error("idle sweep failed: {error}", { error: err }));
		this.#sweepInFlight = running;
		void running.finally(() => {
			if (this.#sweepInFlight === running) this.#sweepInFlight = undefined;
		});
	}

	async #sweepIdle(): Promise<void> {
		if (this.#closed) return;
		for (const terminal of [...this.#terminals.values()]) {
			if (terminal.state !== "running") continue;
			const timeout = terminal.idleTimeoutMs;
			if (timeout === null) continue;
			// The viewer and watch checks are repeated after the session reads below: either can appear
			// while this sweep waits, and a terminal someone attached to must not become idle.
			if (terminal.viewers.size > 0 || terminal.watches.size > 0) {
				terminal.idleSince = null;
				continue;
			}
			const idle = await this.#sessionsIdle(terminal);
			if (this.#closed) return;
			// The session reads yielded, so re-check the terminal itself: it may have been closed or have
			// exited, or a viewer or watch may have arrived. `now` is read here, after the await, so a
			// slow read never makes the timer look older than it is.
			if (this.#terminals.get(terminal.id) !== terminal || terminal.state !== "running" || terminal.closing) {
				continue;
			}
			if (!idle || terminal.viewers.size > 0 || terminal.watches.size > 0) {
				terminal.idleSince = null;
				continue;
			}
			const now = Date.now();
			if (terminal.idleSince === null) {
				terminal.idleSince = now;
				continue;
			}
			if (now - terminal.idleSince < timeout) continue;
			await this.close(terminal, "idle");
		}
	}

	/** Whether every session that created or is associated with the terminal is idle. */
	async #sessionsIdle(terminal: Terminal): Promise<boolean> {
		const ids = [
			...(terminal.createdBySessionId === null ? [] : [terminal.createdBySessionId]),
			...terminal.sessionIds,
		];
		for (const id of ids) {
			// A deleted session is no reason to keep a terminal alive.
			const state = await this.#sessionState(id);
			if (state !== undefined && state !== "idle") return false;
		}
		return true;
	}

	// ---- helpers ----

	#requireEnabled(): void {
		if (!this.enabled) throw new TerminalError("disabled", "the terminal subsystem is turned off");
	}

	#background(what: string, work: Promise<unknown>): void {
		const tracked: Promise<void> = work
			.then(() => {})
			.catch((err: unknown) => log.error("{what}: {error}", { what, error: err }))
			.then(() => {
				this.#pending.delete(tracked);
			});
		this.#pending.add(tracked);
	}

	async #nodeName(nodeId: string): Promise<string | null> {
		const cached = this.#nodeNames.get(nodeId);
		if (cached !== undefined) return cached;
		const row = await this.#db.selectFrom("nodes").select("name").where("id", "=", nodeId).executeTakeFirst();
		if (row) this.#nodeNames.set(nodeId, row.name);
		return row?.name ?? null;
	}

	async #username(userId: string): Promise<string | null> {
		if (this.#usernames.has(userId)) return this.#usernames.get(userId) ?? null;
		const row = await this.#db.selectFrom("users").select("username").where("id", "=", userId).executeTakeFirst();
		this.#usernames.set(userId, row?.username ?? null);
		return row?.username ?? null;
	}
}
