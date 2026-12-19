/**
 * Guest PTY session hub (doc/proposals/guest-pty.md): manages one-time invite hashes,
 * ephemeral X25519 public-key bindings, per-phase lifecycle timers, and guest control Peers.
 *
 * Strictly isolated from managed nodes: never touches the `nodes` table, ClusterCore.links,
 * or node access checks.
 */
import { createHash, randomBytes } from "node:crypto";
import type { TransportCiphers } from "@crh/noise";
import {
	type GuestHandshakeInit,
	type GuestHandshakeResponse,
	isUuid,
	offeredNames,
	optionalNames,
	type Peer,
	PROTOCOL_MAJOR,
	PROTOCOL_MINOR,
	type ProtocolProfile,
	requiredNames,
} from "@crh/protocol";
import type { WebSocket } from "ws";
import { NodeConnection } from "../cluster/connection.ts";
import { newId } from "../util/id.ts";
import type { GuestId, Terminal, TerminalCloseReason } from "./types.ts";

/** Constant unclaimed invite lifetime (10 minutes). */
export const GUEST_INVITE_TIMEOUT_MS = 10 * 60 * 1000;
/** Constant disconnect grace period for a running guest control connection (5 minutes). */
export const GUEST_DISCONNECT_GRACE_MS = 5 * 60 * 1000;
/** Constant confirmation timeout once a guest invite is claimed (5 minutes). */
export const GUEST_CLAIM_TIMEOUT_MS = 5 * 60 * 1000;
/** Default control connection inactivity timeout (matches managed node links: 90s vs 25s ping). */
export const GUEST_CONTROL_IDLE_MS = 90_000;

export interface GuestTerminalSink {
	get(terminalId: string): Terminal | undefined;
	onGuestClaimed(
		guestId: GuestId,
		terminalId: string,
		meta: { claimDeadline: number; hostname: string | null; clientAddress: string | null; crhuVersion: string | null },
	): void;
	onGuestClaimConflict(guestId: GuestId, terminalId: string, clientAddress: string | null): void;
	onGuestConnected(guestId: GuestId, terminalId: string, connected: boolean): void;
	onGuestAccepted(
		guestId: GuestId,
		terminalId: string,
		meta: { rows: number; cols: number; localAttached: boolean },
	): void;
	onGuestDeclined(guestId: GuestId, terminalId: string, reason: string): void;
	onGuestResize(guestId: GuestId, terminalId: string, rows: number, cols: number): Promise<void>;
	onGuestActivity(guestId: GuestId, terminalId: string): void;
	onGuestExited(guestId: GuestId, terminalId: string, exitCode: number, reason: string): boolean;
	onGuestTimeout(guestId: GuestId, terminalId: string, reason: "guest_expired" | "guest_aborted" | "guest_lost"): void;
	guestConnectionOffset(guestId: GuestId, ptyId: string): number | undefined;
	onGuestDataConnection(
		guestId: GuestId,
		ws: WebSocket,
		ciphers: TransportCiphers,
		init: { ptyId: string; inputReceived: number },
	): void;
}

interface InviteRecord {
	readonly hashHex: string;
	readonly terminalId: string;
	readonly guestId: GuestId;
	consumed: boolean;
	boundPublicKeyHex: string | null;
}

interface GuestSession {
	readonly guestId: GuestId;
	readonly terminalId: string;
	publicKeyHex: string | null;
	control: { peer: Peer; conn: NodeConnection; connectionId: string } | null;
	inviteTimer: NodeJS.Timeout | null;
	claimTimer: NodeJS.Timeout | null;
	disconnectTimer: NodeJS.Timeout | null;
}

export interface GuestHubOptions {
	sink: GuestTerminalSink;
	disconnectGraceMs?: number;
	claimTimeoutMs?: number;
	idleTimeoutMs?: number;
}

export type GuestHandshakeResult =
	| { ok: true; response: GuestHandshakeResponse; attach: (ws: WebSocket, ciphers: TransportCiphers) => void }
	| { ok: false; reason: string };

/** Builds the one-time `crh+guest[+insecure]://` invite URL from a base HTTP(S) URL. */
export function buildGuestInviteUrl(baseUrl: string, serverPublicKey: Uint8Array, secret: Uint8Array): string {
	const parsed = new URL(baseUrl);
	const scheme = parsed.protocol === "https:" ? "crh+guest" : parsed.protocol === "http:" ? "crh+guest+insecure" : null;
	if (scheme === null) {
		throw new Error(`unsupported public_url scheme: ${parsed.protocol}`);
	}
	const prefix = parsed.pathname.replace(/\/+$/, "");
	const keyB64 = Buffer.from(serverPublicKey).toString("base64url");
	const secretB64 = Buffer.from(secret).toString("base64url");
	return `${scheme}://${parsed.host}${prefix}?key=${keyB64}#${secretB64}`;
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function negotiateGuestCommands(offered: Iterable<string>): { missing: string | undefined; negotiated: string[] } {
	const profile: ProtocolProfile = "guest";
	const have = new Set(offered);
	const req = requiredNames(profile);
	const missing = req.find((name) => !have.has(name));
	const negotiated = [...req, ...optionalNames(profile)].filter((name) => have.has(name));
	return { missing, negotiated };
}

export class GuestHub {
	readonly #sink: GuestTerminalSink;
	readonly #disconnectGraceMs: number;
	readonly #claimTimeoutMs: number;
	readonly #idleTimeoutMs: number;
	readonly #invites = new Map<string, InviteRecord>();
	readonly #sessions = new Map<GuestId, GuestSession>();
	readonly #byPublicKey = new Map<string, GuestId>();

	constructor(options: GuestHubOptions) {
		this.#sink = options.sink;
		this.#disconnectGraceMs = options.disconnectGraceMs ?? GUEST_DISCONNECT_GRACE_MS;
		this.#claimTimeoutMs = options.claimTimeoutMs ?? GUEST_CLAIM_TIMEOUT_MS;
		this.#idleTimeoutMs = options.idleTimeoutMs ?? GUEST_CONTROL_IDLE_MS;
	}

	/** Registers a brand-new guest terminal invite and starts its invite expiry timer. */
	registerInvite(terminalId: string, guestId: GuestId, ttlMs: number): { secret: Uint8Array; expiresAt: number } {
		const secret = randomBytes(32);
		const hashHex = sha256Hex(secret);
		const expiresAt = Date.now() + ttlMs;
		const session: GuestSession = {
			guestId,
			terminalId,
			publicKeyHex: null,
			control: null,
			inviteTimer: null,
			claimTimer: null,
			disconnectTimer: null,
		};
		this.#sessions.set(guestId, session);
		this.#invites.set(hashHex, {
			hashHex,
			terminalId,
			guestId,
			consumed: false,
			boundPublicKeyHex: null,
		});
		this.#startInviteTimer(session, ttlMs);
		return { secret, expiresAt };
	}

	/** Reissues an unclaimed invite: invalidates the old secret and resets the invite expiry timer. */
	reissueInvite(terminalId: string, guestId: GuestId, ttlMs: number): { secret: Uint8Array; expiresAt: number } {
		const session = this.#sessions.get(guestId);
		if (!session || session.terminalId !== terminalId) {
			throw new Error("unknown guest session");
		}
		for (const [hash, record] of this.#invites.entries()) {
			if (record.terminalId === terminalId && !record.consumed) {
				this.#invites.delete(hash);
			}
		}
		const secret = randomBytes(32);
		const hashHex = sha256Hex(secret);
		const expiresAt = Date.now() + ttlMs;
		this.#invites.set(hashHex, {
			hashHex,
			terminalId,
			guestId,
			consumed: false,
			boundPublicKeyHex: null,
		});
		this.#startInviteTimer(session, ttlMs);
		return { secret, expiresAt };
	}

	/** Handles a Noise IK control handshake on `/guest` (first claim or reconnect). */
	handleControlHandshake(params: {
		init: GuestHandshakeInit;
		remoteStaticKey: Uint8Array;
		clientAddress: string | null;
	}): GuestHandshakeResult {
		const { init, remoteStaticKey, clientAddress } = params;
		// Check target support before consuming any secret.
		if (!init.targets.includes("pty")) {
			return { ok: false, reason: "unsupported_target" };
		}
		const { missing, negotiated } = negotiateGuestCommands(init.commands);
		if (missing !== undefined) {
			return { ok: false, reason: `missing required command: ${missing}` };
		}
		const pubKeyHex = Buffer.from(remoteStaticKey).toString("hex");

		let session: GuestSession | undefined;
		let terminal: Terminal | undefined;

		if (init.secret !== null) {
			const hashHex = sha256Hex(init.secret);
			const record = this.#invites.get(hashHex);
			if (!record) {
				return { ok: false, reason: "invalid_invite" };
			}
			session = this.#sessions.get(record.guestId);
			terminal = session ? this.#sink.get(session.terminalId) : undefined;
			if (!session || !terminal || terminal.closing) {
				return { ok: false, reason: "invalid_invite" };
			}
			if (record.consumed) {
				// Idempotent retry by the same ephemeral key (e.g. if the first HandshakeResponse was lost).
				if (record.boundPublicKeyHex === pubKeyHex) {
					if (terminal.state !== "awaiting_guest" && terminal.state !== "running") {
						return { ok: false, reason: "unknown_guest" };
					}
					this.#clearDisconnectTimer(session);
				} else {
					this.#sink.onGuestClaimConflict(record.guestId, record.terminalId, clientAddress);
					return { ok: false, reason: "invalid_invite" };
				}
			} else {
				// Atomic first claim: consume secret and bind ephemeral public key.
				record.consumed = true;
				record.boundPublicKeyHex = pubKeyHex;
				session.publicKeyHex = pubKeyHex;
				this.#byPublicKey.set(pubKeyHex, session.guestId);
				this.#clearInviteTimer(session);
				const claimDeadline = Date.now() + this.#claimTimeoutMs;
				this.#startClaimTimer(session, this.#claimTimeoutMs);
				this.#sink.onGuestClaimed(session.guestId, session.terminalId, {
					claimDeadline,
					hostname: init.hostname || null,
					clientAddress,
					crhuVersion: init.crhuVersion || null,
				});
			}
		} else {
			// Reconnect by ephemeral public key.
			const guestId = this.#byPublicKey.get(pubKeyHex);
			if (!guestId) {
				return { ok: false, reason: "unknown_guest" };
			}
			session = this.#sessions.get(guestId);
			terminal = session ? this.#sink.get(session.terminalId) : undefined;
			if (!session || !terminal || terminal.closing) {
				return { ok: false, reason: "unknown_guest" };
			}
			if (terminal.state !== "awaiting_guest" && terminal.state !== "running") {
				return { ok: false, reason: "unknown_guest" };
			}
			this.#clearDisconnectTimer(session);
		}

		const connectionId = newId();
		const disconnectGraceMs = this.#disconnectGraceMs;
		const response: GuestHandshakeResponse = {
			protocolMajor: PROTOCOL_MAJOR,
			protocolMinor: PROTOCOL_MINOR,
			commands: offeredNames("guest"),
			connectionId,
			serverTimeMs: Date.now(),
			guestId: session.guestId,
			disconnectGraceMs,
			target: {
				kind: "pty",
				ptyId: terminal.id,
				rows: terminal.rows,
				cols: terminal.cols,
				scrollbackBytes: terminal.scrollbackBytes,
			},
		};
		const boundSession = session;
		return {
			ok: true,
			response,
			attach: (ws, ciphers) => this.#attachControl(boundSession, connectionId, negotiated, ws, ciphers),
		};
	}

	/** Validates a `/guest/pty` data handshake by ephemeral public key and returns output offset. */
	validateDataHandshake(
		remoteStaticKey: Uint8Array,
		ptyId: string,
	): { guestId: GuestId; outputReceived: number } | undefined {
		if (!isUuid(ptyId)) return undefined;
		const pubKeyHex = Buffer.from(remoteStaticKey).toString("hex");
		const guestId = this.#byPublicKey.get(pubKeyHex);
		if (!guestId) return undefined;
		const session = this.#sessions.get(guestId);
		if (!session || session.control === null || session.terminalId !== ptyId) return undefined;
		const outputReceived = this.#sink.guestConnectionOffset(guestId, ptyId);
		if (outputReceived === undefined) return undefined;
		return { guestId, outputReceived };
	}

	/** Hands an accepted `/guest/pty` WebSocket to the terminal service. */
	attachDataConnection(
		guestId: GuestId,
		ws: WebSocket,
		ciphers: TransportCiphers,
		init: { ptyId: string; inputReceived: number },
	): void {
		this.#sink.onGuestDataConnection(guestId, ws, ciphers, init);
	}

	// ---- GuestHostAdapter ----

	async resize(guestId: GuestId, ptyId: string, rows: number, cols: number): Promise<void> {
		const session = this.#sessions.get(guestId);
		if (!session?.control) return;
		await session.control.peer.request("pty.resize", { ptyId, rows, cols }, { timeoutMs: 10_000 });
	}

	close(guestId: GuestId, ptyId: string, reason: TerminalCloseReason): void {
		const session = this.#sessions.get(guestId);
		if (!session?.control) return;
		void session.control.peer.request("pty.close", { ptyId, reason }, { timeoutMs: 5_000 }).catch(() => {});
	}

	cleanup(terminalId: string, guestId: GuestId): void {
		for (const [hash, record] of this.#invites.entries()) {
			if (record.terminalId === terminalId) {
				this.#invites.delete(hash);
			}
		}
		const session = this.#sessions.get(guestId);
		if (!session) return;
		this.#clearInviteTimer(session);
		this.#clearClaimTimer(session);
		this.#clearDisconnectTimer(session);
		if (session.publicKeyHex !== null) {
			if (this.#byPublicKey.get(session.publicKeyHex) === guestId) {
				this.#byPublicKey.delete(session.publicKeyHex);
			}
		}
		const ctrl = session.control;
		session.control = null;
		this.#sessions.delete(guestId);
		if (ctrl) {
			// Delay closing the control connection slightly so an in-flight pty.close frame can flush.
			setTimeout(() => {
				try {
					ctrl.conn.close("terminal closed");
				} catch {}
			}, 100).unref();
		}
	}

	/** Stops all timers and closes all guest control connections (at server shutdown). */
	shutdown(): void {
		for (const session of [...this.#sessions.values()]) {
			this.#clearInviteTimer(session);
			this.#clearClaimTimer(session);
			this.#clearDisconnectTimer(session);
			try {
				session.control?.conn.close("server shutdown");
			} catch {}
			session.control = null;
		}
		this.#sessions.clear();
		this.#invites.clear();
		this.#byPublicKey.clear();
	}

	// ---- internals ----

	#attachControl(
		session: GuestSession,
		connectionId: string,
		negotiated: string[],
		ws: WebSocket,
		ciphers: TransportCiphers,
	): void {
		// Replace any stale control connection for this session.
		const previous = session.control;
		const conn = new NodeConnection(connectionId, session.guestId, ws, ciphers, negotiated);
		const peer = conn.peer;
		const entry = { peer, conn, connectionId };
		session.control = entry;
		if (previous) {
			try {
				previous.conn.close("replaced");
			} catch {}
		}

		peer.onRequest("ping", (body) => ({ seq: body.seq }));
		peer.onRequest("guest.accept", (body) => {
			if (!isUuid(body.targetId) || body.targetId !== session.terminalId) {
				throw new Error("unknown target_id");
			}
			if (body.rows < 1 || body.cols < 1 || body.rows > 1000 || body.cols > 1000) {
				throw new Error("invalid terminal size");
			}
			this.#clearClaimTimer(session);
			this.#sink.onGuestAccepted(session.guestId, session.terminalId, {
				rows: body.rows,
				cols: body.cols,
				localAttached: body.localAttached,
			});
			return {};
		});
		peer.onRequest("guest.resize", async (body) => {
			if (!isUuid(body.ptyId) || body.ptyId !== session.terminalId) {
				throw new Error("unknown pty_id");
			}
			if (body.rows < 1 || body.cols < 1 || body.rows > 1000 || body.cols > 1000) {
				throw new Error("invalid terminal size");
			}
			await this.#sink.onGuestResize(session.guestId, session.terminalId, body.rows, body.cols);
			return {};
		});
		peer.onEvent("guest.decline", (body) => {
			this.#clearClaimTimer(session);
			this.#sink.onGuestDeclined(session.guestId, session.terminalId, body.reason);
		});
		peer.onEvent("guest.activity", (body) => {
			if (!isUuid(body.ptyId) || body.ptyId !== session.terminalId) return;
			this.#sink.onGuestActivity(session.guestId, session.terminalId);
		});
		peer.onEvent("pty.exited", (body) => {
			if (!isUuid(body.ptyId) || body.ptyId !== session.terminalId) {
				conn.close("invalid pty_id");
				return;
			}
			const ok = this.#sink.onGuestExited(session.guestId, session.terminalId, body.exitCode, body.reason);
			if (!ok) {
				conn.close("pty.exited before guest.accept");
			}
		});

		const idle = setTimeout(() => conn.close("idle timeout"), this.#idleTimeoutMs);
		idle.unref();
		conn.onActivity(() => idle.refresh());

		conn.onClose(() => {
			clearTimeout(idle);
			if (session.control !== entry) return;
			session.control = null;
			this.#sink.onGuestConnected(session.guestId, session.terminalId, false);
			const terminal = this.#sink.get(session.terminalId);
			if (terminal && !terminal.closing && terminal.state === "running") {
				this.#startDisconnectTimer(session, this.#disconnectGraceMs);
			}
		});

		this.#sink.onGuestConnected(session.guestId, session.terminalId, true);
	}

	#startInviteTimer(session: GuestSession, ttlMs: number): void {
		this.#clearInviteTimer(session);
		const timer = setTimeout(() => {
			session.inviteTimer = null;
			this.#sink.onGuestTimeout(session.guestId, session.terminalId, "guest_expired");
		}, ttlMs);
		timer.unref();
		session.inviteTimer = timer;
	}

	#clearInviteTimer(session: GuestSession): void {
		if (session.inviteTimer !== null) {
			clearTimeout(session.inviteTimer);
			session.inviteTimer = null;
		}
	}

	#startClaimTimer(session: GuestSession, timeoutMs: number): void {
		this.#clearClaimTimer(session);
		const timer = setTimeout(() => {
			session.claimTimer = null;
			this.#sink.onGuestTimeout(session.guestId, session.terminalId, "guest_aborted");
		}, timeoutMs);
		timer.unref();
		session.claimTimer = timer;
	}

	#clearClaimTimer(session: GuestSession): void {
		if (session.claimTimer !== null) {
			clearTimeout(session.claimTimer);
			session.claimTimer = null;
		}
	}

	#startDisconnectTimer(session: GuestSession, graceMs: number): void {
		this.#clearDisconnectTimer(session);
		const timer = setTimeout(() => {
			session.disconnectTimer = null;
			this.#sink.onGuestTimeout(session.guestId, session.terminalId, "guest_lost");
		}, graceMs);
		timer.unref();
		session.disconnectTimer = timer;
	}

	#clearDisconnectTimer(session: GuestSession): void {
		if (session.disconnectTimer !== null) {
			clearTimeout(session.disconnectTimer);
			session.disconnectTimer = null;
		}
	}
}
