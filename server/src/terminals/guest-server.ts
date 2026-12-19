/**
 * Guest PTY WebSocket server (`/guest` and `/guest/pty`, doc/proposals/guest-pty.md).
 * Completely separate from AgentServer: uses independent paths, Noise prologues,
 * rate limiting, and GuestHub.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
	decode as decodeCbor,
	encode as encodeCbor,
	guestHandshakeInitCodec,
	guestHandshakeResponseCodec,
	isUuid,
	majorFromSubprotocols,
	PROTOCOL_MAJOR,
	ptyConnectionInitCodec,
	ptyConnectionResponseCodec,
	SUBPROTOCOL_PREFIX,
} from "@crh/protocol";
import { WebSocket, WebSocketServer } from "ws";
import type { ServerIdentity } from "../cluster/identity.ts";
import { refusalResponse, SERVED_MAJORS, type ServedMajor, servedMajor } from "../cluster/majors.ts";
import { acceptNoiseHandshake, MAX_NOISE_MESSAGE, rejectHandshake } from "../cluster/noise-handshake.ts";
import { getServerLogger } from "../logging/logging.ts";
import { resolveClientAddress } from "../util/client-address.ts";
import type { GuestHub } from "./guest-hub.ts";

const log = getServerLogger("guest-server");

const MAX_CONCURRENT_HANDSHAKES_PER_IP = 8;
const FAIL_BUCKET_CAPACITY = 20;
const FAIL_BUCKET_REFILL_PER_SEC = 0.5;

interface TokenBucket {
	tokens: number;
	lastRefillMs: number;
}

export interface GuestServerOptions {
	identity: ServerIdentity;
	hub: GuestHub;
	isEnabled: () => boolean;
	majors?: readonly ServedMajor[];
	realIpHeader?: () => string | null | undefined;
}

export class GuestServer {
	readonly #identity: ServerIdentity;
	readonly #hub: GuestHub;
	readonly #isEnabled: () => boolean;
	readonly #majors: readonly ServedMajor[];
	readonly #realIpHeader: (() => string | null | undefined) | undefined;
	readonly #wss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_NOISE_MESSAGE,
		handleProtocols: (protocols) => [...protocols].find((entry) => entry.startsWith(SUBPROTOCOL_PREFIX)) ?? false,
	});
	#accepting = true;
	readonly #handshakes = new Set<Promise<void>>();
	readonly #concurrentByIp = new Map<string, number>();
	readonly #failBuckets = new Map<string, TokenBucket>();

	constructor(options: GuestServerOptions) {
		this.#identity = options.identity;
		this.#hub = options.hub;
		this.#isEnabled = options.isEnabled;
		this.#majors = options.majors ?? SERVED_MAJORS;
		this.#realIpHeader = options.realIpHeader;
	}

	/** Handles an HTTP upgrade to `/guest` or `/guest/pty`. Returns false for any other path. */
	handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		if (path !== "/guest" && path !== "/guest/pty") return false;
		if (!this.#accepting) {
			socket.destroy();
			return true;
		}
		const clientMajor = majorFromSubprotocols(req.headers["sec-websocket-protocol"]);
		const served = servedMajor(clientMajor, this.#majors);
		if (!served || !served.guestPrologue || !served.guestPtyPrologue) {
			const guestMajors = this.#majors.filter((m) => m.guestPrologue !== undefined);
			socket.end(refusalResponse(clientMajor, guestMajors.length > 0 ? guestMajors : this.#majors));
			return true;
		}
		const headerName = this.#realIpHeader?.() ?? undefined;
		const rawHeader = headerName ? req.headers[headerName.toLowerCase()] : undefined;
		const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
		const clientAddress = resolveClientAddress(req.socket.remoteAddress, headerName, headerValue);
		this.#wss.handleUpgrade(req, socket, head, (ws) => {
			// Guard socket protocol errors during handshake so an unhandled `error` event never crashes the process.
			ws.on("error", () => {});
			const task: Promise<void> = (
				path === "/guest"
					? this.#acceptControl(ws, served, clientAddress ?? null)
					: this.#acceptPty(ws, served, clientAddress ?? null)
			)
				.catch((err: unknown) => {
					log.error("guest connection handshake failed: {error}", { error: err });
					ws.terminate();
				})
				.finally(() => {
					this.#handshakes.delete(task);
				});
			this.#handshakes.add(task);
		});
		return true;
	}

	async close(): Promise<void> {
		this.#accepting = false;
		for (const ws of this.#wss.clients) ws.terminate();
		while (this.#handshakes.size > 0) await Promise.allSettled([...this.#handshakes]);
		for (const ws of this.#wss.clients) ws.terminate();
		await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
	}

	#acquireIpSlot(ip: string): boolean {
		const bucket = this.#failBuckets.get(ip);
		if (bucket) {
			this.#refill(bucket);
			if (bucket.tokens < 1) return false;
		}
		const current = this.#concurrentByIp.get(ip) ?? 0;
		if (current >= MAX_CONCURRENT_HANDSHAKES_PER_IP) return false;
		this.#concurrentByIp.set(ip, current + 1);
		return true;
	}

	#releaseIpSlot(ip: string): void {
		const current = this.#concurrentByIp.get(ip) ?? 0;
		if (current <= 1) this.#concurrentByIp.delete(ip);
		else this.#concurrentByIp.set(ip, current - 1);
	}

	#recordFailure(ip: string): void {
		const now = Date.now();
		let bucket = this.#failBuckets.get(ip);
		if (!bucket) {
			bucket = { tokens: FAIL_BUCKET_CAPACITY, lastRefillMs: now };
			this.#failBuckets.set(ip, bucket);
		} else {
			this.#refill(bucket);
		}
		bucket.tokens = Math.max(0, bucket.tokens - 1);
	}

	#refill(bucket: TokenBucket): void {
		const now = Date.now();
		const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
		bucket.tokens = Math.min(FAIL_BUCKET_CAPACITY, bucket.tokens + elapsedSec * FAIL_BUCKET_REFILL_PER_SEC);
		bucket.lastRefillMs = now;
	}

	async #acceptControl(ws: WebSocket, served: ServedMajor, clientAddress: string | null): Promise<void> {
		const ipKey = clientAddress ?? "unknown";
		if (!this.#acquireIpSlot(ipKey)) {
			return rejectHandshake(ws, "rate_limited");
		}
		try {
			if (!this.#isEnabled()) {
				return rejectHandshake(ws, "guest_disabled");
			}
			const noise = await acceptNoiseHandshake(ws, {
				prologuePrefix: served.guestPrologue as string,
				staticKey: this.#identity.keyPair,
				expectedMajor: served.major,
			});
			if (!noise.ok) {
				if (noise.kind === "rejected") {
					this.#recordFailure(ipKey);
					rejectHandshake(ws, noise.reason);
				}
				return;
			}
			let init: ReturnType<typeof guestHandshakeInitCodec.decode>;
			try {
				init = guestHandshakeInitCodec.decode(decodeCbor(noise.payload));
			} catch {
				this.#recordFailure(ipKey);
				return rejectHandshake(ws, "handshake failed");
			}
			if (!this.#isEnabled()) {
				return rejectHandshake(ws, "guest_disabled");
			}
			const result = this.#hub.handleControlHandshake({
				init,
				remoteStaticKey: noise.remoteStaticKey,
				clientAddress,
			});
			if (!result.ok) {
				if (result.reason === "invalid_invite" || result.reason === "unknown_guest") {
					this.#recordFailure(ipKey);
				}
				return rejectHandshake(ws, result.reason);
			}
			if (ws.readyState !== WebSocket.OPEN) return;
			const respBytes = encodeCbor(guestHandshakeResponseCodec.encode(result.response));
			ws.send(noise.hs.writeMessage(respBytes));
			result.attach(ws, noise.hs.split());
		} finally {
			this.#releaseIpSlot(ipKey);
		}
	}

	async #acceptPty(ws: WebSocket, served: ServedMajor, clientAddress: string | null): Promise<void> {
		const ipKey = clientAddress ?? "unknown";
		if (!this.#acquireIpSlot(ipKey)) {
			return rejectHandshake(ws, "rate_limited");
		}
		try {
			if (!this.#isEnabled()) {
				return rejectHandshake(ws, "guest_disabled");
			}
			const noise = await acceptNoiseHandshake(ws, {
				prologuePrefix: served.guestPtyPrologue as string,
				staticKey: this.#identity.keyPair,
				expectedMajor: served.major,
			});
			if (!noise.ok) {
				if (noise.kind === "rejected") {
					this.#recordFailure(ipKey);
					rejectHandshake(ws, noise.reason);
				}
				return;
			}
			let init: { protocolMajor: number; ptyId: string; inputReceived: number };
			try {
				init = ptyConnectionInitCodec.decode(decodeCbor(noise.payload));
			} catch {
				this.#recordFailure(ipKey);
				return rejectHandshake(ws, "handshake failed");
			}
			if (!isUuid(init.ptyId)) {
				this.#recordFailure(ipKey);
				return rejectHandshake(ws, "invalid pty_id");
			}
			const verified = this.#hub.validateDataHandshake(noise.remoteStaticKey, init.ptyId);
			if (!verified) {
				this.#recordFailure(ipKey);
				return rejectHandshake(ws, "unknown terminal");
			}
			if (ws.readyState !== WebSocket.OPEN) return;
			ws.send(
				noise.hs.writeMessage(
					encodeCbor(
						ptyConnectionResponseCodec.encode({
							protocolMajor: PROTOCOL_MAJOR,
							outputReceived: verified.outputReceived,
						}),
					),
				),
			);
			this.#hub.attachDataConnection(verified.guestId, ws, noise.hs.split(), init);
		} finally {
			this.#releaseIpSlot(ipKey);
		}
	}
}
