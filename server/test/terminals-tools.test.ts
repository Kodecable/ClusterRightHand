/**
 * The terminal agent tools (doc/design/pty.md "Agent tools"): pty_open under pty.create with its
 * approval, pty.io decisions for writes and resizes, read cursors, watch keywords split across
 * chunks and an OSC terminator's BEL that is not a bell, and pty_close restricted to the creator.
 */
import { generateKeyPair } from "@crh/noise";
import type { TrustEntry } from "@crh/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../src/auth/sessions.ts";
import { Cluster } from "../src/cluster/cluster.ts";
import type { ServerIdentity } from "../src/cluster/identity.ts";
import type { NodeRow } from "../src/cluster/nodes.ts";
import type { Actor } from "../src/cluster/types.ts";
import { createRootRuleSet, setRulePreset, setRules } from "../src/policy/store.ts";
import { addSshSigningCredential } from "../src/privilege/signing-credentials.ts";
import { DEFAULT_SYSTEM_SETTINGS, SettingsStore } from "../src/settings/settings.ts";
import type { Db } from "../src/storage/db.ts";
import { defaultOrgId } from "../src/storage/org.ts";
import type { PendingApproval } from "../src/terminals/approval.ts";
import { TerminalService } from "../src/terminals/registry.ts";
import type { PtyToolContext } from "../src/terminals/tools.ts";
import {
	keysToBytes,
	ptyClose,
	ptyList,
	ptyOpen,
	ptyRead,
	ptyResize,
	ptyScanStyle,
	ptyWatch,
	ptyWrite,
} from "../src/terminals/tools.ts";
import { callTool } from "../src/tools/adapter.ts";
import { TOOLS, type ToolContext } from "../src/tools/catalog.ts";
import { createUser } from "../src/users/service.ts";
import { newId } from "../src/util/id.ts";
import {
	type FakeCrha,
	type FakePtyConnection,
	handshakeInit,
	PTY_REQUIRED_NAMES,
	TestAgentServer,
	waitFor,
} from "./helpers/agent.ts";
import { createSshKey } from "./helpers/authenticator.ts";
import { openTestDb, revokeNodeGrantAfterList } from "./helpers/db.ts";

describe("terminal tools", () => {
	let db: Db;
	let cluster: Cluster;
	let agents: TestAgentServer;
	let settings: SettingsStore;
	let terminals: TerminalService;
	let owner: { id: string; username: string };
	let node: NodeRow;
	let crha: FakeCrha;
	let key: ReturnType<typeof generateKeyPair>;
	let sessionId: string;
	let otherSessionId: string;
	let ctx: PtyToolContext;
	let user: SessionUser;

	beforeEach(async () => {
		db = await openTestDb("sqlite");
		settings = SettingsStore.fromSystemSettings(DEFAULT_SYSTEM_SETTINGS);
		cluster = new Cluster(db, {});
		const identity: ServerIdentity = { keyPair: generateKeyPair(), fingerprint: "test" };
		agents = await TestAgentServer.start(db, identity, cluster);
		owner = await createUser(db, { username: "owner", kind: "member", password: "password-123" });
		await createRootRuleSet(db, await defaultOrgId(db), { type: "user", id: owner.id }, "yolo");
		user = { userId: owner.id, username: owner.username, kind: "member", sessionId: "tool-session" };
		key = generateKeyPair();
		node = await addNode(db, "node-1", key.publicKey, owner.id);
		crha = await agents.connect(key, handshakeInit({ commands: [...PTY_REQUIRED_NAMES] }), PTY_REQUIRED_NAMES);
		await crha.peer.request("hello", { tasks: [], taskKinds: [], privilegedMode: "" });
		await waitFor("link", () => cluster.isConnected(node.id));
		terminals = new TerminalService({ db, cluster, settings, exitedRetentionMs: 30, idleSweepMs: 10 });
		terminals.start();
		sessionId = await createSessionRow(db, owner.id);
		otherSessionId = await createSessionRow(db, owner.id);
		ctx = {
			db,
			user,
			actor: { type: "session", id: sessionId, onBehalfOfUserId: owner.id } as Actor,
			chain: [{ type: "user", id: owner.id }],
			terminals,
		};
	});

	afterEach(async () => {
		await terminals.shutdown();
		await agents.close();
		await cluster.close();
		await db.destroy();
	});

	it("refuses a node the session's user has no access to, also when the grant is revoked mid-open", async () => {
		const outsider = await createUser(db, { username: "outsider", kind: "member", password: "password-789" });
		const otherKey = generateKeyPair();
		const otherNode = await addNode(db, "node-other", otherKey.publicKey, outsider.id);
		await expect(ptyOpen(ctx, { node: otherNode.id, idle_timeout: 60 })).rejects.toMatchObject({
			code: "node_not_found",
		});

		// The node is listed for this user, then the grant is revoked before the service's second check.
		const racingKey = generateKeyPair();
		const racingNode = await addNode(db, "node-racing", racingKey.publicKey, owner.id);
		const racingTerminals = new TerminalService({
			db: revokeNodeGrantAfterList(db, owner.id, racingNode.id),
			cluster,
			settings,
			exitedRetentionMs: 30,
			idleSweepMs: 10,
		});
		await expect(
			ptyOpen({ ...ctx, terminals: racingTerminals }, { node: racingNode.id, idle_timeout: 60 }),
		).rejects.toMatchObject({ code: "node_not_found" });
	});

	it("opens a terminal under pty.create with a required idle timeout", async () => {
		await expect(ptyOpen(ctx, { node: node.id, idle_timeout: 0 })).rejects.toMatchObject({
			code: "idle_timeout_required",
		});
		await expect(ptyOpen(ctx, { node: node.id, idle_timeout: 99999 })).rejects.toMatchObject({
			code: "idle_timeout_too_large",
		});
		const result = await ptyOpen(ctx, { node: node.id, argv: ["/bin/sh"], idle_timeout: 60 });
		expect(result.isError).toBe(false);
		const terminal = (await terminals.list(user)).terminals[0];
		expect(terminal?.state).toBe("running");
		expect(terminal?.creatingSessionId).toBe(sessionId);
		expect(crha.ptyOpens).toHaveLength(1);
	});

	it("denies pty_create when the rules deny it", async () => {
		await setRulePreset(db, { type: "user", id: owner.id }, "ask");
		await setRules(db, { type: "user", id: owner.id }, [{ action: "deny", method: "pty.create" }]);
		await expect(ptyOpen(ctx, { node: node.id, idle_timeout: 60 })).rejects.toMatchObject({ code: "rule_denied" });
		expect(crha.ptyOpens).toHaveLength(0);
	});

	it("waits for the user's approval on pty_create and then opens", async () => {
		await setRulePreset(db, { type: "user", id: owner.id }, "ask");
		const pending = ptyOpen(ctx, { node: node.id, argv: ["/bin/sh"], idle_timeout: 60 });
		const terminal = await waitFor("opening terminal", async () => {
			const views = await terminals.list(user);
			for (const entry of views.terminals) {
				if (entry.state === "pending") return terminals.get(entry.id);
			}
			return undefined;
		});
		await waitFor("approval view", async () => (await terminals.view(terminal)).approval !== null);
		const view = await terminals.view(terminal);
		if (!view.approval) throw new Error("missing approval");
		expect(view.approval.method).toBe("pty.create");
		expect(view.approval.alwaysAllow[0]?.rule).toMatchObject({ action: "allow", method: "pty.create" });
		await terminals.decideApproval(terminal, user, { decision: "approve" });
		const result = await pending;
		expect(result.isError).toBe(false);
		await waitFor("opened", () => terminal.state === "running");
	});

	it("requires pty.io for a write, and the user's approval decides it", async () => {
		const terminal = await openFromTool(ctx, node);
		await connectData(terminal.id);
		await setRulePreset(db, { type: "user", id: owner.id }, "ask");
		await setRules(db, { type: "user", id: owner.id }, [{ action: "allow", method: "pty.create" }]);
		const pending = ptyWrite(ctx, { id: terminal.id, text: "rm -rf /", keys: ["Enter"] });
		const approval = await waitFor("io approval", async () => {
			const view = await terminals.view(terminal);
			return view.approval ?? undefined;
		});
		expect(approval.method).toBe("pty.io");
		expect(approval.input).toBe("rm -rf /");
		expect(approval.keys).toEqual(["Enter"]);
		await terminals.decideApproval(terminal, user, { decision: "approve" });
		await pending;
		const frame = await connectionOf(terminal.id).next();
		expect(frame.kind).toBe("data");
		expect(frame.kind === "data" ? new TextDecoder().decode(frame.bytes) : "").toBe("rm -rf /\r");
	});

	it("keeps a terminal approval hidden while Auto Review judges it, then hands it to the user", async () => {
		const terminal = await openFromTool(ctx, node);
		await connectData(terminal.id);
		await setRulePreset(db, { type: "user", id: owner.id }, "ask");
		await setRules(db, { type: "user", id: owner.id }, [{ action: "allow", method: "pty.create" }]);
		const statuses: Record<string, unknown>[] = [];
		let visibleWhileReviewing = false;
		const reviewed: PtyToolContext = {
			...ctx,
			willReview: async () => true,
			onStatus: async (status) => {
				statuses.push(status);
				// The request is the reviewer's, not the user's: it is listed and shown nowhere.
				visibleWhileReviewing =
					terminals.pendingApprovals().length > 0 || (await terminals.view(terminal)).approval !== null;
			},
			reviewPty: async (_request, target) => {
				const wait = target.approval as PendingApproval | null;
				if (!wait) throw new Error("no wait to review");
				terminals.recordReview(target, wait, {
					decision: "escalate",
					risk: "high",
					reason: "it writes to a root shell",
					model: "test-model",
				});
			},
		};
		const pending = ptyWrite(reviewed, { id: terminal.id, text: "rm -rf /", keys: ["Enter"] });
		const approval = await waitFor("io approval", async () => (await terminals.view(terminal)).approval ?? undefined);
		expect(visibleWhileReviewing).toBe(false);
		expect(statuses).toEqual([{ pty_id: terminal.id, state: "awaiting_approval", phase: "reviewing" }]);
		expect(approval.review).toMatchObject({
			decision: "escalate",
			risk: "high",
			reason: "it writes to a root shell",
			model: "test-model",
		});
		// The compact request every panel renders carries the verdict as the risk and reason line.
		const view = await terminals.view(terminal);
		expect(view.approvalRequest?.review).toEqual({ risk: "high", reason: "it writes to a root shell" });
		await terminals.decideApproval(terminal, user, { decision: "approve" });
		await expect(pending).resolves.toBeDefined();
	});

	it("lets Auto Review approve a terminal write without a wait", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		await setRulePreset(db, { type: "user", id: owner.id }, "ask");
		await setRules(db, { type: "user", id: owner.id }, [{ action: "allow", method: "pty.create" }]);
		const reviewed: PtyToolContext = {
			...ctx,
			willReview: async () => true,
			reviewPty: async (_request, target) => {
				const wait = target.approval as PendingApproval | null;
				if (!wait) throw new Error("no wait to review");
				terminals.approveReviewed(target, wait, {
					decision: "approve",
					risk: "low",
					reason: "it only lists a directory",
					model: "test-model",
				});
			},
		};
		await ptyWrite(reviewed, { id: terminal.id, text: "ls" });
		expect(terminals.pendingApprovals()).toHaveLength(0);
		expect(terminal.approval).toBeNull();
		expect(terminal.approvalDecision).toMatchObject({
			decision: "approved",
			by: { type: "system", id: "auto-review" },
			reason: "auto review (test-model): it only lists a directory",
		});
		const frame = await connection.next();
		expect(frame.kind === "data" ? new TextDecoder().decode(frame.bytes) : "").toBe("ls");
	});

	it("resizes under pty.io and pty_close only closes the creator's terminal", async () => {
		const terminal = await openFromTool(ctx, node);
		const resized = await ptyResize(ctx, { id: terminal.id, rows: 40, cols: 120 });
		expect(resized.isError).toBe(false);
		await waitFor("resize sent", () => crha.ptyResizes.length === 1);
		const other = { ...ctx, actor: { type: "session", id: otherSessionId } as Actor };
		await expect(ptyClose(other, { id: terminal.id })).rejects.toMatchObject({ code: "forbidden" });
		await ptyClose(ctx, { id: terminal.id });
		expect(terminals.get(terminal.id)).toBeUndefined();
	});

	it("reads the newest output and the screen", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		connection.send({ kind: "data", bytes: new TextEncoder().encode("one\r\ntwo\r\n") });
		await waitFor("output", async () => (await terminals.screen(terminal)).text.includes("two"));
		const first = await ptyRead(ctx, { id: terminal.id });
		// The first read returns what was written since the terminal opened, then the screen.
		expect(first.content[0]?.text).toContain("one");
		expect(first.content[0]?.text).toContain("[screen]");
		expect(first.content[0]?.text).toMatch(/\[cursor row \d+, column \d+;/);
		expect(first.details).toMatchObject({ truncated: false, lost: false, alternate: false });

		connection.send({ kind: "data", bytes: new TextEncoder().encode("three\r\n") });
		await waitFor("more output", async () => (await terminals.screen(terminal)).text.includes("three"));
		const second = await ptyRead(ctx, { id: terminal.id });
		expect(second.content[0]?.text).toContain("three");
	});

	it("digests progress bar redraws in pty_read output", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		const frames = Array.from({ length: 20 }, (_, i) => `progress: ${(i + 1) * 5}%`).join("\r");
		sendText(connection, `${frames}\r\nFinished!\r\n`);
		await waitFor("finished", async () => (await terminals.screen(terminal)).text.includes("Finished!"));

		const read = await ptyRead(ctx, { id: terminal.id });
		const [output] = (read.content[0]?.text ?? "").split("\n[screen]\n");
		expect(output).toContain("progress: 100%");
		expect(output).toContain("Finished!");
		expect(output).not.toContain("progress: 5%");
		expect(output).not.toContain("progress: 50%");
	});

	it("keeps the newest output and drops the oldest", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		// 1200 lines of 100 bytes: more than the 40 KiB one reading keeps.
		const lines = Array.from(
			{ length: 1200 },
			(_, index) => `line-${String(index).padStart(4, "0")} ${"x".repeat(88)}\r\n`,
		);
		sendText(connection, `OLDEST-MARKER\r\n${lines.join("")}NEWEST-MARKER\r\n`);
		await waitFor("flood", async () => (await terminals.screen(terminal)).text.includes("NEWEST-MARKER"));
		const read = await ptyRead(ctx, { id: terminal.id });
		expect(read.details?.truncated).toBe(true);
		expect(read.details?.dropped_bytes).toBeGreaterThan(0);
		const text = read.content[0]?.text ?? "";
		expect(text).toContain("NEWEST-MARKER");
		expect(text).not.toContain("OLDEST-MARKER");
		expect(Buffer.byteLength(text, "utf8")).toBeLessThan(48 * 1024);
		expect(read.content.some((block) => block.text.includes("older output was dropped"))).toBe(true);
	});

	it("matches output written before the watch started, and consumes it", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		connection.send({ kind: "data", bytes: new TextEncoder().encode("the prompt ready>\r\n") });
		await waitFor("output", async () => (await terminals.screen(terminal)).text.includes("ready>"));
		// The keyword was written before the watch began: it is still output this session never matched.
		const first = await ptyWatch(ctx, { id: terminal.id, timeout: 2, keywords: ["ready>"] });
		expect(first.details?.reason).toBe("keyword");
		expect(first.details?.keyword).toBe("ready>");
		expect(first.content[0]?.text).toContain("[screen]");
		// The watch consumed the log: a second watch for the same text times out.
		const second = await ptyWatch(ctx, { id: terminal.id, timeout: 0.3, keywords: ["ready>"] });
		expect(second.details?.reason).toBe("timeout");
	});

	it("does not match a consumed keyword again when its line grows", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		sendText(connection, "host ready> ");
		await waitFor("prompt", async () => (await terminals.screen(terminal)).text.includes("ready>"));
		const first = await ptyWatch(ctx, { id: terminal.id, timeout: 2, keywords: ["ready>"] });
		expect(first.details?.reason).toBe("keyword");
		// Typing on the prompt line changes the line, but the keyword on it was already consumed.
		const watching = ptyWatch(ctx, { id: terminal.id, timeout: 0.4, keywords: ["ready>"] });
		sendText(connection, "ls -la");
		expect((await watching).details?.reason).toBe("timeout");
	});

	it("still matches a keyword in output a read dropped", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		const filler = Array.from({ length: 1200 }, (_, index) => `line-${index} ${"y".repeat(88)}\r\n`).join("");
		sendText(connection, `NEEDLE-IN-DROPPED\r\n${filler}`);
		await waitFor("flood", async () => (await terminals.screen(terminal)).text.includes("line-1199"));
		const read = await ptyRead(ctx, { id: terminal.id });
		expect(read.details?.truncated).toBe(true);
		expect(read.content[0]?.text).not.toContain("NEEDLE-IN-DROPPED");
		// The reading dropped it, but matching covers the dropped part too.
		const watch = await ptyWatch(ctx, { id: terminal.id, timeout: 2, keywords: ["NEEDLE-IN-DROPPED"] });
		expect(watch.details?.reason).toBe("keyword");
		expect(watch.details?.keyword).toBe("NEEDLE-IN-DROPPED");
	});

	it("returns the screen, not the log, while a full-screen program holds the alternate screen", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		const encoder = new TextEncoder();
		connection.send({ kind: "data", bytes: encoder.encode("before\r\n") });
		await waitFor("normal output", async () => (await terminals.screen(terminal)).text.includes("before"));

		// The program enters the alternate screen and draws there: that output is not logged.
		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049h") });
		connection.send({ kind: "data", bytes: encoder.encode("ALT-DRAWN\r\n") });
		await waitFor("alternate screen drawn", async () => {
			const screen = terminal.screen;
			return screen?.terminal.buffer.active.type === "alternate" && (await screen.screen()).text.includes("ALT-DRAWN");
		});
		const inside = await ptyRead(ctx, { id: terminal.id });
		// There is no output to return, so the reading is the current screen, with a note saying why.
		expect(inside.content[0]?.text).toContain("ALT-DRAWN");
		expect(inside.content[0]?.text).toMatch(/\[cursor row \d+, column \d+;/);
		expect(inside.details?.alternate).toBe(true);
		expect(inside.content.some((block) => block.text.includes("full-screen program"))).toBe(true);

		// Leaving resumes the normal screen; the log has only what was written after leaving, and
		// what was already before the full-screen program was covered by the screen read.
		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049l") });
		connection.send({ kind: "data", bytes: encoder.encode("after\r\n") });
		await waitFor("normal screen resumed", async () => {
			const screen = terminal.screen;
			return screen?.terminal.buffer.active.type === "normal" && (await screen.screen()).text.includes("after");
		});
		const resumed = await ptyRead(ctx, { id: terminal.id });
		const [output] = (resumed.content[0]?.text ?? "").split("\n[screen]\n");
		// The reading resumes after the program left; the screen still shows what was there before.
		expect(output).toContain("after");
		expect(output).not.toContain("ALT-DRAWN");
		expect(output).not.toContain("before");
	});

	it("keeps alternate-screen output out of an output read that did not happen inside it", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		const encoder = new TextEncoder();
		connection.send({ kind: "data", bytes: encoder.encode("before\r\n") });
		await waitFor("normal output", async () => (await terminals.screen(terminal)).text.includes("before"));
		// The session reads once before the program starts, putting its cursor at the log end. It
		// does not read again while the alternate screen is active: unlike a read inside the screen,
		// that must still not make the program's drawing visible in the next output read.
		const before = await ptyRead(ctx, { id: terminal.id });
		expect(before.content[0]?.text).toContain("before");

		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049h") });
		await waitFor("alternate screen", () => terminal.screen?.terminal.buffer.active.type === "alternate");
		connection.send({ kind: "data", bytes: encoder.encode("ALT-SECRET\r\n") });
		await waitFor("alternate screen drawn", async () => (await terminals.screen(terminal)).text.includes("ALT-SECRET"));
		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049l") });
		await waitFor("normal screen resumed", () => terminal.screen?.terminal.buffer.active.type === "normal");
		connection.send({ kind: "data", bytes: encoder.encode("after\r\n") });
		await waitFor("normal output resumed", async () => (await terminals.screen(terminal)).text.includes("after"));

		const next = await ptyRead(ctx, { id: terminal.id });
		const [output] = (next.content[0]?.text ?? "").split("\n[screen]\n");
		expect(output).toContain("after");
		expect(output).not.toContain("ALT-SECRET");
	});

	it("matches a pty_watch keyword the alternate screen shows, at once when it is already there", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		const encoder = new TextEncoder();
		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049h") });
		connection.send({ kind: "data", bytes: encoder.encode("ALREADY-VISIBLE") });
		await waitFor("alternate screen drawn", async () => {
			const screen = terminal.screen;
			return (
				screen?.terminal.buffer.active.type === "alternate" && (await screen.screen()).text.includes("ALREADY-VISIBLE")
			);
		});
		// Already on the alternate screen when the watch starts: the current screen is what matches.
		const existing = await ptyWatch(ctx, { id: terminal.id, timeout: 2, keywords: ["ALREADY-VISIBLE"] });
		expect(existing.details?.reason).toBe("keyword");
		expect(existing.details?.keyword).toBe("ALREADY-VISIBLE");

		// Back on the normal screen, a watch spans the next switch and matches what the new screen draws.
		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049l") });
		await waitFor("normal screen", () => terminal.screen?.terminal.buffer.active.type === "normal");
		const watching = ptyWatch(ctx, { id: terminal.id, timeout: 2, keywords: ["NEW-ALT"] });
		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049h") });
		connection.send({ kind: "data", bytes: encoder.encode("NEW-ALT") });
		const result = await watching;
		expect(result.details?.reason).toBe("keyword");
		expect(result.details?.keyword).toBe("NEW-ALT");
		expect(result.content[0]?.text).toContain("NEW-ALT");
	});

	it("matches a marker under tmux whose command line is already on the screen", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		const encoder = new TextEncoder();
		// tmux holds the alternate screen for the whole session; the typed command shows the keyword too.
		connection.send({ kind: "data", bytes: encoder.encode("\u001b[?1049h") });
		connection.send({ kind: "data", bytes: encoder.encode('root@vm:~# apt-get upgrade -y; echo "__RC=$?__"\r\n') });
		await waitFor("command drawn", async () => (await terminals.screen(terminal)).text.includes("__RC="));
		const watching = ptyWatch(ctx, { id: terminal.id, timeout: 2, keywords: ["__RC="] });
		connection.send({ kind: "data", bytes: encoder.encode("Setting up nginx ...\r\n__RC=0__\r\nroot@vm:~# ") });
		const result = await watching;
		expect(result.details?.reason).toBe("keyword");
		expect(result.details?.keyword).toBe("__RC=");
	});

	it("ends a pty_watch at once when the tool call is aborted", async () => {
		const terminal = await openFromTool(ctx, node);
		await connectData(terminal.id);
		const controller = new AbortController();
		const startedAt = Date.now();
		const watching = ptyWatch(
			{ ...ctx, signal: controller.signal },
			{ id: terminal.id, timeout: 30, keywords: ["never"] },
		);
		await new Promise((resolve) => setTimeout(resolve, 30));
		controller.abort();
		const result = await watching;
		expect(result.details?.reason).toBe("session_stopped");
		expect(Date.now() - startedAt).toBeLessThan(5_000);
	});

	it("matches a keyword split between chunks and ignores an OSC terminator BEL", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		const watching = ptyWatch(ctx, { id: terminal.id, timeout: 2, keywords: ["ready>"], bell: true });
		connection.send({ kind: "data", bytes: new TextEncoder().encode("prefix rea") });
		await new Promise((resolve) => setTimeout(resolve, 30));
		connection.send({ kind: "data", bytes: new TextEncoder().encode("dy> and more") });
		const result = await watching;
		expect(result.details?.reason).toBe("keyword");
		expect(result.details?.keyword).toBe("ready>");
		// An OSC title's BEL ends the sequence; it is not a bell.
		const belWatch = ptyWatch(ctx, { id: terminal.id, timeout: 0.2, bell: true });
		connection.send({ kind: "data", bytes: new TextEncoder().encode("\u001b]0;title\u0007") });
		expect((await belWatch).details?.reason).toBe("timeout");
		// A BEL on its own is one.
		const realBell = ptyWatch(ctx, { id: terminal.id, timeout: 2, bell: true });
		connection.send({ kind: "data", bytes: new TextEncoder().encode("\u0007") });
		expect((await realBell).details?.reason).toBe("bell");
	});

	it("caps pty_watch at the configured maximum and lists only this session's terminals", async () => {
		const terminal = await openFromTool(ctx, node);
		await expect(ptyWatch(ctx, { id: terminal.id, timeout: 9999 })).rejects.toMatchObject({
			code: "timeout_too_large",
		});
		const list = await ptyList(ctx);
		expect(list.content[0]?.text).toContain(terminal.id);
		const other = { ...ctx, actor: { type: "session", id: otherSessionId } as Actor };
		expect((await ptyList(other)).content[0]?.text).not.toContain(terminal.id);
	});

	it("includes the program's title in pty_list and pty_read, marked untrusted", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		connection.send({ kind: "data", bytes: new TextEncoder().encode("\u001b]2;  build   log \u0007") });
		await waitFor("title", () => terminal.title === "build log");

		const list = await ptyList(ctx);
		const listed = (
			JSON.parse(list.content[0]?.text ?? "{}") as {
				terminals: { id: string; title: string; title_untrusted: boolean }[];
			}
		).terminals.find((entry) => entry.id === terminal.id);
		expect(listed).toMatchObject({ title: "build log", title_untrusted: true });

		const read = await ptyRead(ctx, { id: terminal.id });
		expect(read.details).toMatchObject({ title: "build log", title_untrusted: true });
		expect(read.content.some((block) => block.text.includes("untrusted"))).toBe(true);
	});

	it("sends application cursor key sequences when the terminal is in that mode", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		connection.send({ kind: "data", bytes: new TextEncoder().encode("\u001b[?1h") });
		await waitFor("application cursor keys", () => terminal.screen?.terminal.modes.applicationCursorKeysMode === true);

		await ptyWrite(ctx, { id: terminal.id, keys: ["Up", "Home", "End"] });
		const app = await connection.next();
		expect(app.kind === "data" ? new TextDecoder().decode(app.bytes) : "").toBe("\u001bOA\u001bOH\u001bOF");

		connection.send({ kind: "data", bytes: new TextEncoder().encode("\u001b[?1l") });
		await waitFor("normal cursor keys", () => terminal.screen?.terminal.modes.applicationCursorKeysMode === false);
		await ptyWrite(ctx, { id: terminal.id, keys: ["Up", "Home", "End"] });
		const normal = await connection.next();
		expect(normal.kind === "data" ? new TextDecoder().decode(normal.bytes) : "").toBe("\u001b[A\u001b[H\u001b[F");
	});

	it("translates named keys", () => {
		expect(new TextDecoder().decode(keysToBytes(["Enter", "ctrl-c", "Up"]))).toBe("\r\u0003\u001b[A");
		expect(new TextDecoder().decode(keysToBytes(["Up", "Home", "End"], true))).toBe("\u001bOA\u001bOH\u001bOF");
		expect(() => keysToBytes(["nope"])).toThrowError(/unknown key/);
	});

	it("returns formatted approval_rejected reasons through callTool for pty_open, pty_write and pty_resize", async () => {
		const ptyOpenTool = TOOLS.find((t) => t.name === "pty_open");
		const ptyWriteTool = TOOLS.find((t) => t.name === "pty_write");
		const ptyResizeTool = TOOLS.find((t) => t.name === "pty_resize");
		if (!ptyOpenTool || !ptyWriteTool || !ptyResizeTool) throw new Error("missing pty tools");
		const toolCtx = ctx as unknown as ToolContext;

		await setRulePreset(db, { type: "user", id: owner.id }, "ask");

		// pty_open rejected WITH user reason -> TerminalError is caught by callTool and formatted.
		const openPending = callTool(ptyOpenTool, { node: node.id, argv: ["/bin/sh"], idle_timeout: 60 }, toolCtx, {
			via: "session",
		});
		const opening = await waitFor("opening terminal for rejection", async () => {
			for (const entry of (await terminals.list(user)).terminals) {
				if (entry.state === "pending") return terminals.get(entry.id);
			}
			return undefined;
		});
		await waitFor("open approval", async () => (await terminals.view(opening)).approval !== null);
		await terminals.decideApproval(opening, user, { decision: "reject", reason: "不要开交互终端" });
		const openResult = await openPending;
		expect(openResult.isError).toBe(true);
		expect(openResult.content.map((b) => b.text).join("\n")).toBe(
			'[error approval_rejected: reviewer(user): "不要开交互终端"]',
		);

		// pty_open rejected WITHOUT reason -> plain fallback without reviewer() wrapper.
		const openEmptyPending = callTool(ptyOpenTool, { node: node.id, argv: ["/bin/sh"], idle_timeout: 60 }, toolCtx, {
			via: "session",
		});
		const openingEmpty = await waitFor("second opening terminal", async () => {
			for (const entry of (await terminals.list(user)).terminals) {
				if (entry.state === "pending") return terminals.get(entry.id);
			}
			return undefined;
		});
		await waitFor("second open approval", async () => (await terminals.view(openingEmpty)).approval !== null);
		await terminals.decideApproval(openingEmpty, user, { decision: "reject" });
		const openEmptyResult = await openEmptyPending;
		expect(openEmptyResult.isError).toBe(true);
		expect(openEmptyResult.content.map((b) => b.text).join("\n")).toBe("[error approval_rejected: approval rejected]");

		// Allow pty.create so we can test pty_write and pty_resize under pty.io require-approval.
		await setRules(db, { type: "user", id: owner.id }, [{ action: "allow", method: "pty.create" }]);
		const terminal = await openFromTool(ctx, node);
		await connectData(terminal.id);

		const writePending = callTool(ptyWriteTool, { id: terminal.id, text: "reboot\n" }, toolCtx, { via: "session" });
		await waitFor("write approval", async () => (await terminals.view(terminal)).approval !== null);
		await terminals.decideApproval(terminal, user, { decision: "reject", reason: "禁止重启" });
		const writeResult = await writePending;
		expect(writeResult.isError).toBe(true);
		expect(writeResult.content.map((b) => b.text).join("\n")).toBe(
			'[error approval_rejected: reviewer(user): "禁止重启"]',
		);

		const resizePending = callTool(ptyResizeTool, { id: terminal.id, rows: 40, cols: 120 }, toolCtx, {
			via: "session",
		});
		await waitFor("resize approval", async () => (await terminals.view(terminal)).approval !== null);
		await terminals.decideApproval(terminal, user, { decision: "reject" });
		const resizeResult = await resizePending;
		expect(resizeResult.isError).toBe(true);
		expect(resizeResult.content.map((b) => b.text).join("\n")).toBe("[error approval_rejected: approval rejected]");
	});

	it("returns formatted authorization_declined through callTool when privileged pty_open signature is rejected", async () => {
		const ptyOpenTool = TOOLS.find((t) => t.name === "pty_open");
		if (!ptyOpenTool) throw new Error("missing pty_open tool");
		const toolCtx = ctx as unknown as ToolContext;

		const privKey = generateKeyPair();
		const privNode = await addNode(db, "node-priv", privKey.publicKey, owner.id);
		const privCrha = await agents.connect(
			privKey,
			handshakeInit({ commands: [...PTY_REQUIRED_NAMES] }),
			PTY_REQUIRED_NAMES,
		);
		await privCrha.peer.request("hello", { tasks: [], taskKinds: [], privilegedMode: "forward" });
		await waitFor("privileged node link", () => cluster.isConnected(privNode.id));

		const ownerKey = createSshKey();
		await addSshSigningCredential(db, owner.id, { publicKey: ownerKey.line, name: "alice" });
		const entry: TrustEntry = {
			name: "alice",
			source: "local",
			role: "user",
			key: { kind: "sshsig", publicKey: ownerKey.line, fingerprint: ownerKey.fingerprint },
			kinds: ["execute"],
			requireSpec: false,
			requireTask: false,
			requireUv: false,
			maxTtlMs: 24 * 60 * 60 * 1000,
			allow: [],
			deny: [],
			envAllow: [],
		};
		privCrha.trust({
			kind: "ok",
			summary: {
				nodeId: privNode.id,
				aliases: [],
				clockSkewMs: 0,
				identities: {
					unprivileged: { uid: 998, gid: 998, user: "crha" },
					privileged: { uid: 0, gid: 0, user: "root" },
				},
				trust: [entry],
				localWindow: { kind: "closed" },
			},
		});
		await waitFor("trust stored", async () => {
			const row = await db.selectFrom("nodes").select("trust_report").where("id", "=", privNode.id).executeTakeFirst();
			return row?.trust_report !== null && row?.trust_report !== undefined;
		});

		// Decline WITH reason.
		const pending = callTool(
			ptyOpenTool,
			{ node: privNode.id, argv: ["/bin/sh"], privileged: true, idle_timeout: 60 },
			toolCtx,
			{ via: "session" },
		);
		const waiting = await waitFor("privileged signature wait", () => terminals.pendingAuthorizations()[0]);
		terminals.rejectAuthorization(waiting, "请先走变更单");
		const res = await pending;
		expect(res.isError).toBe(true);
		expect(res.content.map((b) => b.text).join("\n")).toBe(
			'[error authorization_declined: reviewer(user): "请先走变更单"]',
		);

		// Decline WITHOUT reason.
		const pendingEmpty = callTool(
			ptyOpenTool,
			{ node: privNode.id, argv: ["/bin/sh"], privileged: true, idle_timeout: 60 },
			toolCtx,
			{ via: "session" },
		);
		const waitingEmpty = await waitFor("second privileged signature wait", () => terminals.pendingAuthorizations()[0]);
		terminals.rejectAuthorization(waitingEmpty, "");
		const resEmpty = await pendingEmpty;
		expect(resEmpty.isError).toBe(true);
		expect(resEmpty.content.map((b) => b.text).join("\n")).toBe(
			"[error authorization_declined: the owner rejected the authorization]",
		);

		// Decline WITH a user reason that happens to match the default fallback string: still quoted as user input.
		const pendingLiteral = callTool(
			ptyOpenTool,
			{ node: privNode.id, argv: ["/bin/sh"], privileged: true, idle_timeout: 60 },
			toolCtx,
			{ via: "session" },
		);
		const waitingLiteral = await waitFor("third privileged signature wait", () => terminals.pendingAuthorizations()[0]);
		terminals.rejectAuthorization(waitingLiteral, "the owner rejected the authorization");
		const resLiteral = await pendingLiteral;
		expect(resLiteral.isError).toBe(true);
		expect(resLiteral.content.map((b) => b.text).join("\n")).toBe(
			'[error authorization_declined: reviewer(user): "the owner rejected the authorization"]',
		);

		// While a privileged pty_open is still waiting on pty.create rule approval, signature planning has
		// not started yet: the view must not report authorizationPhase: "preparing" beside approvalRequest,
		// and cluster trust/authorization events must not plan or open the terminal before the rule passes.
		await setRulePreset(db, { type: "user", id: owner.id }, "ask");
		const planSpy = vi.spyOn(cluster, "planTerminalAuthorization");
		const pendingRule = callTool(
			ptyOpenTool,
			{ node: privNode.id, argv: ["/bin/sh"], privileged: true, idle_timeout: 60 },
			toolCtx,
			{ via: "session" },
		);
		const waitingRule = await waitFor("privileged pty.create rule approval", () => terminals.pendingApprovals()[0]);
		const ruleView = await terminals.view(waitingRule.terminal);
		expect(ruleView.approvalRequest?.action).toEqual({ type: "pty.create", argv: ["/bin/sh"] });
		expect(ruleView.authorizationPhase).toBeNull();
		expect(ruleView.authorization).toBeNull();
		expect(() => terminals.rejectAuthorization(waitingRule.terminal, "too early")).toThrow("not waiting");

		terminals.onTrustSummary(privNode.id);
		terminals.onAuthorizationSubmitted(owner.id, { taskIds: null });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(planSpy).not.toHaveBeenCalled();
		expect(terminals.pendingAuthorizations()).toEqual([]);
		const ruleViewAfterEvents = await terminals.view(waitingRule.terminal);
		expect(ruleViewAfterEvents.authorizationPhase).toBeNull();
		expect(ruleViewAfterEvents.authorization).toBeNull();
		planSpy.mockRestore();

		// Approving the rule hands off to the signature wait.
		await terminals.decideApproval(waitingRule.terminal, user, { decision: "approve" });
		const waitingSig = await waitFor("signature wait after rule approval", () => terminals.pendingAuthorizations()[0]);
		const sigView = await terminals.view(waitingSig);
		expect(sigView.approvalRequest).toBeNull();
		expect(["preparing", "waiting"]).toContain(sigView.authorizationPhase);
		terminals.rejectAuthorization(waitingSig, "stop");
		const resAfterRule = await pendingRule;
		expect(resAfterRule.isError).toBe(true);
	});

	it("scans visible screen styles with pty_scan_style and validates line targets", async () => {
		const terminal = await openFromTool(ctx, node);
		const connection = await connectData(terminal.id);
		sendText(connection, "\u001b[1;97;44m  > Settings  \u001b[0m\r\nPlain\r\n\u001b[7mSelected\u001b[0m");
		await waitFor("screen rendered", async () => (await terminals.screen(terminal)).text.includes("Selected"));

		const result = await ptyScanStyle(ctx, {
			id: terminal.id,
			lines: [{ row: 1 }, { row: 2 }, { row: 4 }, { col: 1 }],
		});
		expect(result.content[0]?.text).toBe(
			[
				"row 1:",
				'  1-2 [bg=blue] "  "',
				'  3 [fg=bright-white bg=blue bold] ">"',
				'  4 [bg=blue] " "',
				'  5-12 [fg=bright-white bg=blue bold] "Settings"',
				'  13-14 [bg=blue] "  "',
				"row 2:",
				'  1-5 [default] "Plain"',
				"row 4:",
				"  (empty)",
				"col 1:",
				'  1 [bg=blue] " "',
				'  2 [default] "P"',
				'  3 [fg=default-bg bg=default-fg] "S"',
			].join("\n"),
		);

		// Validation: empty, >4, both row & col, neither, and out-of-range coordinates.
		await expect(ptyScanStyle(ctx, { id: terminal.id, lines: [] })).rejects.toThrow("between 1 and 4");
		await expect(
			ptyScanStyle(ctx, {
				id: terminal.id,
				lines: [{ row: 1 }, { row: 2 }, { row: 3 }, { row: 4 }, { row: 5 }],
			}),
		).rejects.toThrow("between 1 and 4");
		await expect(ptyScanStyle(ctx, { id: terminal.id, lines: [{ row: 1, col: 1 }] })).rejects.toThrow(
			"either row or col",
		);
		await expect(ptyScanStyle(ctx, { id: terminal.id, lines: [{}] })).rejects.toThrow("either row or col");
		await expect(ptyScanStyle(ctx, { id: terminal.id, lines: [{ row: (terminal.rows ?? 0) + 1 }] })).rejects.toThrow(
			"out of range",
		);
		await expect(ptyScanStyle(ctx, { id: terminal.id, lines: [{ col: (terminal.cols ?? 0) + 1 }] })).rejects.toThrow(
			"out of range",
		);
	});

	/** Sends text in data frames the noise cipher accepts (one message is at most 64 KiB). */
	function sendText(connection: FakePtyConnection, text: string): void {
		const bytes = new TextEncoder().encode(text);
		for (let at = 0; at < bytes.length; at += 16 * 1024) {
			connection.send({ kind: "data", bytes: bytes.subarray(at, at + 16 * 1024) });
		}
	}

	async function openFromTool(context: PtyToolContext, target: NodeRow) {
		await ptyOpen(context, { node: target.id, argv: ["/bin/sh"], idle_timeout: 60 });
		const terminal = (await terminals.list(user)).terminals.find((entry) => entry.state === "running");
		if (!terminal) throw new Error("the tool opened no terminal");
		return terminals.get(terminal.id) as NonNullable<ReturnType<TerminalService["get"]>>;
	}

	async function connectData(terminalId: string) {
		const connection = await agents.connectPty(key, terminalId);
		connections.set(terminalId, connection);
		await waitFor("data connection", () => terminals.get(terminalId)?.connection !== null);
		return connection;
	}
});

const connections = new Map<string, Awaited<ReturnType<TestAgentServer["connectPty"]>>>();

function connectionOf(terminalId: string): Awaited<ReturnType<TestAgentServer["connectPty"]>> {
	const connection = connections.get(terminalId);
	if (!connection) throw new Error("missing data connection");
	return connection;
}

async function addNode(db: Db, name: string, key: Uint8Array, userId: string): Promise<NodeRow> {
	const id = newId();
	const now = new Date().toISOString();
	await db
		.insertInto("nodes")
		.values({
			id,
			org_id: await defaultOrgId(db),
			name,
			name_key: name.toLowerCase(),
			transport: "client",
			status: "active",
			public_key: Buffer.from(key).toString("base64"),
			hostname: name,
			facts: null,
			client_version: null,
			privileged_mode: "",
			last_seen_at: null,
			created_at: now,
			approved_at: now,
			approved_by_user_id: null,
			ssh_host: null,
			ssh_port: null,
			ssh_user: null,
			ssh_host_fingerprint: null,
			ssh_credential_id: null,
			ssh_jumps: null,
		})
		.execute();
	await db
		.insertInto("node_access_grants")
		.values({
			id: newId(),
			org_id: await defaultOrgId(db),
			grantee_type: "user",
			grantee_id: userId,
			target_type: "node",
			target_id: id,
			created_by_user_id: userId,
			created_at: now,
		})
		.execute();
	return (await db.selectFrom("nodes").selectAll().where("id", "=", id).executeTakeFirstOrThrow()) as NodeRow;
}

async function createSessionRow(db: Db, ownerUserId: string): Promise<string> {
	const id = newId();
	const now = new Date().toISOString();
	await db
		.insertInto("sessions")
		.values({
			id,
			org_id: await defaultOrgId(db),
			owner_user_id: ownerUserId,
			conversation_id: `conv-${id}`,
			parent_session_id: null,
			root_session_id: id,
			title: "tool session",
			model: JSON.stringify({ provider: "faux", modelId: "faux" }),
			status: "active",
			created_at: now,
			updated_at: now,
			archived_at: null,
			quota_tokens: null,
			state: "idle",
			state_changed_at: now,
		})
		.execute();
	return id;
}
