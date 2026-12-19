/**
 * Guest PTY lifecycle collaborator (doc/design/pty.md "Guest terminals"): invite creation and
 * reissue, guest quota checks, `guest.pty.create` rule evaluation, and `GuestTerminalSink`
 * callbacks for claim, accept, decline, resize, activity, exit, and timeout.
 */
import type { TransportCiphers } from "@crh/noise";
import type { WebSocket } from "ws";
import type { Audit, AuditActor } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { evaluate } from "../policy/rules.ts";
import { loadChain, type RuleRef } from "../policy/store.ts";
import type { SettingsStore } from "../settings/settings.ts";
import type { Db } from "../storage/db.ts";
import { newId } from "../util/id.ts";
import { APPROVAL_REJECTED_MESSAGE } from "../util/tool-result.ts";
import type { RuleApprovalRequest, TerminalApprovals } from "./approval.ts";
import { DEFAULT_COLS, DEFAULT_ROWS } from "./defaults.ts";
import { TerminalScreen } from "./emulator.ts";
import { buildGuestInviteUrl, GUEST_INVITE_TIMEOUT_MS, type GuestHub } from "./guest-hub.ts";
import type { TerminalIo } from "./io.ts";
import {
	type ApprovalOutcome,
	asGuestId,
	type GuestId,
	type Terminal,
	type TerminalCloseReason,
	TerminalError,
	type TerminalHost,
	type TerminalState,
} from "./types.ts";

export interface BuildTerminalInput {
	host: TerminalHost;
	userId: string;
	username: string;
	privileged: boolean;
	argv: readonly string[];
	rows: number | null;
	cols: number | null;
	creatingSessionId: string | null;
	idleTimeoutMs: number | null;
	callKey: string | null;
	state: TerminalState;
}

export interface GuestTerminalLifecycleOptions {
	db: Db;
	settings: SettingsStore;
	audit: Audit | undefined;
	approvals: TerminalApprovals;
	io: TerminalIo;
	terminals: () => Iterable<Terminal>;
	terminalById: (id: string) => Terminal | undefined;
	terminalCount: () => number;
	sessionCount: (sessionId: string) => number;
	canSee: (user: SessionUser, terminal: Terminal) => boolean;
	requireEnabled: () => void;
	guestEnabled: () => boolean;
	guestHub: () => GuestHub | undefined;
	serverPublicKey: () => Uint8Array | undefined;
	buildTerminal: (input: BuildTerminalInput) => Terminal;
	registerTerminal: (terminal: Terminal) => Terminal;
	deduplicateOpen: <T>(
		sessionId: string,
		callKey: string | undefined,
		onExisting: (existing: Terminal) => T,
		start: () => Promise<T>,
	) => Promise<T>;
	discardOpening: (terminal: Terminal) => void;
	closeTerminal: (
		terminal: Terminal,
		reason: TerminalCloseReason,
		options: { send: boolean; audit: boolean; declineReason?: string },
	) => void;
	markExited: (terminal: Terminal, exitCode: number, reason: "exited" | "helper_lost") => void;
	auditOpen: (terminal: Terminal, plan: null) => void;
	actorOf: (terminal: Terminal) => AuditActor;
}

export class GuestTerminalLifecycle {
	readonly #options: GuestTerminalLifecycleOptions;

	constructor(options: GuestTerminalLifecycleOptions) {
		this.#options = options;
	}

	/** A person creates a guest terminal invite from the WebUI or API. */
	async openForPerson(input: {
		user: SessionUser;
		rows?: number;
		cols?: number;
		fallbackOrigin?: string;
	}): Promise<{ terminal: Terminal; inviteUrl: string; inviteExpiresAt: string }> {
		this.#requireGuestEnabled();
		const hasSize = input.rows !== undefined || input.cols !== undefined;
		const rows = hasSize ? (input.rows ?? DEFAULT_ROWS) : null;
		const cols = hasSize ? (input.cols ?? DEFAULT_COLS) : null;
		if (rows !== null && cols !== null) this.#validateSize(rows, cols);
		const baseUrl = this.#resolveGuestBaseUrl(input.fallbackOrigin);
		this.#checkGuestLimits(input.user.userId, null);
		return this.#createGuestTerminal({
			user: input.user,
			rows,
			cols,
			creatingSessionId: null,
			idleTimeoutMs: null,
			callKey: null,
			baseUrl,
		});
	}

	/** An agent creates a guest terminal invite via `pty_open(guest: true)`. */
	async openForAgent(input: {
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
		this.#requireGuestEnabled();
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
		const hasSize = input.rows !== undefined || input.cols !== undefined;
		const rows = hasSize ? (input.rows ?? DEFAULT_ROWS) : null;
		const cols = hasSize ? (input.cols ?? DEFAULT_COLS) : null;
		if (rows !== null && cols !== null) this.#validateSize(rows, cols);
		return this.#options.deduplicateOpen<{ terminal: Terminal; inviteUrl: string | null; inviteExpiresAt: string }>(
			input.sessionId,
			input.callKey,
			(existing) => {
				if (existing.host.kind !== "guest") {
					throw new TerminalError("invalid_argument", "call key already belongs to a node terminal");
				}
				return {
					terminal: existing,
					inviteUrl: null,
					inviteExpiresAt: new Date(existing.host.inviteExpiresAt).toISOString(),
				};
			},
			async () => {
				const baseUrl = this.#resolveGuestBaseUrl(undefined);
				this.#checkGuestLimits(input.user.userId, input.sessionId);

				const chain = await loadChain(this.#options.db, input.chain);
				const evaluation = evaluate(chain, {
					method: "guest.pty.create",
					target: "",
					privileged: false,
				});
				if (evaluation.result === "deny") {
					throw new TerminalError("rule_denied", "the session's rules deny creating a guest terminal");
				}

				this.#requireGuestEnabled();
				this.#checkGuestLimits(input.user.userId, input.sessionId);

				if (evaluation.result === "require-approval") {
					const guestId = asGuestId(newId());
					const pendingTerminal = this.#options.registerTerminal(
						this.#options.buildTerminal({
							host: {
								kind: "guest",
								guestId,
								phase: "invited",
								inviteExpiresAt: Date.now(),
								claimDeadline: null,
								connected: false,
								hostname: null,
								clientAddress: null,
								crhuVersion: null,
								claimConflict: false,
								localAttached: false,
							},
							userId: input.user.userId,
							username: input.user.username,
							privileged: false,
							argv: [],
							rows,
							cols,
							creatingSessionId: input.sessionId,
							idleTimeoutMs: input.idleTimeoutMs,
							callKey: input.callKey ?? null,
							state: "pending",
						}),
					);
					try {
						const request: RuleApprovalRequest = {
							method: "guest.pty.create",
							privileged: false,
							host: { kind: "guest", guestId, hostname: null },
							sessionId: input.sessionId,
							argv: [],
							input: null,
							keys: [],
							screen: "",
							chain: [...input.chain],
							attempt: 0,
						};
						const outcome = await this.#options.approvals.ruleOutcome(
							pendingTerminal,
							request,
							input.authorize,
							input.signal,
						);
						if (outcome.decision !== "approved") {
							const reason = outcome.reason?.trim() || undefined;
							throw (
								pendingTerminal.openError ??
								new TerminalError("approval_rejected", reason ?? APPROVAL_REJECTED_MESSAGE, {
									...(outcome.by ? { by: outcome.by } : {}),
									...(reason ? { reason } : {}),
								})
							);
						}
						this.#requireGuestEnabled();
						return this.#issueInviteForTerminal(pendingTerminal, baseUrl, false);
					} catch (err) {
						this.#options.discardOpening(pendingTerminal);
						throw err;
					}
				}

				return this.#createGuestTerminal({
					user: input.user,
					rows,
					cols,
					creatingSessionId: input.sessionId,
					idleTimeoutMs: input.idleTimeoutMs,
					callKey: input.callKey ?? null,
					baseUrl,
				});
			},
		);
	}

	/** Reissues a guest terminal's one-time invite URL (only in `awaiting_guest/invited` phase). */
	reissueInvite(
		terminal: Terminal,
		user: SessionUser,
		fallbackOrigin?: string,
	): { terminal: Terminal; inviteUrl: string; inviteExpiresAt: string } {
		this.#requireGuestEnabled();
		if (!this.#options.canSee(user, terminal)) {
			throw new TerminalError("not_found", "no such terminal");
		}
		if (terminal.host.kind !== "guest") {
			throw new TerminalError("not_guest", "this terminal is not a guest terminal");
		}
		if (terminal.state !== "awaiting_guest" || terminal.host.phase !== "invited") {
			throw new TerminalError("not_invited", "the guest invite can only be reissued while unclaimed");
		}
		const baseUrl = this.#resolveGuestBaseUrl(fallbackOrigin);
		return this.#issueInviteForTerminal(terminal, baseUrl, true);
	}

	onDataConnection(
		guestId: GuestId,
		ws: WebSocket,
		ciphers: TransportCiphers,
		init: { ptyId: string; inputReceived: number },
	): void {
		const terminal = this.#getGuestTerminal(guestId, init.ptyId);
		if (!terminal || (terminal.state !== "running" && terminal.state !== "exited")) {
			try {
				ws.close(1008, "unknown terminal");
			} catch {}
			return;
		}
		this.#options.io.acceptDataConnection(terminal, guestId, ws, ciphers, init);
	}

	onClaimed(
		guestId: GuestId,
		terminalId: string,
		meta: { claimDeadline: number; hostname: string | null; clientAddress: string | null; crhuVersion: string | null },
	): void {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (!terminal) return;
		terminal.host.phase = "claimed";
		terminal.host.claimDeadline = meta.claimDeadline;
		terminal.host.connected = true;
		terminal.host.hostname = meta.hostname;
		terminal.host.clientAddress = meta.clientAddress;
		terminal.host.crhuVersion = meta.crhuVersion;
		terminal.lastActivityAt = Date.now();
		this.#options.io.broadcastState(terminal);
	}

	onClaimConflict(guestId: GuestId, terminalId: string, clientAddress: string | null): void {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (!terminal) return;
		terminal.host.claimConflict = true;
		this.#options.audit?.record({
			actor: { type: "system", id: "guest" },
			action: "pty.guest_claim_conflict",
			target: { type: "pty", id: terminal.id },
			detail: { guestId, clientAddress },
		});
		this.#options.io.broadcastState(terminal);
	}

	onConnected(guestId: GuestId, terminalId: string, connected: boolean): void {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (!terminal) return;
		terminal.host.connected = connected;
		if (!connected) {
			terminal.connection?.close();
			terminal.connection = null;
		}
		this.#options.io.broadcastState(terminal);
	}

	onAccepted(guestId: GuestId, terminalId: string, meta: { rows: number; cols: number; localAttached: boolean }): void {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (!terminal) return;
		terminal.host.localAttached = meta.localAttached;
		if (terminal.state === "running" || terminal.state === "exited") return;
		if (terminal.state !== "awaiting_guest") return;
		if (terminal.rows === null || terminal.cols === null) {
			if (meta.rows >= 1 && meta.cols >= 1 && meta.rows <= 1000 && meta.cols <= 1000) {
				terminal.rows = meta.rows;
				terminal.cols = meta.cols;
			} else {
				terminal.rows = DEFAULT_ROWS;
				terminal.cols = DEFAULT_COLS;
			}
		}
		if (terminal.screen === null) {
			terminal.screen = new TerminalScreen(terminal.rows, terminal.cols);
			this.#options.io.wireEmulatorAnswers(terminal);
		}
		terminal.state = "running";
		terminal.host.phase = "joined";
		terminal.idleSince = null;
		terminal.lastActivityAt = Date.now();
		this.#options.audit?.record({
			actor: { type: "system", id: "guest" },
			action: "pty.guest_joined",
			target: { type: "pty", id: terminal.id },
			detail: {
				guestId,
				clientAddress: terminal.host.clientAddress,
				hostname: terminal.host.hostname,
				hostname_untrusted: true,
				crhuVersion: terminal.host.crhuVersion,
			},
		});
		this.#options.io.broadcastState(terminal);
	}

	onDeclined(guestId: GuestId, terminalId: string, reason: string): void {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (!terminal) return;
		this.#options.closeTerminal(terminal, "guest_declined", { send: false, audit: true, declineReason: reason });
	}

	async onResize(guestId: GuestId, terminalId: string, rows: number, cols: number): Promise<void> {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (terminal?.state !== "running") return;
		await this.#options.io.resize(terminal, rows, cols);
	}

	onActivity(guestId: GuestId, terminalId: string): void {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (terminal?.state !== "running") return;
		terminal.lastActivityAt = Date.now();
		terminal.idleSince = null;
	}

	onExited(guestId: GuestId, terminalId: string, exitCode: number, reason: string): boolean {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (!terminal) return true;
		if (terminal.state === "awaiting_guest" || terminal.state === "pending") {
			return false;
		}
		this.#options.markExited(terminal, exitCode, reason === "helper_lost" ? "helper_lost" : "exited");
		return true;
	}

	onTimeout(guestId: GuestId, terminalId: string, reason: "guest_expired" | "guest_aborted" | "guest_lost"): void {
		const terminal = this.#getGuestTerminal(guestId, terminalId);
		if (!terminal) return;
		this.#options.closeTerminal(terminal, reason, { send: true, audit: true });
	}

	connectionOffset(guestId: GuestId, ptyId: string): number | undefined {
		const terminal = this.#getGuestTerminal(guestId, ptyId);
		if (!terminal || (terminal.state !== "running" && terminal.state !== "exited")) {
			return undefined;
		}
		return terminal.outputReceived;
	}

	#getGuestTerminal(
		guestId: GuestId,
		terminalId: string,
	): (Terminal & { host: Extract<TerminalHost, { kind: "guest" }> }) | undefined {
		const terminal = this.#options.terminalById(terminalId);
		if (terminal?.host.kind !== "guest" || terminal.host.guestId !== guestId || terminal.closing) {
			return undefined;
		}
		return terminal as Terminal & { host: Extract<TerminalHost, { kind: "guest" }> };
	}

	#requireGuestEnabled(): void {
		this.#options.requireEnabled();
		if (!this.#options.guestEnabled()) {
			throw new TerminalError("guest_disabled", "guest terminals are turned off");
		}
		if (!this.#options.guestHub() || !this.#options.serverPublicKey()) {
			throw new TerminalError("guest_disabled", "guest terminal service is not configured");
		}
	}

	#validateSize(rows: number, cols: number): void {
		if (rows < 1 || cols < 1 || rows > 1000 || cols > 1000) {
			throw new TerminalError("invalid_size", "rows and cols must be between 1 and 1000");
		}
	}

	#resolveGuestBaseUrl(fallbackOrigin?: string): string {
		const publicUrl = this.#options.settings.current().publicUrl;
		if (publicUrl) return publicUrl;
		if (fallbackOrigin) return fallbackOrigin;
		throw new TerminalError(
			"public_url_required",
			"public_url must be configured in System settings before creating a guest terminal from an agent session",
		);
	}

	#checkGuestLimits(userId: string, sessionId: string | null): void {
		const settings = this.#options.settings.current().pty;
		let totalGuests = 0;
		let userGuests = 0;
		for (const terminal of this.#options.terminals()) {
			if (terminal.host.kind !== "guest") continue;
			totalGuests++;
			if (terminal.userId === userId) userGuests++;
		}
		if (totalGuests >= settings.maxGuests) {
			throw new TerminalError("limit_guests", `at most ${settings.maxGuests} guest terminals can be held`);
		}
		if (userGuests >= settings.maxGuestsPerUser) {
			throw new TerminalError(
				"limit_guests_user",
				`at most ${settings.maxGuestsPerUser} guest terminals can be held per user`,
			);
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

	#createGuestTerminal(input: {
		user: SessionUser;
		rows: number | null;
		cols: number | null;
		creatingSessionId: string | null;
		idleTimeoutMs: number | null;
		callKey: string | null;
		baseUrl: string;
	}): { terminal: Terminal; inviteUrl: string; inviteExpiresAt: string } {
		const guestId = asGuestId(newId());
		const terminal = this.#options.registerTerminal(
			this.#options.buildTerminal({
				host: {
					kind: "guest",
					guestId,
					phase: "invited",
					inviteExpiresAt: Date.now(),
					claimDeadline: null,
					connected: false,
					hostname: null,
					clientAddress: null,
					crhuVersion: null,
					claimConflict: false,
					localAttached: false,
				},
				userId: input.user.userId,
				username: input.user.username,
				privileged: false,
				argv: [],
				rows: input.rows,
				cols: input.cols,
				creatingSessionId: input.creatingSessionId,
				idleTimeoutMs: input.idleTimeoutMs,
				callKey: input.callKey,
				state: "awaiting_guest",
			}),
		);
		return this.#issueInviteForTerminal(terminal, input.baseUrl, false);
	}

	#issueInviteForTerminal(
		terminal: Terminal,
		baseUrl: string,
		reissue: boolean,
	): { terminal: Terminal; inviteUrl: string; inviteExpiresAt: string } {
		const hub = this.#options.guestHub();
		const serverPublicKey = this.#options.serverPublicKey();
		if (!hub || !serverPublicKey || terminal.host.kind !== "guest") {
			throw new TerminalError("guest_disabled", "guest terminal service is not configured");
		}
		const ttlMs = GUEST_INVITE_TIMEOUT_MS;
		const { secret, expiresAt } = reissue
			? hub.reissueInvite(terminal.id, terminal.host.guestId, ttlMs)
			: hub.registerInvite(terminal.id, terminal.host.guestId, ttlMs);
		terminal.state = "awaiting_guest";
		terminal.host.phase = "invited";
		terminal.host.inviteExpiresAt = expiresAt;
		const inviteUrl = buildGuestInviteUrl(baseUrl, serverPublicKey, secret);
		const inviteExpiresAt = new Date(expiresAt).toISOString();
		if (!reissue) {
			this.#options.auditOpen(terminal, null);
		}
		this.#options.audit?.record({
			actor: this.#options.actorOf(terminal),
			action: "pty.guest_invited",
			target: { type: "pty", id: terminal.id },
			detail: {
				guestId: terminal.host.guestId,
				reissue,
				expiresAt: inviteExpiresAt,
			},
		});
		return { terminal, inviteUrl, inviteExpiresAt };
	}
}
