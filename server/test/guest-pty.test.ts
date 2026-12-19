/**
 * Integration tests for Guest PTY on crhs (doc/design/pty.md):
 * invite creation & reissue, Noise IK claim/reconnect/idempotent retry/conflict detection,
 * guest.accept command, guest.decline event, /guest/pty data I/O, three-phase timers,
 * and agent tools (pty_open(guest: true), guest_not_joined, pty_close).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PtyView } from "@crh/api";
import { generateKeyPair, HandshakeState, type KeyPair } from "@crh/noise";
import {
	dataFrameCodec,
	decode as decodeCbor,
	encode as encodeCbor,
	GUEST_NOISE_PROLOGUE_PREFIX,
	GUEST_PTY_NOISE_PROLOGUE_PREFIX,
	guestHandshakeInitCodec,
	guestHandshakeResponseCodec,
	offeredNames,
	Peer,
	PROTOCOL_MAJOR,
	PROTOCOL_MINOR,
	ptyConnectionInitCodec,
	ptyConnectionResponseCodec,
	subprotocolFor,
} from "@crh/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Audit } from "../src/audit/audit.ts";
import { Cluster } from "../src/cluster/cluster.ts";
import { toBytes } from "../src/cluster/connection.ts";
import type { ServerIdentity } from "../src/cluster/identity.ts";
import { createRootRuleSet } from "../src/policy/store.ts";
import { DEFAULT_SYSTEM_SETTINGS, SettingsStore } from "../src/settings/settings.ts";
import type { Db } from "../src/storage/db.ts";
import { defaultOrgId } from "../src/storage/org.ts";
import { GuestHub } from "../src/terminals/guest-hub.ts";
import { GuestServer } from "../src/terminals/guest-server.ts";
import { TerminalService } from "../src/terminals/registry.ts";
import { type PtyToolContext, ptyClose, ptyOpen, ptyRead, ptyWrite } from "../src/terminals/tools.ts";
import { createUser } from "../src/users/service.ts";
import { openTestDb } from "./helpers/db.ts";

const EMPTY = new Uint8Array(0);

function parseInviteUrl(url: string): {
	wsUrl: string;
	ptyWsUrl: string;
	serverPubKey: Uint8Array;
	secret: Uint8Array;
} {
	const hashIdx = url.indexOf("#");
	if (hashIdx < 0) throw new Error("missing fragment");
	const secret = new Uint8Array(Buffer.from(url.slice(hashIdx + 1), "base64url"));
	const beforeHash = url.slice(0, hashIdx);
	const httpUrl = beforeHash.replace(/^crh\+guest\+insecure:\/\//, "http://").replace(/^crh\+guest:\/\//, "https://");
	const parsed = new URL(httpUrl);
	const keyParam = parsed.searchParams.get("key");
	if (!keyParam) throw new Error("missing key");
	const serverPubKey = new Uint8Array(Buffer.from(keyParam, "base64url"));
	const wsScheme = parsed.protocol === "https:" ? "wss:" : "ws:";
	const prefix = parsed.pathname.replace(/\/+$/, "");
	return {
		wsUrl: `${wsScheme}//${parsed.host}${prefix}/guest`,
		ptyWsUrl: `${wsScheme}//${parsed.host}${prefix}/guest/pty`,
		serverPubKey,
		secret,
	};
}

async function waitFor(label: string, cond: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((r) => setTimeout(r, 15));
	}
}

async function dialGuestControl(params: {
	wsUrl: string;
	serverPubKey: Uint8Array;
	keyPair: KeyPair;
	secret: Uint8Array | null;
	hostname?: string;
	targets?: string[];
	commands?: string[];
}) {
	const ws = new WebSocket(params.wsUrl, [subprotocolFor(PROTOCOL_MAJOR)]);
	const closeInfo = new Promise<{ code: number; reason: string }>((resolve) => {
		ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
	});
	const nextBinary = (): Promise<Uint8Array> =>
		new Promise((resolve, reject) => {
			const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
				cleanup();
				if (isBinary) resolve(toBytes(data));
				else reject(new Error("expected binary"));
			};
			const onClose = (code: number, reason: Buffer) => {
				cleanup();
				reject(new Error(`closed: ${code} ${reason.toString()}`));
			};
			const onErr = (err: Error) => {
				cleanup();
				reject(err);
			};
			const cleanup = () => {
				ws.off("message", onMsg);
				ws.off("close", onClose);
				ws.off("error", onErr);
			};
			ws.once("message", onMsg);
			ws.once("close", onClose);
			ws.once("error", onErr);
		});

	const challenge = await nextBinary();
	const hs = HandshakeState.initiator({
		prologue: Buffer.concat([Buffer.from(GUEST_NOISE_PROLOGUE_PREFIX), challenge]),
		staticKey: params.keyPair,
		remoteStaticKey: params.serverPubKey,
	});
	const initBytes = encodeCbor(
		guestHandshakeInitCodec.encode({
			protocolMajor: PROTOCOL_MAJOR,
			protocolMinor: PROTOCOL_MINOR,
			commands: params.commands ?? offeredNames("guest"),
			targets: params.targets ?? ["pty"],
			crhuVersion: "test-0.1",
			clientTimeMs: Date.now(),
			secret: params.secret,
			hostname: params.hostname ?? "test-laptop",
		}),
	);
	ws.send(hs.writeMessage(initBytes));
	const m2 = await nextBinary();
	const respPlain = hs.readMessage(m2);
	const response = guestHandshakeResponseCodec.decode(decodeCbor(respPlain));
	const ciphers = hs.split();

	const peer = new Peer({
		negotiated: response.commands,
		send: (bytes) => {
			ws.send(ciphers.send.encrypt(EMPTY, bytes));
		},
	});
	ws.on("message", (data, isBinary) => {
		if (!isBinary) return;
		const plain = ciphers.receive.decrypt(EMPTY, toBytes(data));
		peer.receive(plain);
	});
	ws.on("close", () => peer.close("ws closed"));

	return {
		ws,
		peer,
		response,
		closeInfo,
		close: () => {
			peer.close("client close");
			ws.close();
		},
	};
}

async function dialGuestPty(params: {
	ptyWsUrl: string;
	serverPubKey: Uint8Array;
	keyPair: KeyPair;
	ptyId: string;
	inputReceived?: number;
}) {
	const ws = new WebSocket(params.ptyWsUrl, [subprotocolFor(PROTOCOL_MAJOR)]);
	const nextBinary = (): Promise<Uint8Array> =>
		new Promise((resolve, reject) => {
			const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
				cleanup();
				if (isBinary) resolve(toBytes(data));
				else reject(new Error("expected binary"));
			};
			const onClose = (code: number, reason: Buffer) => {
				cleanup();
				reject(new Error(`closed: ${code} ${reason.toString()}`));
			};
			const cleanup = () => {
				ws.off("message", onMsg);
				ws.off("close", onClose);
			};
			ws.once("message", onMsg);
			ws.once("close", onClose);
		});
	const challenge = await nextBinary();
	const hs = HandshakeState.initiator({
		prologue: Buffer.concat([Buffer.from(GUEST_PTY_NOISE_PROLOGUE_PREFIX), challenge]),
		staticKey: params.keyPair,
		remoteStaticKey: params.serverPubKey,
	});
	ws.send(
		hs.writeMessage(
			encodeCbor(
				ptyConnectionInitCodec.encode({
					protocolMajor: PROTOCOL_MAJOR,
					ptyId: params.ptyId,
					inputReceived: params.inputReceived ?? 0,
				}),
			),
		),
	);
	const m2 = await nextBinary();
	const resp = ptyConnectionResponseCodec.decode(decodeCbor(hs.readMessage(m2)));
	const ciphers = hs.split();

	const received: Uint8Array[] = [];
	ws.on("message", (data, isBinary) => {
		if (!isBinary) return;
		const plain = ciphers.receive.decrypt(EMPTY, toBytes(data));
		const frame = dataFrameCodec.decode(decodeCbor(plain));
		if (frame.kind === "data") received.push(frame.bytes);
	});

	return {
		ws,
		outputReceived: resp.outputReceived,
		received,
		sendData: (bytes: Uint8Array) => {
			const raw = encodeCbor(dataFrameCodec.encode({ kind: "data", bytes }));
			ws.send(ciphers.send.encrypt(EMPTY, raw));
		},
		sendEnd: () => {
			const raw = encodeCbor(dataFrameCodec.encode({ kind: "end" }));
			ws.send(ciphers.send.encrypt(EMPTY, raw));
		},
		close: () => ws.close(),
	};
}

describe("guest PTY", () => {
	let db: Db;
	let audit: Audit;
	let settings: SettingsStore;
	let cluster: Cluster;
	let terminals: TerminalService;
	let guestHub: GuestHub;
	let guestServer: GuestServer;
	let httpServer: Server;
	let baseUrl: string;
	let identity: ServerIdentity;
	let owner: { userId: string; username: string; kind: "member" | "admin"; sessionId: string };

	beforeEach(async () => {
		db = await openTestDb("sqlite");
		audit = new Audit(db);
		settings = SettingsStore.fromSystemSettings(DEFAULT_SYSTEM_SETTINGS);
		cluster = new Cluster(db, { settings, audit });
		terminals = new TerminalService({ db, cluster, settings, audit, exitedRetentionMs: 200 });
		terminals.start();

		const keyPair = generateKeyPair();
		identity = { keyPair, fingerprint: "test-fp" } as ServerIdentity;
		guestHub = new GuestHub({
			sink: terminals,
			claimTimeoutMs: 500,
		});
		terminals.setGuestHub(guestHub, keyPair.publicKey);
		guestServer = new GuestServer({
			identity,
			hub: guestHub,
			isEnabled: () => terminals.guestEnabled,
		});

		httpServer = createServer();
		httpServer.on("upgrade", (req, socket, head) => {
			if (!guestServer.handleUpgrade(req, socket, head)) socket.destroy();
		});
		await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
		const addr = httpServer.address() as AddressInfo;
		baseUrl = `http://127.0.0.1:${addr.port}`;

		const user = await createUser(db, { username: "alice", password: "password123", kind: "admin" });
		owner = { userId: user.id, username: user.username, kind: "admin", sessionId: "web-sess" };
	});

	afterEach(async () => {
		await terminals.shutdown();
		await guestServer.close();
		guestHub.shutdown();
		await new Promise<void>((resolve) => httpServer.close(() => resolve()));
		await cluster.close();
		await audit.flush();
		await db.destroy();
	});

	it("claims, accepts via guest.accept command, streams PTY data, and exits cleanly", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		expect(terminal.state).toBe("awaiting_guest");
		expect(terminal.host.kind).toBe("guest");
		const view: PtyView = await terminals.view(terminal);
		expect(JSON.stringify(view)).not.toContain(inviteUrl.split("#")[1]);

		const parsed = parseInviteUrl(inviteUrl);
		const guestKey = generateKeyPair();
		const ctrl = await dialGuestControl({
			wsUrl: parsed.wsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: guestKey,
			secret: parsed.secret,
			hostname: "my-laptop",
		});
		expect(ctrl.response.target.kind).toBe("pty");
		expect(ctrl.response.target.ptyId).toBe(terminal.id);
		expect(terminal.host.kind === "guest" && terminal.host.phase).toBe("claimed");

		// /guest/pty is rejected before guest.accept.
		await expect(
			dialGuestPty({
				ptyWsUrl: parsed.ptyWsUrl,
				serverPubKey: parsed.serverPubKey,
				keyPair: guestKey,
				ptyId: terminal.id,
			}),
		).rejects.toThrow(/closed: 1008/);

		// Send guest.accept command with chosen initial size and await response.
		expect(ctrl.response.target.rows).toBeNull();
		expect(ctrl.response.target.cols).toBeNull();
		await ctrl.peer.request("guest.accept", { targetId: terminal.id, rows: 40, cols: 120, localAttached: false });
		expect(terminal.rows).toBe(40);
		expect(terminal.cols).toBe(120);
		expect(terminal.state).toBe("running");

		// Now dial /guest/pty and exchange data.
		const data = await dialGuestPty({
			ptyWsUrl: parsed.ptyWsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: guestKey,
			ptyId: terminal.id,
		});
		data.sendData(new TextEncoder().encode("hello guest\r\n"));
		await waitFor("output on screen", () => terminal.outputReceived >= 13);
		const snap = await terminals.screen(terminal);
		expect(snap.text).toContain("hello guest");

		await terminals.write(terminal, new TextEncoder().encode("pwd\n"));
		await waitFor("input received by guest", () => data.received.length > 0);
		expect(new TextDecoder().decode(data.received[0])).toBe("pwd\n");

		// Process exits.
		data.sendEnd();
		ctrl.peer.emit("pty.exited", { ptyId: terminal.id, exitCode: 0, reason: "exited" });
		await waitFor("terminal exited", () => terminal.state === "exited");
		expect(terminal.exitCode).toBe(0);

		data.close();
		ctrl.close();
	});

	it("treats same-key claim retry as idempotent, and different-key reuse as claim conflict", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const parsed = parseInviteUrl(inviteUrl);
		const legitKey = generateKeyPair();
		const attackerKey = generateKeyPair();

		const ctrl1 = await dialGuestControl({
			wsUrl: parsed.wsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: legitKey,
			secret: parsed.secret,
		});
		// Same key retries with secret (e.g. if first response was lost): succeeds without conflict!
		const ctrl2 = await dialGuestControl({
			wsUrl: parsed.wsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: legitKey,
			secret: parsed.secret,
		});
		expect(terminal.host.kind === "guest" && terminal.host.claimConflict).toBe(false);

		// Different key attempts to use the consumed secret: rejected and flagged!
		await expect(
			dialGuestControl({
				wsUrl: parsed.wsUrl,
				serverPubKey: parsed.serverPubKey,
				keyPair: attackerKey,
				secret: parsed.secret,
			}),
		).rejects.toThrow(/invalid_invite/);
		expect(terminal.host.kind === "guest" && terminal.host.claimConflict).toBe(true);

		ctrl1.close();
		ctrl2.close();
	});

	it("reissues invite while unclaimed and invalidates the old secret", async () => {
		const { terminal, inviteUrl: oldUrl } = await terminals.openGuestForPerson({
			user: owner,
			fallbackOrigin: baseUrl,
		});
		const { inviteUrl: newUrl } = terminals.reissueGuestInvite(terminal, owner, baseUrl);
		expect(newUrl).not.toBe(oldUrl);

		const oldParsed = parseInviteUrl(oldUrl);
		await expect(
			dialGuestControl({
				wsUrl: oldParsed.wsUrl,
				serverPubKey: oldParsed.serverPubKey,
				keyPair: generateKeyPair(),
				secret: oldParsed.secret,
			}),
		).rejects.toThrow(/invalid_invite/);

		const newParsed = parseInviteUrl(newUrl);
		const ctrl = await dialGuestControl({
			wsUrl: newParsed.wsUrl,
			serverPubKey: newParsed.serverPubKey,
			keyPair: generateKeyPair(),
			secret: newParsed.secret,
		});
		expect(ctrl.response.target.ptyId).toBe(terminal.id);
		ctrl.close();
	});

	it("handles guest.decline without entering retention", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const parsed = parseInviteUrl(inviteUrl);
		const ctrl = await dialGuestControl({
			wsUrl: parsed.wsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: generateKeyPair(),
			secret: parsed.secret,
		});
		ctrl.peer.emit("guest.decline", { reason: "user_declined" });
		await waitFor("terminal closed", () => terminals.get(terminal.id) === undefined);
		ctrl.close();
	});

	it("does not close on disconnect during claimed, and allows reconnect with secret=null", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const parsed = parseInviteUrl(inviteUrl);
		const guestKey = generateKeyPair();
		const ctrl1 = await dialGuestControl({
			wsUrl: parsed.wsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: guestKey,
			secret: parsed.secret,
		});
		ctrl1.close();
		await waitFor("disconnected", () => terminal.host.kind === "guest" && !terminal.host.connected);
		expect(terminals.get(terminal.id)).toBeDefined();

		const ctrl2 = await dialGuestControl({
			wsUrl: parsed.wsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: guestKey,
			secret: null,
		});
		await ctrl2.peer.request("guest.accept", { targetId: terminal.id, rows: 24, cols: 80, localAttached: false });
		expect(terminal.state).toBe("running");
		ctrl2.close();
	});

	it("validates pty_open(guest: true) arguments and rejects read/write before guest joins", async () => {
		const orgId = await defaultOrgId(db);
		await createRootRuleSet(db, orgId, { type: "session", id: "sess-1" }, "ask");
		const agentSettings = SettingsStore.fromSystemSettings({ ...DEFAULT_SYSTEM_SETTINGS, publicUrl: baseUrl });
		const agentTerminals = new TerminalService({ db, cluster, settings: agentSettings, audit });
		agentTerminals.start();
		const agentHub = new GuestHub({ sink: agentTerminals });
		agentTerminals.setGuestHub(agentHub, identity.keyPair.publicKey);
		try {
			const ctx: PtyToolContext = {
				db,
				user: owner,
				actor: { type: "session", id: "sess-1", onBehalfOfUserId: owner.userId },
				chain: [{ type: "session", id: "sess-1" }],
				terminals: agentTerminals,
				callKey: "call-validate-1",
			};
			// Mutually exclusive / invalid args
			await expect(ptyOpen(ctx, { node: "n1", guest: true, idle_timeout: 60 })).rejects.toThrow(/mutually exclusive/);
			await expect(ptyOpen(ctx, { guest: true, argv: ["ls"], idle_timeout: 60 })).rejects.toThrow(/argv/);
			await expect(ptyOpen(ctx, { guest: true, privileged: true, idle_timeout: 60 })).rejects.toThrow(/privileged/);

			// Create guest terminal through the real ptyOpen tool entry point (ask preset allows guest.pty.create).
			const opened = await ptyOpen(ctx, { guest: true, idle_timeout: 60 });
			const details = opened.details as { pty_id: string; invite_url: string; creating_session_id: string };
			expect(details.creating_session_id).toBe("sess-1");
			expect(details.invite_url).toMatch(/^crh\+guest\+insecure:\/\//);

			await expect(ptyRead(ctx, { id: details.pty_id })).rejects.toThrow(/has not joined yet/);
			await expect(ptyWrite(ctx, { id: details.pty_id, text: "hi" })).rejects.toThrow(/has not joined yet/);
			// Error message must never contain the invite secret
			try {
				await ptyRead(ctx, { id: details.pty_id });
			} catch (err) {
				expect(String(err)).not.toContain(details.invite_url.split("#")[1]);
			}
			// pty_close is allowed while awaiting_guest
			const closed = await ptyClose(ctx, { id: details.pty_id });
			expect(closed.content[0]?.type === "text" && closed.content[0].text).toContain("closed");
			expect(agentTerminals.get(details.pty_id)).toBeUndefined();
		} finally {
			await agentTerminals.shutdown();
			agentHub.shutdown();
		}
	});

	it("enforces guest.pty.create rules (allow, deny, approval, reject, cancel) through ptyOpen", async () => {
		const orgId = await defaultOrgId(db);
		await createRootRuleSet(db, orgId, { type: "session", id: "sess-deny" }, "ask", [
			{ method: "guest.pty.create", action: "deny" },
		]);
		await createRootRuleSet(db, orgId, { type: "session", id: "sess-approve" }, "ask", [
			{ method: "guest.pty.create", action: "require-approval" },
		]);
		const agentSettings = SettingsStore.fromSystemSettings({
			...DEFAULT_SYSTEM_SETTINGS,
			publicUrl: baseUrl,
			pty: { ...DEFAULT_SYSTEM_SETTINGS.pty, maxGuests: 1, maxGuestsPerUser: 1, maxPerSession: 1 },
		});
		const agentTerminals = new TerminalService({ db, cluster, settings: agentSettings, audit });
		const approvalEvents: string[] = [];
		agentTerminals.setApprovalListener((sid) => approvalEvents.push(sid));
		agentTerminals.start();
		const agentHub = new GuestHub({ sink: agentTerminals });
		agentTerminals.setGuestHub(agentHub, identity.keyPair.publicKey);

		const waitForPending = async (sessionId: string) => {
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline) {
				const found = (await agentTerminals.list(owner)).terminals.find((t) => t.creatingSessionId === sessionId);
				const terminal = found ? agentTerminals.get(found.id) : undefined;
				if (terminal?.approval?.phase === "awaiting_user") return terminal;
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error(`timed out waiting for pending terminal of ${sessionId}`);
		};

		try {
			// 1. Deny rule rejects without creating a terminal or consuming quota.
			const denyCtx: PtyToolContext = {
				db,
				user: owner,
				actor: { type: "session", id: "sess-deny", onBehalfOfUserId: owner.userId },
				chain: [{ type: "session", id: "sess-deny" }],
				terminals: agentTerminals,
				callKey: "deny-1",
			};
			await expect(ptyOpen(denyCtx, { guest: true, idle_timeout: 60 })).rejects.toMatchObject({ code: "rule_denied" });
			expect((await agentTerminals.list(owner)).terminals).toHaveLength(0);

			// 2. Require-approval: rejection discards the pending terminal and releases quota.
			const approveCtx: PtyToolContext = {
				db,
				user: owner,
				actor: { type: "session", id: "sess-approve", onBehalfOfUserId: owner.userId },
				chain: [{ type: "session", id: "sess-approve" }],
				terminals: agentTerminals,
				callKey: "reject-1",
			};
			const rejectRun = ptyOpen(approveCtx, { guest: true, idle_timeout: 60 });
			const pendingReject = await waitForPending("sess-approve");
			expect(approvalEvents).toContain("sess-approve");
			await agentTerminals.decideApproval(pendingReject, owner, { decision: "reject", reason: "not now" });
			await expect(rejectRun).rejects.toThrow(/not now/);
			expect((await agentTerminals.list(owner)).terminals).toHaveLength(0);

			// 3. Require-approval: abort/cancellation discards the pending terminal and releases quota.
			const abort = new AbortController();
			const cancelRun = ptyOpen(
				{ ...approveCtx, callKey: "cancel-1", signal: abort.signal },
				{ guest: true, idle_timeout: 60 },
			);
			await waitForPending("sess-approve");
			abort.abort();
			await expect(cancelRun).rejects.toThrow();
			expect((await agentTerminals.list(owner)).terminals).toHaveLength(0);

			// 4. Require-approval: approval issues the invite URL and transitions to awaiting_guest.
			const approveRun = ptyOpen({ ...approveCtx, callKey: "approve-1" }, { guest: true, idle_timeout: 60 });
			const pendingApprove = await waitForPending("sess-approve");
			await agentTerminals.decideApproval(pendingApprove, owner, { decision: "approve" });
			const approved = await approveRun;
			const details = approved.details as { pty_id: string; state: string; invite_url: string };
			expect(details.pty_id).toBe(pendingApprove.id);
			expect(details.state).toBe("awaiting_guest");
			expect(details.invite_url).toMatch(/^crh\+guest\+insecure:\/\//);
		} finally {
			await agentTerminals.shutdown();
			agentHub.shutdown();
		}
	});

	it("deduplicates pty_open(guest: true) replays by session and callKey", async () => {
		const orgId = await defaultOrgId(db);
		await createRootRuleSet(db, orgId, { type: "session", id: "sess-a" }, "ask");
		await createRootRuleSet(db, orgId, { type: "session", id: "sess-b" }, "ask");
		await createRootRuleSet(db, orgId, { type: "session", id: "sess-approval" }, "ask", [
			{ method: "guest.pty.create", action: "require-approval" },
		]);
		const agentSettings = SettingsStore.fromSystemSettings({
			...DEFAULT_SYSTEM_SETTINGS,
			publicUrl: baseUrl,
			pty: { ...DEFAULT_SYSTEM_SETTINGS.pty, maxGuests: 3, maxGuestsPerUser: 3, maxPerSession: 1 },
		});
		const agentTerminals = new TerminalService({ db, cluster, settings: agentSettings, audit });
		agentTerminals.start();
		const agentHub = new GuestHub({ sink: agentTerminals });
		agentTerminals.setGuestHub(agentHub, identity.keyPair.publicKey);

		const waitForPending = async (sessionId: string) => {
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline) {
				const found = (await agentTerminals.list(owner)).terminals.find((t) => t.creatingSessionId === sessionId);
				const terminal = found ? agentTerminals.get(found.id) : undefined;
				if (terminal?.approval?.phase === "awaiting_user") return terminal;
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error(`timed out waiting for pending terminal of ${sessionId}`);
		};

		try {
			// 1. Sequential replay on sess-a (maxPerSession = 1): reuses terminal, omits invite_url on replay.
			const ctxA: PtyToolContext = {
				db,
				user: owner,
				actor: { type: "session", id: "sess-a", onBehalfOfUserId: owner.userId },
				chain: [{ type: "session", id: "sess-a" }],
				terminals: agentTerminals,
				callKey: "shared-key-1",
			};
			const first = await ptyOpen(ctxA, { guest: true, idle_timeout: 60 });
			const second = await ptyOpen(ctxA, { guest: true, idle_timeout: 60 });
			const firstDetails = first.details as { pty_id: string; invite_url?: string };
			const secondDetails = second.details as { pty_id: string; invite_url?: string };
			expect(firstDetails.invite_url).toMatch(/^crh\+guest\+insecure:\/\//);
			expect(secondDetails.pty_id).toBe(firstDetails.pty_id);
			expect(secondDetails.invite_url).toBeUndefined();
			expect((await agentTerminals.list(owner)).terminals).toHaveLength(1);

			// 2. Concurrent replay on sess-b with the same callKey creates a distinct terminal from sess-a,
			//    and both concurrent calls coalesce into that single terminal.
			const ctxB: PtyToolContext = {
				db,
				user: owner,
				actor: { type: "session", id: "sess-b", onBehalfOfUserId: owner.userId },
				chain: [{ type: "session", id: "sess-b" }],
				terminals: agentTerminals,
				callKey: "shared-key-1",
			};
			const [b1, b2] = await Promise.all([
				ptyOpen(ctxB, { guest: true, idle_timeout: 60 }),
				ptyOpen(ctxB, { guest: true, idle_timeout: 60 }),
			]);
			const b1Details = b1.details as { pty_id: string };
			const b2Details = b2.details as { pty_id: string };
			expect(b1Details.pty_id).toBe(b2Details.pty_id);
			expect(b1Details.pty_id).not.toBe(firstDetails.pty_id);
			expect((await agentTerminals.list(owner)).terminals).toHaveLength(2);

			// 3. Replay while waiting for approval coalesces into a single pending approval and terminal.
			const ctxApproval: PtyToolContext = {
				db,
				user: owner,
				actor: { type: "session", id: "sess-approval", onBehalfOfUserId: owner.userId },
				chain: [{ type: "session", id: "sess-approval" }],
				terminals: agentTerminals,
				callKey: "approval-key-1",
			};
			const p1 = ptyOpen(ctxApproval, { guest: true, idle_timeout: 60 });
			const pending = await waitForPending("sess-approval");
			const p2 = ptyOpen(ctxApproval, { guest: true, idle_timeout: 60 });
			// Still only one terminal for sess-approval while waiting.
			expect(
				(await agentTerminals.list(owner)).terminals.filter((t) => t.creatingSessionId === "sess-approval"),
			).toHaveLength(1);
			await agentTerminals.decideApproval(pending, owner, { decision: "approve" });
			const [r1, r2] = await Promise.all([p1, p2]);
			expect((r1.details as { pty_id: string }).pty_id).toBe(pending.id);
			expect((r2.details as { pty_id: string }).pty_id).toBe(pending.id);
			expect((await agentTerminals.list(owner)).terminals).toHaveLength(3);
		} finally {
			await agentTerminals.shutdown();
			agentHub.shutdown();
		}
	});

	it("closes an inactive guest control connection via idle timeout and triggers guest_lost", async () => {
		// Re-wire with very short idle timeout and disconnect grace to test half-open detection.
		const shortSettings = SettingsStore.fromSystemSettings(DEFAULT_SYSTEM_SETTINGS);
		const shortTerminals = new TerminalService({ db, cluster, settings: shortSettings, audit, exitedRetentionMs: 200 });
		shortTerminals.start();
		const shortHub = new GuestHub({
			sink: shortTerminals,
			disconnectGraceMs: 100,
			idleTimeoutMs: 120,
		});
		shortTerminals.setGuestHub(shortHub, identity.keyPair.publicKey);
		const shortServer = new GuestServer({
			identity,
			hub: shortHub,
			isEnabled: () => shortTerminals.guestEnabled,
		});
		const srv = createServer();
		srv.on("upgrade", (req, socket, head) => {
			if (!shortServer.handleUpgrade(req, socket, head)) socket.destroy();
		});
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
		const shortUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

		try {
			const { terminal, inviteUrl } = await shortTerminals.openGuestForPerson({
				user: owner,
				fallbackOrigin: shortUrl,
			});
			const parsed = parseInviteUrl(inviteUrl);
			const ctrl = await dialGuestControl({
				wsUrl: parsed.wsUrl,
				serverPubKey: parsed.serverPubKey,
				keyPair: generateKeyPair(),
				secret: parsed.secret,
			});
			await ctrl.peer.request("guest.accept", { targetId: terminal.id, rows: 24, cols: 80, localAttached: false });
			expect(terminal.state).toBe("running");

			// Send no pings; server idle timeout should close the control connection, then disconnect grace closes terminal.
			const closed = await ctrl.closeInfo;
			expect(closed.reason).toBe("idle timeout");
			await waitFor("guest_lost cleanup", () => shortTerminals.get(terminal.id) === undefined);
		} finally {
			await shortTerminals.shutdown();
			await shortServer.close();
			shortHub.shutdown();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
	});

	it("enforces guest quotas under concurrent openGuestForAgent calls", async () => {
		const limitedSettings = SettingsStore.fromSystemSettings({
			...DEFAULT_SYSTEM_SETTINGS,
			publicUrl: baseUrl,
			pty: { ...DEFAULT_SYSTEM_SETTINGS.pty, maxGuests: 2, maxGuestsPerUser: 2 },
		});
		const limitedTerminals = new TerminalService({ db, cluster, settings: limitedSettings, audit });
		limitedTerminals.start();
		const limitedHub = new GuestHub({
			sink: limitedTerminals,
		});
		limitedTerminals.setGuestHub(limitedHub, identity.keyPair.publicKey);

		// Create a root rule set (yolo preset) in DB so loadChain awaits real DB queries concurrently.
		await createRootRuleSet(db, await defaultOrgId(db), { type: "session", id: "concurrent-sess" }, "yolo");

		try {
			const results = await Promise.allSettled(
				Array.from({ length: 5 }, () =>
					limitedTerminals.openGuestForAgent({
						user: owner,
						sessionId: "concurrent-sess",
						chain: [{ type: "session", id: "concurrent-sess" }],
						idleTimeoutMs: 60_000,
					}),
				),
			);
			const fulfilled = results.filter((r) => r.status === "fulfilled");
			const rejected = results.filter((r) => r.status === "rejected");
			expect(fulfilled).toHaveLength(2);
			expect(rejected).toHaveLength(3);
		} finally {
			await limitedTerminals.shutdown();
			limitedHub.shutdown();
		}
	});

	it("preserves explicit creator size even when equal to 24x80", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({
			user: owner,
			rows: 24,
			cols: 80,
			fallbackOrigin: baseUrl,
		});
		const parsed = parseInviteUrl(inviteUrl);
		const ctrl = await dialGuestControl({
			wsUrl: parsed.wsUrl,
			serverPubKey: parsed.serverPubKey,
			keyPair: generateKeyPair(),
			secret: parsed.secret,
		});
		expect(ctrl.response.target.rows).toBe(24);
		expect(ctrl.response.target.cols).toBe(80);
		// Even if crhu reports another size in guest.accept, explicit creator size wins.
		await ctrl.peer.request("guest.accept", { targetId: terminal.id, rows: 50, cols: 160, localAttached: true });
		expect(terminal.rows).toBe(24);
		expect(terminal.cols).toBe(80);
		expect(terminal.host.kind === "guest" && terminal.host.localAttached).toBe(true);

		// guest.resize updates crhs screen and pushes pty.resize back to crhu.
		const receivedResize = new Promise<{ rows: number; cols: number }>((resolve) => {
			ctrl.peer.onRequest("pty.resize", (body) => {
				resolve({ rows: body.rows, cols: body.cols });
				return {};
			});
		});
		await ctrl.peer.request("guest.resize", { ptyId: terminal.id, rows: 42, cols: 132 });
		expect(terminal.rows).toBe(42);
		expect(terminal.cols).toBe(132);
		expect(await receivedResize).toEqual({ rows: 42, cols: 132 });

		// guest.activity refreshes lastActivityAt and clears idleSince.
		terminal.idleSince = Date.now() - 10_000;
		const prevActivity = terminal.lastActivityAt;
		await new Promise((r) => setTimeout(r, 15));
		ctrl.peer.emit("guest.activity", { ptyId: terminal.id });
		await waitFor("activity refreshed", () => terminal.idleSince === null && terminal.lastActivityAt > prevActivity);
		ctrl.close();
	});
});
