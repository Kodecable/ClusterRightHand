import { randomBytes } from "node:crypto";
import { HandshakeState, type KeyPair } from "@crh/noise";
import { peekProtocolMajor } from "@crh/protocol";
import type { WebSocket } from "ws";
import { closeReason, toBytes } from "./connection.ts";

export const NOISE_CHALLENGE_LEN = 32;
export const NOISE_HANDSHAKE_TIMEOUT_MS = 20_000;
export const MAX_NOISE_MESSAGE = 65535;

export interface AcceptNoiseHandshakeOptions {
	prologuePrefix: string;
	staticKey: KeyPair;
	expectedMajor: number;
	timeoutMs?: number;
}

export type NoiseHandshakeResult =
	| {
			ok: true;
			hs: HandshakeState;
			payload: Uint8Array;
			remoteStaticKey: Uint8Array;
	  }
	| {
			ok: false;
			kind: "aborted" | "rejected";
			reason: string;
	  };

/** Closes a WebSocket with policy violation (1008) and a truncated reason string. */
export function rejectHandshake(ws: WebSocket, reason: string): void {
	try {
		ws.close(1008, closeReason(reason));
	} catch {
		ws.terminate();
	}
}

/**
 * Runs the shared responder half of a ClusterRightHand Noise IK handshake:
 * sends a 32-byte random challenge, waits for the first binary frame, decrypts
 * message 1, and checks that its CBOR-encoded `protocol_major` matches `expectedMajor`.
 */
export async function acceptNoiseHandshake(
	ws: WebSocket,
	options: AcceptNoiseHandshakeOptions,
): Promise<NoiseHandshakeResult> {
	const challenge = randomBytes(NOISE_CHALLENGE_LEN);
	const timeoutMs = options.timeoutMs ?? NOISE_HANDSHAKE_TIMEOUT_MS;
	const first = new Promise<Uint8Array>((resolve, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error("handshake timeout")), timeoutMs);
		ws.once("message", (data, isBinary) => {
			clearTimeout(timer);
			if (isBinary) resolve(toBytes(data));
			else rejectPromise(new Error("text message"));
		});
		ws.once("close", () => {
			clearTimeout(timer);
			rejectPromise(new Error("closed"));
		});
	});
	ws.send(challenge);

	let message1: Uint8Array;
	try {
		message1 = await first;
	} catch {
		ws.terminate();
		return { ok: false, kind: "aborted", reason: "aborted" };
	}

	const hs = HandshakeState.responder({
		prologue: Buffer.concat([Buffer.from(options.prologuePrefix), challenge]),
		staticKey: options.staticKey,
	});
	let payload: Uint8Array;
	try {
		payload = hs.readMessage(message1);
	} catch {
		return { ok: false, kind: "rejected", reason: "handshake failed" };
	}

	let clientMajor: number;
	try {
		clientMajor = peekProtocolMajor(payload);
	} catch {
		return { ok: false, kind: "rejected", reason: "handshake failed" };
	}
	if (clientMajor !== options.expectedMajor) {
		return {
			ok: false,
			kind: "rejected",
			reason: `protocol_major mismatch: request named ${options.expectedMajor}, payload ${clientMajor}`,
		};
	}

	return {
		ok: true,
		hs,
		payload,
		remoteStaticKey: hs.remoteStaticKey as Uint8Array,
	};
}
