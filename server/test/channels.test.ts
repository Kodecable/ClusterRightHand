import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair } from "@crh/noise";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/agent/models.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { setSessionState } from "../src/agent/session-state.ts";
import { Audit } from "../src/audit/audit.ts";
import { ChannelManager } from "../src/channels/manager.ts";
import { markdownEscapesToText } from "../src/channels/plain-text.ts";
import { ChannelSessionWatcher } from "../src/channels/session-watcher.ts";
import { bindThread } from "../src/channels/store.ts";
import { TelegramChannel } from "../src/channels/telegram.ts";
import { Cluster } from "../src/cluster/cluster.ts";
import { TaskGroups } from "../src/cluster/task-groups.ts";
import { CallRunner } from "../src/extensions/call-runner.ts";
import { decideExternalCall, externalCallId } from "../src/extensions/external-calls.ts";
import { MasterKey } from "../src/keys/master-key.ts";
import { createLibraryBackend, type LibraryBackend } from "../src/library/backend.ts";
import { beginLibraryUpload, deleteLibraryFile, updateLibraryLimits } from "../src/library/files.ts";
import { findUserLibrary } from "../src/library/library.ts";
import { Scheduler } from "../src/scheduler/scheduler.ts";
import { createSchedule, getRun, getSchedule } from "../src/scheduler/store.ts";
import { shareSession } from "../src/sessions/sharing.ts";
import { DEFAULT_SYSTEM_SETTINGS, SettingsStore } from "../src/settings/settings.ts";
import type { Db } from "../src/storage/db.ts";
import { defaultOrgId } from "../src/storage/org.ts";
import { TerminalService } from "../src/terminals/registry.ts";
import { createUser } from "../src/users/service.ts";
import { getUserSettings, patchUserSettings } from "../src/users/settings.ts";
import { newId } from "../src/util/id.ts";
import { handshakeInit, PTY_REQUIRED_NAMES, TestAgentServer, waitFor } from "./helpers/agent.ts";
import { type App, call, login, makeApp } from "./helpers/api.ts";
import { openTestDb } from "./helpers/db.ts";
import { type FakeCall, type FakeTelegram, sentText, startFakeTelegram } from "./helpers/fake-telegram.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let db: Db;
let cluster: Cluster;
let taskGroups: TaskGroups;
let masterKey: MasterKey;
let audit: Audit;
let runtime: AgentRuntime;
let models: ModelConfig;
let orgId = "";
let app: App;
let fake: FakeTelegram;
let channels: ChannelManager;
let terminals: TerminalService;
let agents: TestAgentServer;
let backend: LibraryBackend;
let root: string;
let adminCookie = "";
let aliceCookie = "";
let aliceId = "";
let adminId = "";
let commandMenus: FakeCall[] = [];
const faux = fauxProvider();
const titleFaux = fauxProvider({ provider: "title-faux" });
const slowFaux = fauxProvider({ provider: "slow-faux", tokensPerSecond: 1 });
/** Twelve more offered models, so `/model` and `/extensions` paging have more than one page. */
const manyFaux = fauxProvider({
	provider: "many-faux",
	models: Array.from({ length: 12 }, (_, index) => ({
		id: `many-${index + 1}`,
		name: `Many ${index + 1}`,
		reasoning: index === 0,
	})),
});
const model = () => ({ provider: faux.provider.id, modelId: faux.getModel().id });
const slowModel = () => ({ provider: slowFaux.provider.id, modelId: slowFaux.getModel().id });

/** A channel manager on the test bot; without `publicUrl`, WebUI links fall back to raw paths. */
function newChannels(publicUrl: string | null): ChannelManager {
	return new ChannelManager({
		db,
		masterKey,
		runtime,
		models,
		cluster,
		taskGroups,
		audit,
		terminals,
		libraryBackend: backend,
		...(publicUrl === null ? {} : { publicUrl }),
		telegramApiRoot: fake.apiRoot,
		// Counts the adapter's long polls where they are sent (FakeTelegram.maxConcurrentPolls).
		fetch: fake.fetch,
		pollTimeoutSeconds: 1,
		backoffBaseMs: 20,
		backoffMaxMs: 100,
		progressIntervalMs: 0,
		draftKeepaliveMs: 50,
		unlinkedReplyLimit: 5,
	});
}

async function startChannels(publicUrl: string | null): Promise<void> {
	channels = newChannels(publicUrl);
	await channels.start();
	app = makeApp(db, undefined, {
		cluster,
		taskGroups,
		audit,
		masterKey,
		libraryBackend: backend,
		agent: { runtime, models },
		channels,
	});
}

beforeAll(async () => {
	db = await openTestDb("sqlite");
	root = await mkdtemp(join(tmpdir(), "crhs-channels-"));
	backend = createLibraryBackend({ backend: "local" }, root);
	audit = new Audit(db);
	orgId = await defaultOrgId(db);
	cluster = new Cluster(db, { audit, libraryBackend: backend });
	taskGroups = new TaskGroups(db, cluster, { audit });
	// A terminal wait is an ordinary approval, so the channel manager must see it like the others.
	terminals = new TerminalService({
		db,
		cluster,
		settings: SettingsStore.fromSystemSettings(DEFAULT_SYSTEM_SETTINGS),
		exitedRetentionMs: 60,
		idleSweepMs: 10,
	});
	terminals.start();
	agents = await TestAgentServer.start(db, { keyPair: generateKeyPair(), fingerprint: "channels-test" }, cluster);
	masterKey = MasterKey.generate();
	models = new ModelConfig(db, masterKey);
	models.addProvider(faux.provider);
	models.addProvider(titleFaux.provider);
	models.addProvider(slowFaux.provider);
	models.addProvider(manyFaux.provider);
	await models.reload();
	const storage = new MemoryStorage();
	runtime = await AgentRuntime.open({ callRunner: new CallRunner(), db, storage, models, cluster, taskGroups, audit });
	// Titles use their own faux model, so a title request cannot consume a test's scripted answers.
	await runtime.modelPresets.update("title", {
		model: { provider: titleFaux.provider.id, modelId: titleFaux.getModel().id },
	});
	const admin = await createUser(db, { username: "admin", kind: "admin", password: "password-123" });
	adminId = admin.id;
	const alice = await createUser(db, { username: "alice", kind: "member", password: "password-123" });
	aliceId = alice.id;
	// Seven extensions besides the built-ins, so the toggles have a second page.
	for (let index = 1; index <= 7; index++) {
		const name = `ext-${index}`;
		await db
			.insertInto("extensions")
			.values({
				id: `extension-${name}`,
				org_id: orgId,
				name,
				kind: "mcp",
				description: null,
				url: "https://example.test/mcp",
				headers_secret_id: null,
				identity_headers: null,
				enabled: 1,
				list_directly: 0,
				availability: "everyone",
				trust_annotations: null,
				timeout_ms: null,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			})
			.execute();
	}
	fake = await startFakeTelegram({ token: "123456:TEST_TOKEN" });
	await startChannels("https://crh.example");
	adminCookie = await login(app, "admin", "password-123");
	aliceCookie = await login(app, "alice", "password-123");
	const created = await call(app, "/api/channels/testbot", {
		method: "PUT",
		cookie: adminCookie,
		body: {
			kind: "telegram",
			token: fake.token,
		},
	});
	expect(created.status).toBe(200);
	await fake.waitFor("getMe");
	// The adapter sets the default English menu and a zh variant once it knows the bot.
	commandMenus = await fake.waitForCount("setMyCommands", 2);
});

afterAll(async () => {
	await channels.stop();
	await runtime.waitForIdle();
	await runtime.close();
	await terminals.shutdown();
	await agents.close();
	await fake.close();
	await db.destroy();
	await rm(root, { recursive: true, force: true });
});

/** A framework text with its Markdown escapes and entities removed, as the chat client renders it. */
const plainText = (call: FakeCall): string =>
	sentText(call)
		.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
		.replace(/&lt;/g, "<")
		.replace(/&amp;/g, "&");

const linkAs = async (cookie: string, userId: number, expected: string): Promise<void> => {
	const existing = await db
		.selectFrom("channel_accounts")
		.select("id")
		.where("platform_user_id", "=", String(userId))
		.executeTakeFirst();
	if (existing) return;
	const before = fake.calls.length;
	const res = await call(app, "/api/channel-link-codes", { method: "POST", cookie, body: {} });
	expect(res.status).toBe(200);
	const { code } = (await res.json()) as { code: string };
	fake.text(userId, `/link ${code}`);
	await fake.waitForSent((call) => fake.calls.indexOf(call) >= before && plainText(call).includes(expected));
};

const link = (userId: number): Promise<void> => linkAs(aliceCookie, userId, "Linked.");

const rawThreadFor = (userId: number) =>
	db.selectFrom("channel_threads").selectAll().where("chat_id", "=", String(userId)).executeTakeFirst();

/** The chat's thread; a draft thread (no session yet) is an error here, so a caller can use its session id. */
const threadFor = async (userId: number) => {
	const row = await rawThreadFor(userId);
	if (!row) return undefined;
	if (row.session_id === null) throw new Error("the thread holds a draft, not a session");
	return row as typeof row & { session_id: string };
};

/** Where the session's latest user message came from, as the channels record it. */
const lastUsed = async (sessionId: string): Promise<string | null> =>
	(await db.selectFrom("sessions").select("last_used_from").where("id", "=", sessionId).executeTakeFirst())
		?.last_used_from ?? null;

/** Waits out a run and the title generation it starts, which also uses the faux model. */
const settle = async (): Promise<void> => {
	await runtime.waitForIdle();
	await new Promise((resolve) => setTimeout(resolve, 50));
};

const waitIdle = () => runtime.waitForIdle();

describe("channels", () => {
	beforeEach(() => {
		// Calls are per test: a wait must never match a message an earlier test received.
		fake.calls.length = 0;
	});

	it("sends a terminal approval card and decides it with /approve", async () => {
		const userId = 8105;
		// Earlier tests change the owner's locale and notification routing; the card's words and its chat
		// must be the linked thread's, so both are reset for this one.
		await patchUserSettings(db, aliceId, { locale: "en", defaultChannelAccountId: null });
		await linkAs(aliceCookie, userId, "Linked.");
		const thread = await chatSession(userId);
		const nodeId = newId();
		const now = new Date().toISOString();
		await db
			.insertInto("nodes")
			.values({
				id: nodeId,
				org_id: orgId,
				name: "terminal-node",
				name_key: "terminal-node",
				transport: "client",
				status: "active",
				public_key: null,
				hostname: "terminal-node",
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
				org_id: orgId,
				grantee_type: "user",
				grantee_id: aliceId,
				target_type: "node",
				target_id: nodeId,
				created_by_user_id: aliceId,
				created_at: now,
			})
			.execute();
		const key = generateKeyPair();
		await db
			.updateTable("nodes")
			.set({ public_key: Buffer.from(key.publicKey).toString("base64") })
			.where("id", "=", nodeId)
			.execute();
		const crha = await agents.connect(key, handshakeInit({ commands: [...PTY_REQUIRED_NAMES] }), PTY_REQUIRED_NAMES);
		await crha.peer.request("hello", { tasks: [], taskKinds: [], privilegedMode: "" });
		await waitFor("the terminal node link", () => cluster.isConnected(nodeId));
		const terminal = await terminals.openForPerson({
			user: { userId: aliceId, username: "alice", kind: "member", sessionId: "channels" },
			node: nodeId,
			argv: ["/bin/sh"],
		});
		const wait = await terminals.beginRuleApproval(
			terminal,
			{
				method: "pty.io",
				privileged: false,
				host: { kind: "node", nodeId: nodeId as never, nodeName: null },
				sessionId: thread.sessionId,
				argv: [],
				input: "rm -rf /",
				keys: ["Enter"],
				screen: "$ rm -rf /",
				chain: [],
			},
			"awaiting_user",
		);
		const deciding = terminals.waitForDecision(terminal, wait);
		try {
			await wakeWait(thread.sessionId);
			const card = await fake.waitForSent(
				(call) => plainText(call).includes("Approval needed") && plainText(call).includes("Type rm -rf / · keys Enter"),
			);
			expect(plainText(card)).not.toContain("Terminal screen:");
			expect(plainText(card)).not.toContain("$ rm -rf /");
			fake.text(userId, `/approve ${terminal.id}`);
			const result = await fake.waitForSent((call) => plainText(call).includes("Approved"));
			expect(plainText(result)).toContain("by alice");
			await expect(deciding).resolves.toMatchObject({ decision: "approved" });
			expect(terminal.approval).toBeNull();
		} finally {
			crha.ws.close();
			await crha.closed;
			await terminals.close(terminal, "manual");
		}
	});

	it("answers an unknown command with the strictness hint", async () => {
		const userId = 9201;
		await link(userId);
		fake.text(userId, "/nope");
		const reply = await fake.waitForSent((call) => plainText(call).includes("Unknown command /nope."));
		expect(plainText(reply)).toBe(
			'Unknown command /nope. Send /help for the list of commands. To send a message that starts with "/", begin it with another character.',
		);
	});

	it("sends a matched Library skill as a message from chat", async () => {
		const userId = 9271;
		await link(userId);
		const library = await findUserLibrary(db, aliceId);
		if (!library) throw new Error("missing test Library");
		const path = "skills/review-notes/SKILL.md";
		const upload = beginLibraryUpload(db, backend, { library: library.row, path, overwrite: true, createdBy: aliceId });
		await upload.write(Buffer.from("---\nname: review-notes\ndescription: Review the notes\n---\nSkill instructions."));
		await upload.commit();
		try {
			await db.deleteFrom("library_skills").where("library_id", "=", library.row.id).where("path", "=", path).execute();
			faux.setResponses([fauxAssistantMessage("skill answer")]);
			fake.text(userId, "/review-notes this draft");
			await fake.waitForSent((sent) => plainText(sent).includes("skill answer"));
			const thread = await threadFor(userId);
			if (!thread) throw new Error("missing skill session");
			const history = await runtime.entriesPage(thread.session_id, undefined, 20);
			expect(history.entries.find((entry) => entry.kind === "crh.user_input")?.model?.[0]).toMatchObject({
				role: "user",
				content: [
					{ type: "text", text: "/review-notes this draft" },
					{ type: "text", text: "The user is invoking the review-notes skill." },
					{ type: "text", text: expect.stringContaining("Skill instructions.") },
					{ type: "text", text: expect.stringMatching(/^\[Sent /) },
				],
			});
			await settle();
		} finally {
			await deleteLibraryFile(db, backend, library.row.id, path);
		}
	});

	it("registers the Telegram command menu in English and Chinese", async () => {
		expect(commandMenus[0]?.body.language_code).toBeUndefined();
		expect(commandMenus[1]?.body.language_code).toBe("zh");
		const menus = commandMenus.map((call) => call.body.commands as { command: string; description: string }[]);
		expect(menus[0]).toContainEqual({ command: "help", description: "List the commands" });
		expect(menus[1]).toContainEqual({ command: "help", description: "列出所有命令" });
	});

	it("answers a zh-CN user in Chinese", async () => {
		const userId = 9204;
		await link(userId);
		await patchUserSettings(db, aliceId, { locale: "zh-CN" });
		try {
			fake.text(userId, "/help");
			const help = await fake.waitForSent((call) => plainText(call).includes("ClusterRightHand 命令："));
			expect(plainText(help)).toContain("/new — 开始新会话");
		} finally {
			await patchUserSettings(db, aliceId, { locale: null });
		}
	});

	it("names a built-in model's thinking level by its raw id in every locale", async () => {
		const userId = 9206;
		await link(userId);
		await chatSession(userId);
		fake.text(userId, "/model 4");
		await fake.waitForSent((call) => plainText(call).includes("Model set to"));

		fake.text(userId, "/think high");
		const english = await fake.waitForSent((call) => plainText(call).includes("Thinking level set to high."));
		expect(plainText(english)).not.toContain("High");

		await patchUserSettings(db, aliceId, { locale: "zh-CN" });
		try {
			fake.text(userId, "/think high");
			const chinese = await fake.waitForSent((call) => plainText(call).includes("思考级别已设为 high。"));
			expect(plainText(chinese)).not.toContain("高");
		} finally {
			await patchUserSettings(db, aliceId, { locale: null });
		}
	});

	it("answers an unlinked user in the platform's Chinese language", async () => {
		const userId = 9205;
		fake.text(userId, "hello", { languageCode: "zh-hans" });
		const reply = await fake.waitForSent((call) => plainText(call).includes("要在聊天中使用 ClusterRightHand"));
		expect(plainText(reply)).toContain("WebUI 的设置");
	});

	it("runs a command in a file caption without downloading or sending the file", async () => {
		const userId = 9202;
		await link(userId);
		fake.addFile("caption-photo", { bytes: new Uint8Array([1, 2, 3]) });
		const getFiles = fake.callsOf("getFile").length;
		const downloads = fake.callsOf("fileDownload").length;
		fake.photo(userId, "caption-photo", { caption: "/new" });
		const draft = await fake.waitForSent((call) => plainText(call).startsWith("New session draft:"));
		const filesNote = await fake.waitForSent((call) => plainText(call).includes("attached files were not sent"));
		expect(fake.calls.indexOf(draft)).toBeLessThan(fake.calls.indexOf(filesNote));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(fake.callsOf("getFile").length).toBe(getFiles);
		expect(fake.callsOf("fileDownload").length).toBe(downloads);
		expect(fake.callsOf("sendMessageDraft").length).toBe(0);
		const thread = await rawThreadFor(userId);
		expect(thread?.session_id).toBeNull();
		expect(thread?.draft).toContain("rulePreset");
	});

	it("announces every session a chat starts and names a replaced one", async () => {
		const userId = 9203;
		await link(userId);

		// The first ordinary message starts a session; its notice precedes the model's answer.
		faux.setResponses([fauxAssistantMessage("first notice answer")]);
		fake.text(userId, "first");
		const firstNotice = await fake.waitForSent((call) => plainText(call).includes("Started a new session."));
		const firstAnswer = await fake.waitForSent((call) => plainText(call).includes("first notice answer"));
		expect(fake.calls.indexOf(firstNotice)).toBeLessThan(fake.calls.indexOf(firstAnswer));
		expect(plainText(firstNotice)).toContain("https://crh.example/sessions/");
		await runtime.waitForIdle();

		// /new records a draft instead; its first message starts the session and sends the notice.
		fake.text(userId, "/new");
		await fake.waitForSent((call) => plainText(call).startsWith("New session draft:"));
		expect((await rawThreadFor(userId))?.session_id).toBeNull();
		faux.setResponses([fauxAssistantMessage("draft answer")]);
		fake.text(userId, "from the draft");
		await waitForMessage("Started a new session.", 2);
		await fake.waitForSent((call) => plainText(call).includes("draft answer"));
		await runtime.waitForIdle();

		// A bound session that was archived is replaced, and the notice says why.
		const current = await threadFor(userId);
		if (!current) throw new Error("no thread");
		await db.updateTable("sessions").set({ status: "archived" }).where("id", "=", current.session_id).execute();
		faux.setResponses([fauxAssistantMessage("archived answer")]);
		fake.text(userId, "after archive");
		const replaced = await fake.waitForSent((call) => plainText(call).includes("The previous session is archived."));
		expect(plainText(replaced)).toContain("Started a new session.");
		await fake.waitForSent((call) => plainText(call).includes("archived answer"));
		await runtime.waitForIdle();
	});

	it("sends assistant text as rich Markdown and falls back to plain text on a 400", async () => {
		const userId = 9204;
		await link(userId);
		await chatSession(userId);

		faux.setResponses([fauxAssistantMessage("**rich** text")]);
		fake.text(userId, "be rich");
		const rich = await fake.waitForSent((call) => plainText(call).includes("**rich** text"));
		expect(rich.method).toBe("sendRichMessage");
		expect(rich.body.rich_message).toEqual({ markdown: "**rich** text" });
		await runtime.waitForIdle();

		fake.failNextRichMessage();
		faux.setResponses([fauxAssistantMessage("plain fallback: \\$HOME \\=\\= `a.b`")]);
		fake.text(userId, "fall back");
		const plain = await fake.waitFor("sendMessage", (call) => plainText(call).includes("plain fallback"));
		// Markdown escapes and code fences would show literally in plain text.
		expect(plainText(plain)).toBe("plain fallback: $HOME == a.b");
		expect(plain.body.parse_mode).toBeUndefined();
		expect(plain.body.rich_message).toBeUndefined();
		await runtime.waitForIdle();
	});

	it("splits a long rich message without breaking a code fence", async () => {
		const userId = 9205;
		await link(userId);
		await chatSession(userId);
		const before = fake.calls.length;
		faux.setResponses([fauxAssistantMessage(`intro\n\n\`\`\`\n${"x".repeat(40_000)}\n\`\`\`\n\nend`)]);
		fake.text(userId, "long");
		const first = await fake.waitForSent(
			(call) => fake.calls.indexOf(call) >= before && plainText(call).endsWith("```"),
		);
		const second = await fake.waitForSent(
			(call) => fake.calls.indexOf(call) > fake.calls.indexOf(first) && plainText(call).startsWith("```"),
		);
		expect(first.method).toBe("sendRichMessage");
		expect(second.method).toBe("sendRichMessage");
		expect(plainText(first).length).toBeLessThanOrEqual(32_768);
		expect(plainText(second).length).toBeLessThanOrEqual(32_768);
		await runtime.waitForIdle();
	});

	it("neutralizes forged Telegram buttons in assistant text", async () => {
		const userId = 9206;
		await link(userId);
		await chatSession(userId);
		faux.setResponses([
			fauxAssistantMessage(
				'click <tg-button type="callback_data" data="ap:t:1:a">approve</tg-button> and `<tg-button-row>`',
			),
		]);
		fake.text(userId, "forge");
		const sent = await fake.waitForSent((call) => plainText(call).includes("click"));
		const markdown = plainText(sent);
		expect(markdown).toContain("<\u200Btg-button");
		expect(markdown).toContain("<\u200B/tg-button>");
		expect(markdown).toContain("`<\u200Btg-button-row>`");
		expect(markdown).not.toMatch(/<\/?tg-button/i);
		await runtime.waitForIdle();
	});

	it("links an account with a one-time code and rejects reuse and expiry", async () => {
		const userId = 7101;
		await link(userId);
		const account = await db
			.selectFrom("channel_accounts")
			.selectAll()
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirst();
		expect(account).toMatchObject({ user_id: aliceId, platform: "telegram" });

		// A used code cannot link a second account.
		const code = await channels.createLinkCode(aliceId);
		fake.text(7201, `/link ${code.code}`);
		await fake.waitForSent((call) => plainText(call).includes("Linked."));
		fake.text(7301, `/link ${code.code}`);
		await fake.waitForSent((call) => plainText(call).includes("invalid, expired or already used"));

		// An expired code is refused too.
		const expired = await channels.createLinkCode(aliceId);
		await db
			.updateTable("channel_link_codes")
			.set({ expires_at: new Date(Date.now() - 1000).toISOString() })
			.where("code_hash", "=", (await import("../src/auth/token-hash.ts")).hashToken(expired.code))
			.execute();
		fake.text(7401, `/link ${expired.code}`);
		await fake.waitForSent((call) => plainText(call).includes("invalid, expired or already used"));

		// Unlink from the chat.
		fake.text(7101, "/unlink");
		await fake.waitForSent((call) => plainText(call).includes("Unlinked."));
		expect(
			await db.selectFrom("channel_accounts").select("id").where("platform_user_id", "=", "7101").executeTakeFirst(),
		).toBeUndefined();
	});

	it("a new link code invalidates the previous unused one", async () => {
		const first = await channels.createLinkCode(aliceId);
		const second = await channels.createLinkCode(aliceId);
		const unused = await db
			.selectFrom("channel_link_codes")
			.select("id")
			.where("user_id", "=", aliceId)
			.where("used_at", "is", null)
			.execute();
		expect(unused).toHaveLength(1);

		const before = fake.calls.length;
		fake.text(7601, `/link ${first.code}`);
		await fake.waitForSent(
			(call) => fake.calls.indexOf(call) >= before && plainText(call).includes("invalid, expired or already used"),
		);
		fake.text(7601, `/link ${second.code}`);
		await fake.waitForSent((call) => fake.calls.indexOf(call) >= before && plainText(call).includes("Linked."));
	});

	it("limits repeated wrong link codes from one chat account", async () => {
		const account = 210001;
		const before = fake.calls.length;
		const invalid = () =>
			fake.calls.slice(before).filter((call) => plainText(call).includes("invalid, expired or already used")).length;
		for (let attempt = 0; attempt < 10; attempt++) fake.text(account, `/link WRONG${attempt}`);
		await fake.waitForSent(() => invalid() >= 10);

		// The eleventh attempt is refused even with a valid code.
		const blockedAt = fake.calls.length;
		const code = await channels.createLinkCode(aliceId);
		fake.text(account, `/link ${code.code}`);
		await fake.waitForSent(
			(call) => fake.calls.indexOf(call) >= blockedAt && plainText(call).includes("invalid, expired or already used"),
		);

		// Another chat account is not limited by this one's failures.
		const other = await channels.createLinkCode(aliceId);
		const linkedAt = fake.calls.length;
		fake.text(210002, `/link ${other.code}`);
		await fake.waitForSent((call) => fake.calls.indexOf(call) >= linkedAt && plainText(call).includes("Linked."));
	});

	it("clears the default notification account when that account is unlinked", async () => {
		const userId = 7251;
		await link(userId);
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirstOrThrow();
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: account.id });
		fake.text(userId, "/unlink");
		await fake.waitForSent((call) => plainText(call).includes("Unlinked."));
		expect((await getUserSettings(db, aliceId)).defaultChannelAccountId).toBeNull();
	});

	it("answers an unlinked account once and ignores a group", async () => {
		const before = fake.sentCalls().length;
		fake.text(7501, "hello");
		await fake.waitForSent((call) => plainText(call).includes("open Settings in the WebUI"));
		const afterFirst = fake.sentCalls().length;
		fake.text(7501, "hello again");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(fake.sentCalls().length).toBe(afterFirst);

		fake.inject({
			message: {
				message_id: 9001,
				date: Math.floor(Date.now() / 1000),
				chat: { id: -100123, type: "group", title: "A group" },
				from: { id: 7502, is_bot: false, first_name: "Groupie" },
				text: "hello group",
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(fake.sentCalls().length).toBe(afterFirst);
		expect(afterFirst - before).toBeGreaterThan(0);
	});

	it("never fetches a file from an unlinked account or a group", async () => {
		const getFiles = fake.callsOf("getFile").length;
		const downloads = fake.callsOf("fileDownload").length;
		fake.addFile("unlinked-doc", { bytes: new Uint8Array([1, 2, 3]), name: "a.txt", mediaType: "text/plain" });
		fake.addFile("group-doc", { bytes: new Uint8Array([4, 5, 6]), name: "b.txt", mediaType: "text/plain" });
		fake.document(7511, "unlinked-doc", "a.txt");
		fake.photo(7511, "unlinked-doc");
		fake.inject({
			message: {
				message_id: 9002,
				date: Math.floor(Date.now() / 1000),
				chat: { id: -100124, type: "supergroup", title: "Another group" },
				from: { id: 7512, is_bot: false, first_name: "Groupie" },
				document: { file_id: "group-doc", file_unique_id: "u-group-doc", file_name: "b.txt", file_size: 3 },
			},
		});
		await fake.waitForSent((call) => plainText(call).includes("open Settings in the WebUI"));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(fake.callsOf("getFile").length).toBe(getFiles);
		expect(fake.callsOf("fileDownload").length).toBe(downloads);
	});

	it("uses the private chat binding for topic messages and commands while ignoring topic buttons", async () => {
		const userId = 7601;
		await link(userId);
		const main = await chatSession(userId);
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const other = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });

		faux.setResponses([fauxAssistantMessage("answer to a topic message")]);
		fake.text(userId, "message from a topic", { topicId: 11 });
		await fake.waitForSent((call) => plainText(call).includes("answer to a topic message"));
		await runtime.waitForIdle();
		const entries = await runtime.entriesPage(main.sessionId, undefined, 20);
		const inputs = entries.entries.filter((entry) => entry.kind === "crh.user_input");
		expect(inputs.at(-1)?.model?.[0]).toMatchObject({
			role: "user",
			content: expect.arrayContaining([{ type: "text", text: "message from a topic" }]),
		});

		fake.text(userId, "/new", { topicId: 11 });
		const lastUpdate = fake.callback(userId, `switch:${other.id}`, { topicId: 11 });
		await until(async () => {
			const row = await db.selectFrom("channels").select("cursor").where("name", "=", "testbot").executeTakeFirst();
			return Number(row?.cursor) >= lastUpdate;
		});
		const rows = await db.selectFrom("channel_threads").selectAll().where("chat_id", "=", String(userId)).execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.id).toBe(main.id);
		expect(rows[0]?.session_id).toBeNull();
		expect(rows[0]?.draft).toBeTruthy();
		expect(fake.sentCalls().every((call) => String(call.body.chat_id) === String(userId))).toBe(true);
		expect(fake.sentCalls().some((call) => call.body.message_thread_id !== undefined)).toBe(false);
	});

	it("replays history in full: the assistant's Markdown and a user's text literally", async () => {
		const userId = 7620;
		await link(userId);
		const prompt = "show *markdown* [here](https://example.test) & <b>tags</b>\nsecond **line**";
		const heading = "# Results";
		const list = "- first\n- second";
		const code = "```ts\nconst answer = 42;\n```";
		const body = Array.from({ length: 600 }, (_, index) => `Paragraph ${index}: ${"x".repeat(50)}`).join("\n\n");
		const long = `${heading}\n\n${list}\n\n${code}\n\n${body}\n\nEND-OF-HISTORY`;
		faux.setResponses([fauxAssistantMessage(long)]);
		fake.text(userId, prompt);
		await fake.waitForSent((call) => plainText(call).includes("Paragraph 0:"));
		await fake.waitForSent((call) => plainText(call).includes("END-OF-HISTORY"));
		await runtime.waitForIdle();
		const first = await threadFor(userId);
		if (!first) throw new Error("no thread");
		await newSession(userId);
		fake.calls.length = 0;
		fake.text(userId, "/sessions");
		const listMessage = await fake.waitForSent((call) => plainText(call).includes("Switch this chat to a session"));
		const button = buttonsOf(listMessage).find((candidate) => candidate.callback_data === `switch:${first.session_id}`);
		if (!button) throw new Error("no switch button");
		fake.callback(userId, button.callback_data, {});
		await fake.waitForSent((call) => plainText(call).includes("END-OF-HISTORY"));
		const replay = fake.sentCalls();
		const userIndex = replay.findIndex((call) => sentText(call).startsWith("**You**"));
		expect(userIndex).toBeGreaterThanOrEqual(0);
		const user = replay[userIndex];
		if (!user) throw new Error("no replayed user message");
		// A user's Markdown is escaped, so it cannot format anything; its lines stay lines.
		expect(sentText(user)).toContain("\\*markdown\\*");
		expect(sentText(user)).toContain("\\[here\\]");
		expect(sentText(user)).toContain("&amp;");
		expect(sentText(user)).toContain("&lt;b\\>tags&lt;/b\\>");
		expect(sentText(user)).not.toContain("*markdown*");
		expect(sentText(user)).not.toContain("<b>");
		expect(sentText(user)).toContain("\\*\\*line\\*\\*");
		expect(markdownEscapesToText(sentText(user))).toBe(`**You**\n\n${prompt.replace("\n", "\n\n")}`);
		// The assistant's message is its Markdown as written, split only by the adapter's length limit.
		const assistant = replay.slice(userIndex + 1).map((call) => sentText(call));
		expect(assistant.length).toBeGreaterThanOrEqual(2);
		expect(assistant[0]?.startsWith("**Assistant**")).toBe(true);
		for (const chunk of assistant) expect(chunk.length).toBeLessThanOrEqual(32_768);
		const replayed = assistant.join("\n");
		expect(replayed).toContain(`${heading}\n\n${list}\n\n${code}`);
		expect(replayed).toContain("END-OF-HISTORY");
		expect(replayed).not.toContain("…");
		expect(replayed).not.toContain("https://crh.example/sessions/");
	});

	it("pages /sessions five at a time and edits the list message on a page press", async () => {
		const userId = 9001;
		const pager = await createUser(db, { username: "pager", kind: "member", password: "password-123" });
		const cookie = await login(app, "pager", "password-123");
		await linkAs(cookie, userId, "Linked.");
		const owner = { sessionId: "test", userId: pager.id, username: "pager", kind: "member" as const };
		const sessions: string[] = [];
		for (let index = 1; index <= 12; index++) {
			const session = await runtime.createSession(owner, {
				title: `paged ${index}`,
				model: model(),
				rulePreset: "yolo",
			});
			sessions.push(session.id);
		}

		fake.text(userId, "/sessions");
		const first = await fake.waitForSent((call) => plainText(call).includes("page 1 of 3"));
		const firstButtons = buttonsOf(first);
		expect(firstButtons.filter((button) => button.callback_data.startsWith("switch:"))).toHaveLength(5);
		expect(firstButtons.filter((button) => button.text.includes("Previous"))).toHaveLength(0);
		expect(firstButtons.find((button) => button.text === "Next ›")?.callback_data).toBe("sessions:2");

		const second = await pressPage(userId, "sessions:2");
		expect(second.body.message_id).toBe(7777);
		expect(plainText(second)).toContain("page 2 of 3");
		const secondButtons = buttonsOf(second);
		expect(secondButtons.some((button) => button.text === "‹ Previous")).toBe(true);
		expect(secondButtons.some((button) => button.text === "Next ›")).toBe(true);

		const last = await pressPage(userId, "sessions:3");
		expect(last.body.message_id).toBe(7777);
		expect(plainText(last)).toContain("page 3 of 3");
		const lastButtons = buttonsOf(last);
		expect(lastButtons.filter((button) => button.callback_data.startsWith("switch:"))).toHaveLength(2);
		expect(lastButtons.some((button) => button.text === "‹ Previous")).toBe(true);
		expect(lastButtons.some((button) => button.text === "Next ›")).toBe(false);

		// A page past the end is clamped to the last page.
		const clamped = await pressPage(userId, "sessions:9");
		expect(plainText(clamped)).toContain("page 3 of 3");

		// Five or fewer sessions have no page row and no page in the text.
		await db.updateTable("sessions").set({ status: "archived" }).where("id", "in", sessions.slice(0, 10)).execute();
		const beforeSecondList = fake.calls.length;
		fake.text(userId, "/sessions");
		const small = await fake.waitForSent(
			(call) =>
				fake.calls.indexOf(call) >= beforeSecondList && plainText(call).startsWith("Switch this chat to a session"),
		);
		const smallButtons = buttonsOf(small);
		expect(smallButtons.filter((button) => button.callback_data.startsWith("switch:"))).toHaveLength(2);
		expect(smallButtons.some((button) => button.callback_data.startsWith("sessions:"))).toBe(false);
		expect(plainText(small)).not.toContain("page 2");
		expect(plainText(small)).toContain("Send /sessions and a number to choose.");

		// With no sessions left, a stale page button edits the message to say so.
		await db.updateTable("sessions").set({ status: "archived" }).where("owner_user_id", "=", pager.id).execute();
		const empty = await pressPage(userId, "sessions:1");
		expect(empty.body.message_id).toBe(7777);
		expect(plainText(empty)).toContain("You have no sessions yet");
	});

	it("keeps one private chat binding when starting a new session", async () => {
		const userId = 7701;
		await link(userId);
		faux.setResponses([fauxAssistantMessage("plain answer")]);
		fake.text(userId, "plain hello");
		await fake.waitForSent((call) => plainText(call).includes("plain answer"));
		const first = await threadFor(userId);
		expect(first?.id).toBeDefined();
		await newSession(userId);
		const draft = await rawThreadFor(userId);
		expect(draft?.session_id).toBeNull();
		expect(draft?.id).toBe(first?.id);
		faux.setResponses([fauxAssistantMessage("second plain answer")]);
		fake.text(userId, "plain second");
		await fake.waitForSent((call) => plainText(call).includes("second plain answer"));
		await runtime.waitForIdle();
		const rows = await db.selectFrom("channel_threads").selectAll().where("chat_id", "=", String(userId)).execute();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.session_id).not.toBe(first?.session_id);
		expect(rows[0]?.id).toBe(first?.id);
	});

	it("sends each assistant text piece as its own message and shows a progress draft", async () => {
		const userId = 7801;
		await settle();
		await link(userId);
		faux.setResponses([
			fauxAssistantMessage([fauxText("checking the cluster"), fauxToolCall("subagent_list", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("all done"),
		]);
		fake.text(userId, "please check");
		await fake.waitForSent((call) => plainText(call).includes("checking the cluster"));
		await fake.waitForSent((call) => plainText(call).includes("all done"));
		const checking = fake.sentCalls().filter((call) => plainText(call).includes("checking the cluster"));
		const done = fake.sentCalls().filter((call) => plainText(call).includes("all done"));
		expect(checking).toHaveLength(1);
		expect(done).toHaveLength(1);
		expect(fake.callsOf("sendMessageDraft").length).toBeGreaterThan(0);
		await waitIdle();
	});

	it("stores an inbound photo in the user's library as a chat attachment", async () => {
		const userId = 7901;
		await settle();
		await link(userId);
		fake.addFile("photo-1", {
			bytes: Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
				"base64",
			),
			name: "photo.png",
			mediaType: "image/png",
		});
		faux.setResponses([fauxAssistantMessage("nice photo")]);
		fake.photo(userId, "photo-1", { caption: "look at this", topicId: 11 });
		await fake.waitForSent((call) => plainText(call).includes("nice photo"));
		await waitIdle();
		const file = await db
			.selectFrom("library_files")
			.selectAll()
			.where("path", "like", "attachments/%")
			.executeTakeFirst();
		expect(file).toBeDefined();
		const session = await db
			.selectFrom("sessions")
			.select("id")
			.where("owner_user_id", "=", aliceId)
			.orderBy("created_at", "desc")
			.executeTakeFirst();
		expect(session).toBeDefined();
		expect(file?.media_type).toBe("image/png");
		const entries = await runtime.entriesPage(session?.id ?? "", undefined, 20);
		const input = entries.entries.find((entry) => entry.kind === "crh.user_input");
		expect(input?.data).toMatchObject({ attachments: [{ path: file?.path }] });
	});

	it("shows a waiting external call, decides it from a button and by command, and only for its owner", async () => {
		const userId = 8001;
		await link(userId);
		const thread = await chatSession(userId);
		await linkAs(adminCookie, 8101, "Linked.");
		const ownedCall = await insertExternalCall(thread.sessionId, "call-owner");
		fake.text(8101, `/approve ${ownedCall}`);
		await fake.waitForSent((call) => plainText(call).includes("No waiting approval"));
		await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", ownedCall).execute();

		const callId = await insertExternalCall(thread.sessionId, "call-button");
		await wakeWait(thread.sessionId);
		const approval = await fake.waitForSent((call) =>
			plainText(call).includes(`Reject with a reason: /reject ${callId} reason`),
		);
		const buttons = (approval.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] })
			.inline_keyboard;
		fake.callback(userId, buttons.flat()[0]?.callback_data ?? "", {});
		// The decided card is deleted, not edited.
		await fake.waitFor("deleteMessage");
		expect(fake.callsOf("editMessageText").some((call) => plainText(call).includes("✅ Approved"))).toBe(false);
		const decided = await db.selectFrom("external_calls").select(["state"]).where("id", "=", callId).executeTakeFirst();
		expect(decided?.state).toBe("running");

		const secondId = await insertExternalCall(thread.sessionId, "call-command");
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${secondId} reason`));
		fake.text(userId, `/approve ${secondId}`);
		await fake.waitForSent((call) => plainText(call).includes("✅ Approved · by alice"));
		const commandDecided = await db
			.selectFrom("external_calls")
			.select(["state"])
			.where("id", "=", secondId)
			.executeTakeFirst();
		expect(commandDecided?.state).toBe("running");

		const thirdId = await insertExternalCall(thread.sessionId, "call-reject");
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${thirdId} reason`));
		fake.text(userId, `/reject ${thirdId} not needed`);
		await fake.waitForSent((call) => plainText(call).includes("❌ Rejected · by alice: not needed"));
		const rejected = await db
			.selectFrom("external_calls")
			.select(["state", "approval"])
			.where("id", "=", thirdId)
			.executeTakeFirst();
		expect(rejected?.state).toBe("rejected");
		expect(rejected?.approval).toContain("not needed");
		// The call's own event has the WebUI route's shape, plus where the decision came from.
		await audit.flush();
		const callEvents = await db
			.selectFrom("audit_events")
			.select("detail")
			.where("action", "=", "external_call.approval")
			.where("target_id", "=", thirdId)
			.execute();
		expect(callEvents).toHaveLength(1);
		expect(JSON.parse(callEvents[0]?.detail ?? "{}")).toMatchObject({
			decision: "reject",
			extension: "test",
			tool: "echo",
			reason: "not needed",
			via: "telegram",
		});

		// Decided elsewhere (the WebUI): the chat message is deleted.
		const elsewhereId = await insertExternalCall(thread.sessionId, "call-elsewhere");
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${elsewhereId} reason`));
		const deletesBefore = fake.callsOf("deleteMessage").length;
		await decideExternalCall(db, elsewhereId, {
			decision: "approved",
			by: { type: "user", id: aliceId, onBehalfOfUserId: aliceId },
			at: new Date().toISOString(),
		});
		await channels.refreshWaits(thread.sessionId);
		await fake.waitFor("deleteMessage", () => fake.callsOf("deleteMessage").length > deletesBefore);
	});

	it("rejects only the current tree's waits when a chat message interrupts it", async () => {
		const userId = 8301;
		await link(userId);
		const thread = await chatSession(userId);
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirstOrThrow();
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: account.id });
		const tokenId = await insertApiToken("interrupt-other", aliceId);
		const unrelatedId = "call-message-other";
		await insertOrphanTask(unrelatedId, tokenId);
		channels.presence.forget(aliceId);
		await channels.refreshAllWaits();
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${unrelatedId} reason`));

		const currentId = "call-message-wins";
		const { promise: held, resolve: release } = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		const { promise: started, resolve: start } = Promise.withResolvers<void>();
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		try {
			faux.setResponses([
				() => {
					start();
					return held;
				},
				fauxAssistantMessage("on it"),
			]);
			await runtime.submit(thread.sessionId, alice, "start", "message-wins-start");
			await started;
			const queued = await runtime.submit(thread.sessionId, alice, "queued first", "message-wins-queued");
			// The runtime endpoint sees this wait even before a card is sent or the session row is refreshed.
			await insertApprovalTask(thread.sessionId, currentId);
			const insert = await call(app, `/api/sessions/${thread.sessionId}/messages/${queued}/insert-now`, {
				method: "POST",
				cookie: aliceCookie,
				body: {},
			});
			expect(insert.status).toBe(409);
			expect(await insert.json()).toMatchObject({ error: expect.stringContaining("approval or a signature") });

			fake.text(userId, "forget that");
			await until(
				async () =>
					(await db.selectFrom("tasks").select("state").where("id", "=", currentId).executeTakeFirst())?.state ===
					"rejected",
			);
			const rejected = await db.selectFrom("tasks").select("approval").where("id", "=", currentId).executeTakeFirst();
			expect(JSON.parse(rejected?.approval ?? "{}").decision?.reason).toBeUndefined();
			const unrelated = await db.selectFrom("tasks").select("state").where("id", "=", unrelatedId).executeTakeFirst();
			expect(unrelated?.state).toBe("awaiting_approval");

			release(fauxAssistantMessage([fauxToolCall("list_nodes", {})], { stopReason: "toolUse" }));
			await fake.waitForSent((call) => plainText(call).includes("on it"));
			await runtime.waitForIdle();
			const { entries } = await runtime.entriesPage(thread.sessionId, undefined, 50);
			const inputs = entries.filter((entry) => entry.kind === "crh.user_input");
			expect(inputs).toHaveLength(4);
			expect(inputs.at(-1)?.data).toMatchObject({ turnStart: false });
		} finally {
			release(fauxAssistantMessage("released"));
			await db.updateTable("tasks").set({ state: "rejected" }).where("id", "=", unrelatedId).execute();
			await patchUserSettings(db, aliceId, { defaultChannelAccountId: null });
		}
	});

	it("refuses a chat message while the session waits for a budget decision", async () => {
		const userId = 8302;
		await link(userId);
		const thread = await chatSession(userId);
		await db
			.updateTable("sessions")
			.set({ state: "awaiting", waiting_kind: "quota" })
			.where("id", "=", thread.sessionId)
			.execute();
		const before = await db
			.selectFrom("sessions")
			.select("last_submission_id")
			.where("id", "=", thread.sessionId)
			.executeTakeFirst();
		fake.text(userId, "are you there?");
		await fake.waitForSent((call) => plainText(call).includes("cannot join it"));
		const after = await db
			.selectFrom("sessions")
			.select("last_submission_id")
			.where("id", "=", thread.sessionId)
			.executeTakeFirst();
		expect(after?.last_submission_id).toBe(before?.last_submission_id ?? null);
	});

	it("ends the approval card before sending the signature card of the same task", async () => {
		const userId = 8041;
		await link(userId);
		const thread = await chatSession(userId);
		const taskId = "approval-then-signature";
		await insertApprovalTask(thread.sessionId, taskId);
		await wakeWait(thread.sessionId);
		const approval = await fake.waitForSent((call) => plainText(call).includes(`/reject ${taskId} reason`));
		expect(plainText(approval)).toContain("Approval needed");
		const deletesBefore = fake.callsOf("deleteMessage").length;

		// The owner decides in the WebUI (the same path the route takes).
		const decided = await cluster.decide(
			taskId,
			{
				decision: "approved",
				by: { type: "user", id: aliceId, onBehalfOfUserId: aliceId },
				at: new Date().toISOString(),
			},
			{ handlerType: "user" },
		);
		expect(decided).toBe("node_deleted");
		// The approved task waits for its signature next, as a privileged dispatch leaves it.
		await db
			.updateTable("tasks")
			.set({ state: "awaiting_authorization", handler_type: "user", handler_session_id: null })
			.where("id", "=", taskId)
			.execute();
		await channels.refreshWaits(thread.sessionId);

		// The approval card is gone before the signature card of the same task is sent.
		await fake.waitFor("deleteMessage", () => fake.callsOf("deleteMessage").length > deletesBefore);
		const signature = await fake.waitForSent((call) => plainText(call).includes("Signature needed"));
		expect(plainText(signature)).toContain(`/reject ${taskId}`);
		const row = await db.selectFrom("tasks").select("state").where("id", "=", taskId).executeTakeFirst();
		expect(row?.state).toBe("awaiting_authorization");
	});

	it("settles a decided card once when the command path and a settle sweep overlap", async () => {
		const userId = 8061;
		await link(userId);
		const thread = await chatSession(userId);
		const taskId = "approval-double-settle";
		await insertApprovalTask(thread.sessionId, taskId);
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${taskId} reason`));

		// Hold the sweep inside the read that decides whether the card's wait ended, so the command's own
		// settle can land before the sweep has claimed the card. Only the wait-ending read is held: it
		// selects the authorization columns.
		const executor = db.getExecutor() as unknown as {
			executeQuery: (query: { sql: string }, options?: unknown) => Promise<unknown>;
		};
		const actual = executor.executeQuery.bind(executor);
		let reachedRead!: () => void;
		const read = new Promise<void>((resolve) => {
			reachedRead = resolve;
		});
		let releaseRead!: () => void;
		const released = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		let armed = true;
		executor.executeQuery = async (query, options) => {
			// Held before the read: the row must be decided by the time the sweep sees it.
			if (armed && query.sql.includes('from "tasks"') && query.sql.includes('"authorization"')) {
				armed = false;
				reachedRead();
				await released;
			}
			return actual(query, options);
		};
		try {
			const sweep = channels.refreshWaits(thread.sessionId);
			await read;
			// The command decides the task and settles the card itself while the sweep holds the wait read.
			fake.text(userId, `/approve ${taskId}`);
			await until(async () => {
				const row = await db.selectFrom("tasks").select("state").where("id", "=", taskId).executeTakeFirst();
				return row?.state !== "awaiting_approval";
			});
			releaseRead();
			await sweep;
		} finally {
			executor.executeQuery = actual;
		}

		// The card ends once: the command's result message, and no second one from a settling sweep that
		// read the wait as still open.
		await waitForMessage("✅ Approved · by alice");
		await new Promise((resolve) => setTimeout(resolve, 500));
		const results = fake.sentCalls().filter((call) => plainText(call).includes("✅ Approved · by alice"));
		expect(results).toHaveLength(1);
	});

	it("runs one more wait sync when a state change lands during a sync, so a new approval still reaches chat", async () => {
		const userId = 8051;
		await link(userId);
		const thread = await chatSession(userId);
		// The first sync reads its waits, then blocks sending the signature message.
		const hold = fake.holdNextSend();
		await insertSignatureTask(thread.sessionId, "sync-sign-a");
		const firstSync = channels.refreshWaits(thread.sessionId);
		await hold.held;

		// A state change arrives while that sync is in flight: the approval did not exist when it read its waits.
		const approvalId = await insertExternalCall(thread.sessionId, "sync-call-b");
		const secondSync = channels.refreshWaits(thread.sessionId);
		hold.release();
		await Promise.all([firstSync, secondSync]);

		// The change was not lost: the reconciler ran one more pass, which read and sent the new approval.
		const sent = await fake.waitForSent((call) => plainText(call).includes(`/reject ${approvalId} reason`));
		expect(plainText(sent)).toContain(approvalId);
	});

	it("sends a signature wait as a WebUI link and handles quota commands", async () => {
		const userId = 8201;
		await link(userId);
		const thread = await chatSession(userId);
		await insertSignatureTask(thread.sessionId, "sign-task");
		await wakeWait(thread.sessionId);
		const linkMessage = await fake.waitForSent((call) => plainText(call).includes("Signature needed"));
		expect(plainText(linkMessage)).toContain("Nodes: node-x");
		expect(plainText(linkMessage)).toContain("Sign in the WebUI: https://crh.example/approvals/tasks/sign-task");
		expect(plainText(linkMessage)).not.toContain("/approve");
		expect(plainText(linkMessage)).toContain("Reject with a reason: /reject sign-task reason");

		await db
			.updateTable("sessions")
			.set({
				quota_tokens: -1,
				state: "awaiting",
				waiting_kind: "quota",
				waiting_level_id: thread.sessionId,
				waiting_handler_id: null,
				state_changed_at: new Date().toISOString(),
			})
			.where("id", "=", thread.sessionId)
			.execute();
		await channels.refreshWaits(thread.sessionId);
		const quotaCard = await fake.waitForSent((call) => plainText(call).includes("Token quota used up"));
		expect(plainText(quotaCard)).not.toContain('Session "');

		fake.text(userId, "/quota add 100");
		await fake.waitForSent((call) => plainText(call).includes("Added 100 tokens"));
		const root = await db
			.selectFrom("sessions")
			.select("quota_tokens")
			.where("id", "=", thread.sessionId)
			.executeTakeFirst();
		expect(Number(root?.quota_tokens)).toBeGreaterThan(0);
		// The chat decision is audited in the same shape as the WebUI route's.
		const granted = await db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "quota.granted")
			.where("target_id", "=", thread.sessionId)
			.execute();
		expect(granted).toHaveLength(1);
		expect(granted[0]).toMatchObject({ actor_type: "user", actor_id: aliceId, target_type: "session" });
		expect(JSON.parse(granted[0]?.detail ?? "{}")).toMatchObject({
			level: thread.sessionId,
			sessions: [thread.sessionId],
			tokens: 100,
			channel: "testbot",
			via: "telegram",
		});

		// A second session: /quota stop ends the turn.
		fake.text(userId, "/new");
		await fake.waitForSent((call) => plainText(call).startsWith("New session draft:"));
		// A draft has no session to stop or report a quota for.
		fake.text(userId, "/quota");
		await fake.waitForSent((call) => plainText(call).includes("no running session"));
		faux.setResponses([fauxAssistantMessage("second session ready")]);
		fake.text(userId, "second session");
		await waitForMessage("Started a new session.", 2);
		await fake.waitForSent((call) => plainText(call).includes("second session ready"));
		const next = await threadFor(userId);
		await runtime.waitForIdle();
		await db
			.updateTable("sessions")
			.set({
				quota_tokens: -1,
				state: "awaiting",
				waiting_kind: "quota",
				waiting_level_id: next?.session_id ?? "",
				waiting_handler_id: null,
				state_changed_at: new Date().toISOString(),
			})
			.where("id", "=", next?.session_id ?? "")
			.execute();
		await channels.refreshWaits(next?.session_id ?? "");
		await waitForMessage("Token quota used up", 2);
		fake.text(userId, "/quota stop");
		await fake.waitForSent((call) => plainText(call).includes("Ended the turn."));
		const stopped = await db
			.selectFrom("sessions")
			.select("state")
			.where("id", "=", next?.session_id ?? "")
			.executeTakeFirst();
		expect(stopped?.state).toBe("idle");
		const denied = await db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "quota.denied")
			.where("target_id", "=", next?.session_id ?? "")
			.execute();
		expect(denied).toHaveLength(1);
		expect(denied[0]).toMatchObject({ actor_type: "user", actor_id: aliceId, target_type: "session" });
		expect(JSON.parse(denied[0]?.detail ?? "{}")).toMatchObject({
			level: next?.session_id,
			sessions: [next?.session_id],
			channel: "testbot",
			via: "telegram",
		});
	});

	it("rejects an authorization wait by command with a reason, and never approves one", async () => {
		const userId = 8211;
		await link(userId);
		const thread = await chatSession(userId);
		const taskId = "sign-reject-command";
		await insertSignatureTask(thread.sessionId, taskId);
		await wakeWait(thread.sessionId);
		const card = await fake.waitForSent((call) => plainText(call).includes("Signature needed"));
		expect(plainText(card)).toContain("Sign in the WebUI: https://crh.example/approvals/tasks/sign-reject-command");
		expect(plainText(card)).toContain("/reject sign-reject-command");
		const markup = (card.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
		expect(markup.flat().map((button) => button.callback_data)).toContain(`ap:t:${taskId}:r`);
		expect(markup.flat().map((button) => button.callback_data)).not.toContain(`ap:t:${taskId}:a`);

		fake.text(userId, `/reject ${taskId} not now`);
		await fake.waitForSent((call) => plainText(call).includes("❌ Rejected · by alice: not now"));
		const rejected = await db
			.selectFrom("tasks")
			.select(["state", "error_code", "error_message"])
			.where("id", "=", taskId)
			.executeTakeFirst();
		expect(rejected).toMatchObject({
			state: "rejected",
			error_code: "authorization_declined",
			error_message: "not now",
		});
		const events = await db
			.selectFrom("audit_events")
			.select(["action", "target_id", "detail"])
			.where("action", "=", "channel.approval")
			.where("target_id", "=", taskId)
			.orderBy("seq", "desc")
			.execute();
		expect(events[0]).toMatchObject({ action: "channel.approval", target_id: taskId });
		expect(JSON.parse(events[0]?.detail ?? "{}")).toMatchObject({ decision: "rejected", approval_kind: "task" });

		// `/approve` is not a way to answer a signature wait: it asks for a real approval id and leaves it waiting.
		const approveId = "sign-approve-refused";
		await insertSignatureTask(thread.sessionId, approveId);
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${approveId}`));
		fake.text(userId, `/approve ${approveId}`);
		await fake.waitForSent(
			(call) =>
				String(call.body.chat_id) === String(userId) &&
				plainText(call).includes("No waiting approval with that id is yours to decide."),
		);
		const waiting = await db.selectFrom("tasks").select("state").where("id", "=", approveId).executeTakeFirst();
		expect(waiting?.state).toBe("awaiting_authorization");
		fake.text(userId, "/approve");
		await fake.waitForSent(
			(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("Use /approve <id>."),
		);
	});

	it("rejects the only authorization wait in the chat when /reject leaves the id out", async () => {
		const userId = 8212;
		await link(userId);
		const thread = await chatSession(userId);
		const taskId = "sign-reject-reason-only";
		await insertSignatureTask(thread.sessionId, taskId);
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${taskId}`));
		fake.text(userId, "/reject too risky");
		await fake.waitForSent(
			(call) =>
				String(call.body.chat_id) === String(userId) && plainText(call).includes("❌ Rejected · by alice: too risky"),
		);
		const rejected = await db
			.selectFrom("tasks")
			.select(["state", "error_code", "error_message"])
			.where("id", "=", taskId)
			.executeTakeFirst();
		expect(rejected).toMatchObject({
			state: "rejected",
			error_code: "authorization_declined",
			error_message: "too risky",
		});
	});

	it("rejects a task group's signature wait from its card button, and never approves one", async () => {
		const userId = 8213;
		await link(userId);
		const thread = await chatSession(userId);
		const groupId = "sign-group-reject";
		const taskId = "sign-group-reject-member";
		// A partly dispatched group is `running` while its remaining member still waits for a signature.
		await insertSignatureGroup(thread.sessionId, groupId, taskId, "running");
		await wakeWait(thread.sessionId);
		const card = await fake.waitForSent((call) => plainText(call).includes(`/reject ${groupId}`));
		expect(plainText(card)).toContain("Signature needed");
		const markup = (card.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
		const reject = markup.flat().find((button) => button.callback_data === `ap:g:${groupId}:r`);
		if (!reject) throw new Error("missing group reject button");
		expect(markup.flat().map((button) => button.callback_data)).not.toContain(`ap:g:${groupId}:a`);

		const deletesBefore = fake.callsOf("deleteMessage").length;
		fake.callback(userId, reject.callback_data, {});
		await fake.waitFor("deleteMessage", () => fake.callsOf("deleteMessage").length > deletesBefore);
		const rejectedGroup = await db
			.selectFrom("task_groups")
			.select("state")
			.where("id", "=", groupId)
			.executeTakeFirst();
		expect(rejectedGroup?.state).toBe("rejected");
		const rejectedMember = await db
			.selectFrom("tasks")
			.select(["state", "error_code"])
			.where("id", "=", taskId)
			.executeTakeFirst();
		expect(rejectedMember).toMatchObject({ state: "rejected", error_code: "authorization_declined" });

		// `/approve` does not target a group signature wait either.
		const approveGroup = "sign-group-approve";
		const approveTask = "sign-group-approve-member";
		await insertSignatureGroup(thread.sessionId, approveGroup, approveTask);
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${approveGroup}`));
		fake.text(userId, `/approve ${approveGroup}`);
		await fake.waitForSent(
			(call) =>
				String(call.body.chat_id) === String(userId) &&
				plainText(call).includes("No waiting approval with that id is yours to decide."),
		);
		const stillWaiting = await db
			.selectFrom("task_groups")
			.select("state")
			.where("id", "=", approveGroup)
			.executeTakeFirst();
		expect(stillWaiting?.state).toBe("awaiting_authorization");
	});

	it("edits a tracked signature card when the recorded options change", async () => {
		const userId = 8214;
		await link(userId);
		const thread = await chatSession(userId);
		const taskId = "sign-options-refresh";
		await insertSignatureTask(thread.sessionId, taskId);
		await wakeWait(thread.sessionId);
		const card = await fake.waitForSent((call) => plainText(call).includes("Signature needed"));
		const before = (card.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;

		const row = await db.selectFrom("tasks").select("authorization").where("id", "=", taskId).executeTakeFirstOrThrow();
		const record = JSON.parse(row.authorization ?? "{}") as { options: unknown[] };
		record.options = [{ kind: "local_window", nodeId: "node-y", nodeName: "node-edge" }];
		await db
			.updateTable("tasks")
			.set({ authorization: JSON.stringify(record), rev: 2 })
			.where("id", "=", taskId)
			.execute();
		await channels.refreshWaits(thread.sessionId);
		const edited = await fake.waitFor("editMessageText", (call) =>
			plainText(call).includes("Run sudo crha approve --for 30m on node-edge"),
		);
		expect(plainText(edited)).toContain("Signature needed");
		expect(plainText(edited)).toContain(`/reject ${taskId}`);
		const after = (edited.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
		expect(after.flat().map((button) => button.callback_data)).toEqual(
			before.flat().map((button) => button.callback_data),
		);
	});

	it("ends a signature card with how the wait really ended, not with the earlier approval", async () => {
		const userId = 8215;
		await link(userId);
		const thread = await chatSession(userId);
		const approval = JSON.stringify({
			evaluation: { result: "require-approval", levels: [] },
			decision: { decision: "approved", by: { type: "user", id: aliceId }, at: new Date().toISOString() },
		});
		const ending = async (taskId: string, set: Record<string, unknown>, text: string) => {
			await insertSignatureTask(thread.sessionId, taskId);
			await db.updateTable("tasks").set({ approval }).where("id", "=", taskId).execute();
			await wakeWait(thread.sessionId);
			await fake.waitForSent((call) => plainText(call).includes(`/reject ${taskId}`));
			await db.updateTable("tasks").set(set).where("id", "=", taskId).execute();
			fake.failNextDeleteMessageIn(userId);
			await channels.refreshWaits(thread.sessionId);
			const edited = await fake.waitFor(
				"editMessageText",
				(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes(text),
			);
			expect(plainText(edited)).toContain("Signature needed");
			expect(plainText(edited)).not.toContain("Approved");
		};
		// Rejected in the WebUI by its owner, with the reason.
		await ending(
			"sign-ending-rejected",
			{ state: "rejected", error_code: "authorization_declined", error_message: "not today" },
			"❌ Rejected · by alice: not today",
		);
		// The node refused and nothing else could authorize it: not the owner's rejection.
		await ending(
			"sign-ending-refused",
			{
				state: "rejected",
				error_code: "authorization_rejected",
				error_message: "step 7: deny rule matched; no one on this node can authorize this command",
			},
			"❌ Not authorized: step 7: deny rule matched",
		);
		// The wait ran out.
		await ending(
			"sign-ending-expired",
			{ state: "expired", error_code: "authorization_wait_expired", error_message: "no signature arrived" },
			"Expired",
		);
		// The owner signed and the task was sent.
		await ending(
			"sign-ending-authorized",
			{
				state: "running",
				authorization: JSON.stringify({
					options: [],
					crhsRejected: null,
					rejectedBefore: null,
					dispatchedPath: "user",
					payloadId: "sign-payload",
					attempt: 1,
					trustDigest: null,
					lastRejection: null,
					updatedAt: new Date().toISOString(),
				}),
			},
			"✅ Authorized",
		);
	});

	it("ends a group's signature card from the members that waited, not one that ran before", async () => {
		const userId = 8217;
		await link(userId);
		const thread = await chatSession(userId);
		const groupId = "sign-ending-group";
		// One member already ran before the wait; the other waits for its signature.
		await insertSignatureGroup(thread.sessionId, groupId, "sign-ending-ran", "running");
		await db
			.updateTable("tasks")
			.set({
				state: "exited",
				exit_code: 0,
				authorization: JSON.stringify({
					options: [],
					crhsRejected: null,
					rejectedBefore: null,
					dispatchedPath: "crhs",
					payloadId: "earlier",
					attempt: 1,
					trustDigest: null,
					lastRejection: null,
					updatedAt: new Date().toISOString(),
				}),
			})
			.where("id", "=", "sign-ending-ran")
			.execute();
		await insertSignatureTask(thread.sessionId, "sign-ending-waits", groupId);
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${groupId}`));

		// The waiting member runs out of time: the card says so, not "Authorized".
		await db
			.updateTable("tasks")
			.set({ state: "expired", error_code: "authorization_wait_expired", error_message: "no signature arrived" })
			.where("id", "=", "sign-ending-waits")
			.execute();
		fake.failNextDeleteMessageIn(userId);
		await channels.refreshWaits(thread.sessionId);
		const edited = await fake.waitFor(
			"editMessageText",
			(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("Expired"),
		);
		expect(plainText(edited)).not.toContain("Authorized");
	});

	it("sends no signature card while the authorization is still being prepared", async () => {
		const userId = 8216;
		await link(userId);
		const thread = await chatSession(userId);
		const taskId = "sign-preparing";
		await insertSignatureTask(thread.sessionId, taskId);
		const row = await db.selectFrom("tasks").select("authorization").where("id", "=", taskId).executeTakeFirstOrThrow();
		const prepared = row.authorization;
		await db
			.updateTable("tasks")
			.set({ authorization: JSON.stringify({ ...JSON.parse(prepared ?? "{}"), options: [] }) })
			.where("id", "=", taskId)
			.execute();
		await wakeWait(thread.sessionId);
		await channels.refreshWaits(thread.sessionId);
		expect(fake.calls.some((call) => plainText(call).includes(`/reject ${taskId}`))).toBe(false);

		// Its options are written: the card follows.
		await db.updateTable("tasks").set({ authorization: prepared, rev: 2 }).where("id", "=", taskId).execute();
		await channels.refreshWaits(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${taskId}`));
	});

	it("records the WebUI only when a user message is submitted there", async () => {
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const session = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });
		// Opening the session and reading its history do not record where a message came from.
		expect((await call(app, `/api/sessions/${session.id}`, { cookie: aliceCookie })).status).toBe(200);
		expect((await call(app, `/api/sessions/${session.id}/entries`, { cookie: aliceCookie })).status).toBe(200);
		expect(await lastUsed(session.id)).toBeNull();
		expect(channels.presence.online(aliceId)).toBe(true);

		// Deciding an approval in the WebUI is not a message either.
		const callId = await insertExternalCall(session.id, "call-web-source");
		const decided = await call(app, `/api/external-calls/${callId}/approval`, {
			method: "POST",
			cookie: aliceCookie,
			body: { decision: "approve" },
		});
		expect(decided.status).toBe(200);
		expect(await lastUsed(session.id)).toBeNull();

		// A WebUI message records the WebUI.
		faux.setResponses([fauxAssistantMessage("web answer")]);
		const sent = await call(app, `/api/sessions/${session.id}/messages`, {
			method: "POST",
			cookie: aliceCookie,
			body: { text: "from the WebUI", requestId: "web-message-source" },
		});
		expect(sent.status).toBe(202);
		await settle();
		expect(await lastUsed(session.id)).toBe("web");

		// Stopping a running turn does not change it.
		await runtime.configure(session.id, { model: slowModel() });
		try {
			slowFaux.setResponses([fauxAssistantMessage("slow web answer")]);
			const running = await call(app, `/api/sessions/${session.id}/messages`, {
				method: "POST",
				cookie: aliceCookie,
				body: { text: "a slow message", requestId: "web-message-slow" },
			});
			expect(running.status).toBe(202);
			const aborted = await call(app, `/api/sessions/${session.id}/abort`, {
				method: "POST",
				cookie: aliceCookie,
				body: {},
			});
			expect(aborted.status).toBe(200);
			expect(await lastUsed(session.id)).toBe("web");
		} finally {
			await runtime.waitForIdle();
			await runtime.configure(session.id, { model: model() });
		}

		// Creating a session with its first message records it too.
		faux.setResponses([fauxAssistantMessage("created answer")]);
		const created = await call(app, "/api/sessions", {
			method: "POST",
			cookie: aliceCookie,
			body: {
				requestId: "web-create-source",
				model: model(),
				rulePreset: "yolo",
				message: "the first message",
			},
		});
		expect(created.status).toBe(201);
		const createdId = ((await created.json()) as { session: { id: string } }).session.id;
		await settle();
		expect(await lastUsed(createdId)).toBe("web");
		channels.presence.forget(aliceId);
	});

	it("records a shared user's message as the WebUI source", async () => {
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const session = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });
		await db.updateTable("sessions").set({ last_used_from: "thread-before" }).where("id", "=", session.id).execute();
		await shareSession(db, {
			sessionId: session.id,
			granteeType: "user",
			granteeId: adminId,
			access: "chat",
			createdBy: aliceId,
		});
		faux.setResponses([fauxAssistantMessage("shared answer")]);
		const sent = await call(app, `/api/sessions/${session.id}/messages`, {
			method: "POST",
			cookie: adminCookie,
			body: { text: "from a shared user", requestId: "shared-web-source" },
		});
		expect(sent.status).toBe(202);
		await settle();
		expect(await lastUsed(session.id)).toBe("web");
	});

	it("records a chat message as the source and leaves it alone for /sessions, /new and switching", async () => {
		const userId = 8701;
		await link(userId);
		faux.setResponses([fauxAssistantMessage("the first answer")]);
		fake.text(userId, "the first message");
		await fake.waitForSent((call) => plainText(call).includes("the first answer"));
		const first = await threadFor(userId);
		if (!first) throw new Error("no thread");
		expect(await lastUsed(first.session_id)).toBe(first.id);

		// Listing sessions does not change it.
		fake.text(userId, "/sessions");
		await fake.waitForSent((call) => plainText(call).includes("Switch this chat to a session"));
		expect(await lastUsed(first.session_id)).toBe(first.id);

		// A draft replaces the thread but starts no session and records no source.
		await newSession(userId);
		expect((await rawThreadFor(userId))?.session_id).toBeNull();

		// Attaching the first session again discards the draft and does not change its source.
		fake.text(userId, "/sessions");
		await waitForMessage("Switch this chat to a session", 2);
		const list = fake
			.sentCalls()
			.filter((call) => plainText(call).includes("Switch this chat to a session"))
			.at(-1);
		if (!list) throw new Error("no sessions list");
		const buttons = (list.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] })
			.inline_keyboard;
		const old = buttons.flat().find((button) => button.callback_data === `switch:${first.session_id}`);
		expect(old).toBeDefined();
		fake.callback(userId, old?.callback_data ?? "", {});
		await fake.waitForSent((call) => plainText(call).includes("**You**\n\nthe first message"));
		expect(await lastUsed(first.session_id)).toBe(first.id);
	});

	it("marks a session read for its owner once its final answer reached their chat", async () => {
		const userId = 8702;
		await link(userId);
		faux.setResponses([fauxAssistantMessage("an answer read in chat")]);
		fake.text(userId, "a question from chat");
		await fake.waitForSent((call) => plainText(call).includes("an answer read in chat"));
		await runtime.waitForIdle();
		const thread = await threadFor(userId);
		if (!thread?.session_id) throw new Error("no thread");
		const sessionId = thread.session_id;
		const readState = () =>
			db
				.selectFrom("sessions")
				.select(["reply_at", "owner_read_at"])
				.where("id", "=", sessionId)
				.executeTakeFirstOrThrow();
		// The run's end records the reply; the read mark lands after it whichever comes first.
		await until(async () => {
			const row = await readState();
			return row.reply_at !== null && row.owner_read_at !== null && row.owner_read_at >= row.reply_at;
		});

		// A reply to a WebUI message is not sent to the chat while the WebUI is online, and stays unread.
		faux.setResponses([fauxAssistantMessage("an answer for the WebUI")]);
		const before = (await readState()).reply_at;
		const sent = await call(app, `/api/sessions/${sessionId}/messages`, {
			method: "POST",
			cookie: aliceCookie,
			body: { text: "from the WebUI", requestId: "web-message-unread" },
		});
		expect(sent.status).toBe(202);
		await settle();
		await until(async () => (await readState()).reply_at !== before);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const row = await readState();
		expect(fake.sentCalls().some((sentCall) => plainText(sentCall).includes("an answer for the WebUI"))).toBe(false);
		expect(row.owner_read_at !== null && row.reply_at !== null && row.owner_read_at < row.reply_at).toBe(true);

		// Offline, the next answer goes to the default notification account, and that counts as read too.
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirstOrThrow();
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: account.id, showProgress: false });
		try {
			// Submitted as the WebUI would, without a request that would mark the owner online again.
			channels.presence.forget(aliceId);
			faux.setResponses([fauxAssistantMessage("an answer as a notification")]);
			const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
			await runtime.submit(sessionId, alice, "from the WebUI, then away", "web-message-notified", {
				lastUsedFrom: "web",
			});
			await fake.waitForSent((sentCall) => plainText(sentCall).includes("an answer as a notification"));
			await until(async () => {
				const next = await readState();
				return (
					next.reply_at !== null &&
					next.reply_at !== row.reply_at &&
					next.owner_read_at !== null &&
					next.owner_read_at >= next.reply_at
				);
			});
		} finally {
			await patchUserSettings(db, aliceId, { defaultChannelAccountId: null, showProgress: true });
			channels.presence.touch(aliceId);
		}
	});

	it("leaves a session unread when an approval card reaches the chat", async () => {
		const userId = 8703;
		await link(userId);
		const thread = await chatSession(userId);
		const readState = () =>
			db
				.selectFrom("sessions")
				.select(["reply_at", "owner_read_at"])
				.where("id", "=", thread.sessionId)
				.executeTakeFirstOrThrow();
		await until(async () => (await readState()).owner_read_at !== null);
		const before = await readState();

		const callId = await insertExternalCall(thread.sessionId, "call-stays-unread");
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${callId} reason`));
		// The run stops to wait: the runtime's state write records the reply and reports the change.
		await setSessionState(db, thread.sessionId, "awaiting", { kind: "approval", levelId: null });
		await channels.refreshWaits(thread.sessionId);
		await until(async () => (await readState()).reply_at !== before.reply_at);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const row = await readState();
		expect(row.owner_read_at).toBe(before.owner_read_at);
		expect(row.reply_at !== null && row.owner_read_at !== null && row.reply_at > row.owner_read_at).toBe(true);
		await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", callId).execute();
	});

	it("records no source for a scheduled message", async () => {
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const session = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });
		await db.updateTable("sessions").set({ last_used_from: "web" }).where("id", "=", session.id).execute();
		faux.setResponses([fauxAssistantMessage("scheduled answer")]);
		await runtime.submitAsSchedule(session.id, "schedule-source", "a scheduled prompt", "schedule-source-1");
		await settle();
		expect(await lastUsed(session.id)).toBeNull();
	});

	it("routes notifications to the thread, the default channel, or nowhere while the WebUI is online", async () => {
		const userId = 8301;
		await link(userId);
		const thread = await chatSession(userId);

		// Last used from the thread: the approval goes there.
		const inThread = await insertExternalCall(thread.sessionId, "call-thread");
		await wakeWait(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${inThread} reason`));
		await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", inThread).execute();

		// A session never used from the chat, with the account as the default notification channel.
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const plain = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirst();
		await patchUserSettings(db, aliceId, {
			defaultChannelAccountId: account?.id ?? null,
			showProgress: false,
		});
		channels.presence.touch(aliceId);
		await db.updateTable("sessions").set({ state: "running" }).where("id", "=", plain.id).execute();
		const onlineCall = await insertExternalCall(plain.id, "call-online");
		await wakeWait(plain.id);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(fake.sentCalls().some((call) => plainText(call).includes(`/reject ${onlineCall} reason`))).toBe(false);
		await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", onlineCall).execute();

		// Offline: the card goes to the default channel's private chat.
		channels.presence.forget(aliceId);
		const offlineCall = await insertExternalCall(plain.id, "call-offline");
		await wakeWait(plain.id);
		const sent = await fake.waitForSent((call) => plainText(call).includes(`/reject ${offlineCall} reason`));
		expect(fake.callsOf("createForumTopic")).toHaveLength(0);
		expect(sent.body.chat_id).toBe(String(userId));
		expect(sent.body.message_thread_id).toBeUndefined();
		expect(plainText(sent)).toContain("Source: Session ");
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: null, showProgress: true });
	});

	it("clears progress on switch while the previous session still pushes its reply", async () => {
		const userId = 8521;
		await link(userId);
		const previous = await chatSession(userId);
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const next = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirstOrThrow();
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: account.id, showProgress: true });
		channels.presence.forget(aliceId);
		let release = (): void => {};
		const paused = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			await channels.sessionEventsSettled(previous.sessionId);
			const before = fake.calls.length;
			faux.setResponses([
				async () => {
					await paused;
					return fauxAssistantMessage([fauxToolCall("subagent_list", {})], { stopReason: "toolUse" });
				},
				fauxAssistantMessage("previous session's final reply"),
			]);
			fake.text(userId, "continue after I switch");
			const draft = await fake.waitFor("sendMessageDraft", (call) => fake.calls.indexOf(call) >= before);
			fake.callback(userId, `switch:${next.id}`);
			const switched = await fake.waitForSent((call) => plainText(call).includes("Switched to"));
			expect((await threadFor(userId))?.session_id).toBe(next.id);
			fake.stopGeneration(userId, { draftId: Number(draft.body.draft_id) });
			release();
			const reply = await fake.waitForSent((call) => plainText(call).includes("previous session's final reply"));
			expect(String(reply.body.chat_id)).toBe(String(userId));
			await settle();
			await channels.sessionEventsSettled(previous.sessionId);
			const afterSwitch = fake.calls.slice(fake.calls.indexOf(switched) + 1);
			expect(afterSwitch.some((call) => call.method === "sendMessageDraft")).toBe(false);
			expect(afterSwitch.some((call) => plainText(call).includes("This is the session"))).toBe(false);
			expect(afterSwitch.some((call) => plainText(call) === "Stopped.")).toBe(false);
		} finally {
			release();
			await settle();
			await patchUserSettings(db, aliceId, { defaultChannelAccountId: null, showProgress: true });
		}
	});

	it("routes a session away from a chat relinked to another user", async () => {
		const userId = 8501;
		const fallbackId = 8502;
		await link(userId);
		const thread = await chatSession(userId);
		await link(fallbackId);
		const fallback = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(fallbackId))
			.executeTakeFirstOrThrow();
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: fallback.id, showProgress: false });
		channels.presence.forget(aliceId);
		try {
			// The chat is no longer alice's: unlink it and link it to the administrator.
			fake.text(userId, "/unlink");
			await fake.waitForSent((call) => plainText(call).includes("Unlinked."));
			await linkAs(adminCookie, userId, "Linked.");

			// The session's last thread is that chat, but its account now belongs to someone else: route as WebUI.
			const callId = await insertExternalCall(thread.sessionId, "call-relinked");
			await wakeWait(thread.sessionId);
			const sent = await fake.waitForSent((call) => plainText(call).includes(`/reject ${callId} reason`));
			expect(sent.body.chat_id).toBe(String(fallbackId));
			expect(
				fake
					.sentCalls()
					.some((call) => call.body.chat_id === String(userId) && plainText(call).includes(`/reject ${callId} reason`)),
			).toBe(false);
		} finally {
			await patchUserSettings(db, aliceId, { defaultChannelAccountId: null, showProgress: true });
		}
	});

	it("stops the running turn when the draft's stop control is pressed", async () => {
		const userId = 8601;
		await link(userId);
		const thread = await chatSession(userId);
		await runtime.configure(thread.sessionId, {
			model: { provider: slowFaux.provider.id, modelId: slowFaux.getModel().id },
		});
		try {
			const before = fake.callsOf("sendMessageDraft").length;
			slowFaux.setResponses([fauxAssistantMessage("slow answer")]);
			fake.text(userId, "take your time");
			const drafts = await fake.waitForCount("sendMessageDraft", before + 1);
			const draftId = Number(drafts[before]?.body.draft_id);
			// Telegram's update carries the draft id as a string, though crhs sent a number.
			fake.stopGeneration(userId, { draftId: String(draftId) });
			await fake.waitForSent((call) => plainText(call) === "Stopped.");
			const deadline = Date.now() + 5_000;
			let state: string | undefined;
			while (Date.now() < deadline) {
				state = (await db.selectFrom("sessions").select("state").where("id", "=", thread.sessionId).executeTakeFirst())
					?.state;
				if (state === "idle") break;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(state).toBe("idle");
			await audit.flush();
			const events = await db
				.selectFrom("audit_events")
				.select("detail")
				.where("action", "=", "session.stop")
				.where("target_id", "=", thread.sessionId)
				.execute();
			expect(JSON.parse(events.at(-1)?.detail ?? "{}")).toMatchObject({
				source: "channel_draft_stop",
				channel: "testbot",
				via: "telegram",
			});
		} finally {
			await runtime.configure(thread.sessionId, { model: model() });
		}
	});

	it("honors a Telegram draft stop already in flight when the manager shuts down", async () => {
		const userId = 8603;
		await link(userId);
		const { sessionId } = await chatSession(userId);
		await runtime.configure(sessionId, { model: slowModel() });
		const shutdown = Promise.withResolvers<void>();
		const original = ChannelSessionWatcher.prototype.onGenerationStopped;
		const handler = vi.spyOn(ChannelSessionWatcher.prototype, "onGenerationStopped").mockImplementationOnce(function (
			this: ChannelSessionWatcher,
			row,
			stop,
		) {
			// Start shutdown at the handler's first await, while it is looking up the chat thread.
			const pending = original.call(this, row, stop);
			shutdown.resolve(channels.stop());
			return pending;
		});
		try {
			const before = fake.calls.length;
			slowFaux.setResponses([fauxAssistantMessage("slow ".repeat(200))]);
			fake.text(userId, "keep going");
			const draft = await fake.waitFor(
				"sendMessageDraft",
				(call) => fake.calls.indexOf(call) >= before && Number(call.body.chat_id) === userId,
			);
			const updateId = fake.stopGeneration(userId, { draftId: Number(draft.body.draft_id) });
			await shutdown.promise;
			const row = await db
				.selectFrom("channels")
				.select("cursor")
				.where("name", "=", "testbot")
				.executeTakeFirstOrThrow();
			expect(Number(row.cursor)).toBe(updateId);
			await audit.flush();
			const event = await db
				.selectFrom("audit_events")
				.select("detail")
				.where("action", "=", "session.stop")
				.where("target_id", "=", sessionId)
				.executeTakeFirstOrThrow();
			expect(JSON.parse(event.detail ?? "{}")).toMatchObject({ source: "channel_draft_stop" });
		} finally {
			handler.mockRestore();
			await channels.stop();
			await runtime.abort(sessionId);
			await runtime.waitForIdle();
			await runtime.configure(sessionId, { model: model() });
			await startChannels("https://crh.example");
		}
	});

	it("ignores a stop for a stale or unknown draft and keeps the run going", async () => {
		const userId = 8611;
		await link(userId);
		const thread = await chatSession(userId);
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		let release!: () => void;
		const hanging = new Promise<never>((_resolve, reject) => {
			release = () => reject(new Error("the run was stopped"));
		});
		try {
			const before = fake.callsOf("sendMessageDraft").length;
			faux.setResponses([
				(_context: unknown, options?: { signal?: AbortSignal }) => {
					options?.signal?.addEventListener("abort", release, { once: true });
					return hanging;
				},
			]);
			fake.text(userId, "keep going");
			const drafts = await fake.waitForCount("sendMessageDraft", before + 1);
			const draftId = Number(drafts[before]?.body.draft_id);
			// Telegram Desktop keeps old drafts for hours: an unknown id must not abort this turn.
			fake.stopGeneration(userId, { draftId: draftId + 1 });
			await new Promise((resolve) => setTimeout(resolve, 300));
			const state = (
				await db.selectFrom("sessions").select("state").where("id", "=", thread.sessionId).executeTakeFirst()
			)?.state;
			expect(state).toBe("running");
			const startedAt = drafts[before]?.at ?? "";
			expect(fake.sentCalls().some((call) => plainText(call) === "Stopped." && call.at > startedAt)).toBe(false);
			// The live draft still stops it, and the reply is the /stop one.
			fake.stopGeneration(userId, { draftId });
			await fake.waitForSent((call) => plainText(call) === "Stopped.");
		} finally {
			await runtime.abort(thread.sessionId, alice).catch(() => {});
			await runtime.waitForIdle();
		}
	});

	it("ignores a stop control from an account not linked to the session owner", async () => {
		const userId = 8602;
		await link(userId);
		const thread = await chatSession(userId);
		await runtime.configure(thread.sessionId, { model: slowModel() });
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		try {
			const before = fake.callsOf("sendMessageDraft").length;
			slowFaux.setResponses([fauxAssistantMessage("slow ".repeat(200))]);
			fake.text(userId, "hold on");
			const drafts = await fake.waitForCount("sendMessageDraft", before + 1);
			// Relink the chat to the administrator, then press the draft's stop control from that account.
			fake.text(userId, "/unlink");
			await fake.waitForSent((call) => plainText(call).includes("Unlinked."));
			await linkAs(adminCookie, userId, "Linked.");
			fake.stopGeneration(userId, { draftId: Number(drafts[before]?.body.draft_id) });
			await new Promise((resolve) => setTimeout(resolve, 1_000));
			const state = (
				await db.selectFrom("sessions").select("state").where("id", "=", thread.sessionId).executeTakeFirst()
			)?.state;
			expect(state).toBe("running");
		} finally {
			await runtime.abort(thread.sessionId, alice);
			await runtime.waitForIdle();
			await runtime.configure(thread.sessionId, { model: model() });
		}
	});

	it("shows no approval card while Auto Review is still judging a call", async () => {
		const userId = 8002;
		await link(userId);
		const thread = await chatSession(userId);
		const callId = await insertExternalCall(thread.sessionId, "call-reviewing");
		const evaluation = { result: "require-approval", levels: [] };
		await db
			.updateTable("external_calls")
			.set({
				approval: JSON.stringify({
					evaluation,
					review: { status: "pending", startedAt: new Date().toISOString() },
				}),
			})
			.where("id", "=", callId)
			.execute();
		await wakeWait(thread.sessionId);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(fake.sentCalls().some((call) => plainText(call).includes(`/reject ${callId} reason`))).toBe(false);
		// Escalation makes it a user-facing wait, and the card goes out with the same refresh.
		await db
			.updateTable("external_calls")
			.set({
				approval: JSON.stringify({
					evaluation,
					review: { decision: "escalate", risk: "high", reason: "judge it", model: "test/model" },
				}),
			})
			.where("id", "=", callId)
			.execute();
		await channels.refreshWaits(thread.sessionId);
		await fake.waitForSent((call) => plainText(call).includes(`/reject ${callId} reason`));
		await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", callId).execute();
	});

	it("sends a delivered file as a WebUI link", async () => {
		const userId = 8401;
		await link(userId);
		const library = await findUserLibrary(db, aliceId);
		if (!library) throw new Error("alice has no library");
		const upload = beginLibraryUpload(db, backend, {
			library: library.row,
			path: "docs/a.txt",
			overwrite: false,
			rename: false,
			createdBy: aliceId,
		});
		await upload.write(Buffer.from("hello"));
		await upload.finish();
		await upload.commit();
		const thread = await chatSession(userId);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("copy_file", {
						source: { library: "user:alice", path: "docs/a.txt" },
						destination: { user_interface: true },
					}),
				],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("delivered"),
		]);
		fake.text(userId, "deliver it");
		await fake.waitForSent((call) => plainText(call).includes("delivered"));
		const delivery = await fake.waitForSent((call) => plainText(call).includes("File offered: a.txt"));
		// A download link (not the library browser, which would open the path as a directory), naming the library by id.
		expect(plainText(delivery)).toContain(
			`https://crh.example/download?libraryId=${library.row.id}&library=user%3Aalice&path=docs%2Fa.txt`,
		);
		expect(thread.sessionId).toBeDefined();
		expect(fake.callsOf("sendMessageDraft").length).toBeGreaterThan(0);
		// A delivery goes out after the run, so no draft follows it.
		await settle();
		expect(
			fake.callsOf("sendMessageDraft").filter((call) => fake.calls.indexOf(call) > fake.calls.indexOf(delivery)),
		).toHaveLength(0);

		// Without a public URL the raw path is shown; its Markdown characters still have to be escaped.
		await channels.stop();
		await startChannels(null);
		try {
			const rawPath = "docs/a_b*c.txt";
			const rawUpload = beginLibraryUpload(db, backend, {
				library: library.row,
				path: rawPath,
				overwrite: false,
				rename: false,
				createdBy: aliceId,
			});
			await rawUpload.write(Buffer.from("raw"));
			await rawUpload.finish();
			await rawUpload.commit();
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("copy_file", {
							source: { library: "user:alice", path: rawPath },
							destination: { user_interface: true },
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("raw delivered"),
			]);
			fake.calls.length = 0;
			fake.text(userId, "deliver the raw path");
			await fake.waitForSent((call) => plainText(call).includes("raw delivered"));
			const rawDelivery = await fake.waitForSent((call) => plainText(call).includes("File offered: a_b*c.txt"));
			expect(sentText(rawDelivery)).toContain("docs/a\\_b\\*c\\.txt");
			expect(markdownEscapesToText(sentText(rawDelivery))).toContain(rawPath);
		} finally {
			await channels.stop();
			await startChannels("https://crh.example");
		}
	});

	it("drops the progress draft while waiting and starts a new one when the run goes on", async () => {
		const userId = 8801;
		await settle();
		await link(userId);
		const thread = await chatSession(userId);
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// The model answer stays gated, so the run is still going while the waits are set up and settled.
		faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("after the wait");
			},
		]);
		try {
			const before = fake.calls.length;
			fake.text(userId, "keep the draft");
			const first = await fake.waitFor("sendMessageDraft", (call) => fake.calls.indexOf(call) >= before);
			const firstId = first.body.draft_id;

			// A direct command reply clears the draft too; it is shown again at once while no wait is active.
			fake.text(userId, "/quota");
			const quota = await fake.waitForSent((call) => plainText(call).includes("no token quota"));
			await fake.waitFor("sendMessageDraft", (call) => fake.calls.indexOf(call) > fake.calls.indexOf(quota));

			// The approval request clears the chat's draft; it is not shown again or kept alive.
			const callId = await insertExternalCall(thread.sessionId, "call-draft-approval");
			await wakeWait(thread.sessionId);
			const approval = await fake.waitForSent((call) => plainText(call).includes(`/reject ${callId} reason`));
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(
				fake.callsOf("sendMessageDraft").filter((call) => fake.calls.indexOf(call) > fake.calls.indexOf(approval)),
			).toHaveLength(0);

			// A signature wait behaves the same.
			await insertSignatureTask(thread.sessionId, "sign-draft");
			await wakeWait(thread.sessionId);
			const signature = await fake.waitForSent((call) => plainText(call).includes("Signature needed"));
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(
				fake.callsOf("sendMessageDraft").filter((call) => fake.calls.indexOf(call) > fake.calls.indexOf(signature)),
			).toHaveLength(0);

			// Deciding both waits ends them; the next progress update starts a new draft with a new id.
			await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", callId).execute();
			await db.updateTable("tasks").set({ state: "rejected" }).where("id", "=", "sign-draft").execute();
			await channels.refreshWaits(thread.sessionId);
			release();
			const resumed = await fake.waitFor(
				"sendMessageDraft",
				(call) => fake.calls.indexOf(call) > fake.calls.indexOf(signature) && call.body.draft_id !== firstId,
			);
			expect(String(resumed.body.text)).not.toContain("Waiting for");
			await fake.waitForSent((call) => plainText(call).includes("after the wait"));
		} finally {
			release();
			await runtime.abort(thread.sessionId, alice).catch(() => {});
			await runtime.waitForIdle();
		}
	});

	it("starts a new draft after a mid-turn text but keeps the id across status changes", async () => {
		const userId = 8901;
		await settle();
		await link(userId);
		await chatSession(userId);
		let release = (): void => {};
		const paused = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			fauxAssistantMessage([fauxText("checking first"), fauxToolCall("subagent_list", {})], { stopReason: "toolUse" }),
			async () => {
				await paused;
				return fauxAssistantMessage("the final answer");
			},
		]);
		const before = fake.calls.length;
		fake.text(userId, "say two pieces");
		const working = await fake.waitFor("sendMessageDraft", (call) => fake.calls.indexOf(call) >= before);
		const thinking = await fake.waitFor(
			"sendMessageDraft",
			(call) => fake.calls.indexOf(call) > fake.calls.indexOf(working) && plainText(call).includes("Thinking"),
		);
		// A status change without a real message updates the same draft.
		expect(thinking.body.draft_id).toBe(working.body.draft_id);
		const midway = await fake.waitForSent(
			(call) => fake.calls.indexOf(call) >= before && plainText(call).includes("checking first"),
		);
		// The text message ended the draft; it is shown again as a new preview while the run goes on.
		const draft = await fake.waitFor(
			"sendMessageDraft",
			(call) => fake.calls.indexOf(call) > fake.calls.indexOf(midway) && call.body.draft_id !== working.body.draft_id,
		);
		expect(String(draft.body.text).length).toBeGreaterThan(0);
		const running = await fake.waitFor(
			"sendMessageDraft",
			(call) => fake.calls.indexOf(call) > fake.calls.indexOf(draft) && plainText(call).includes("Running"),
		);
		// A status change after the real message still updates the same new draft.
		expect(running.body.draft_id).toBe(draft.body.draft_id);
		release();
		const final = await fake.waitForSent((call) => plainText(call).includes("the final answer"));
		await settle();
		// The final text cleared the draft for good: the turn is over, so nothing is shown after it.
		expect(
			fake.callsOf("sendMessageDraft").filter((call) => fake.calls.indexOf(call) > fake.calls.indexOf(final)),
		).toHaveLength(0);
	});

	it("keeps a shown draft alive while the run is blocked and stops after it ends", async () => {
		const userId = 8902;
		await settle();
		await link(userId);
		await chatSession(userId);
		let release = (): void => {};
		const paused = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			async () => {
				await paused;
				return fauxAssistantMessage("kept alive");
			},
		]);
		const before = fake.calls.length;
		fake.text(userId, "wait a while");
		const first = await fake.waitFor("sendMessageDraft", (call) => fake.calls.indexOf(call) >= before);
		// Nothing changes while the model is gated, so the next draft is the keep-alive: same id and text.
		const kept = await fake.waitFor(
			"sendMessageDraft",
			(call) =>
				fake.calls.indexOf(call) > fake.calls.indexOf(first) &&
				call.body.draft_id === first.body.draft_id &&
				call.body.text === first.body.text,
		);
		expect(kept.body.draft_id).toBe(first.body.draft_id);
		release();
		await fake.waitForSent((call) => plainText(call).includes("kept alive"));
		await settle();
		const sent = fake.callsOf("sendMessageDraft").length;
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(fake.callsOf("sendMessageDraft").length).toBe(sent);
	});

	it("keeps drafting while Auto Review runs and stops when it escalates", async () => {
		const userId = 8903;
		await settle();
		await link(userId);
		const thread = await chatSession(userId);
		let release = (): void => {};
		const paused = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			async () => {
				await paused;
				return fauxAssistantMessage("review kept drafting");
			},
		]);
		try {
			const before = fake.calls.length;
			fake.text(userId, "review this while I wait");
			const first = await fake.waitFor("sendMessageDraft", (call) => fake.calls.indexOf(call) >= before);
			const callId = await insertExternalCall(thread.sessionId, "call-draft-review");
			const evaluation = { result: "require-approval", levels: [] };
			await db
				.updateTable("external_calls")
				.set({
					approval: JSON.stringify({
						evaluation,
						review: { status: "pending", startedAt: new Date().toISOString() },
					}),
				})
				.where("id", "=", callId)
				.execute();
			await wakeWait(thread.sessionId);
			// Reviewing is running: the keep-alive still renews the same draft.
			const kept = await fake.waitFor(
				"sendMessageDraft",
				(call) => fake.calls.indexOf(call) > fake.calls.indexOf(first) && call.body.draft_id === first.body.draft_id,
			);
			expect(kept.body.draft_id).toBe(first.body.draft_id);
			// Escalation is a wait: the draft goes and is not renewed.
			await db
				.updateTable("external_calls")
				.set({
					approval: JSON.stringify({
						evaluation,
						review: { decision: "escalate", risk: "high", reason: "judge it", model: "test/model" },
					}),
				})
				.where("id", "=", callId)
				.execute();
			await channels.refreshWaits(thread.sessionId);
			await fake.waitForSent((call) => plainText(call).includes(`/reject ${callId} reason`));
			const sent = fake.callsOf("sendMessageDraft").length;
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(fake.callsOf("sendMessageDraft").length).toBe(sent);
		} finally {
			release();
			await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", "call-draft-review").execute();
			await channels.refreshWaits(thread.sessionId);
		}
	});

	it("keeps the handled update id across a restart and backs off on a rejected token", async () => {
		const userId = 8501;
		await link(userId);
		faux.setResponses([fauxAssistantMessage("restart answer")]);
		fake.text(userId, "restart hello");
		await fake.waitForSent((call) => plainText(call).includes("restart answer"));
		const count = fake.sentCalls().filter((call) => String(call.body.chat_id) === String(userId)).length;
		const row = await db.selectFrom("channels").select("cursor").where("name", "=", "testbot").executeTakeFirst();
		expect(Number(row?.cursor)).toBeGreaterThan(0);
		await channels.stop();
		channels = new ChannelManager({
			db,
			masterKey,
			runtime,
			models,
			cluster,
			taskGroups,
			audit,
			libraryBackend: backend,
			publicUrl: "https://crh.example",
			telegramApiRoot: fake.apiRoot,
			fetch: fake.fetch,
			pollTimeoutSeconds: 1,
			backoffBaseMs: 20,
			backoffMaxMs: 100,
			unlinkedReplyLimit: 5,
		});
		await channels.start();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(fake.sentCalls().filter((call) => String(call.body.chat_id) === String(userId)).length).toBe(count);

		const admin = { sessionId: "test", userId: adminId, username: "admin", kind: "admin" as const };
		const bad = await channels.saveChannel(admin, "badbot", {
			kind: "telegram",
			token: "bad-token",
		});
		expect(bad.name).toBe("badbot");
		const deadline = Date.now() + 2_000;
		while (
			(channels.status("badbot").lastError === null || channels.status("badbot").nextAttemptAt === null) &&
			Date.now() < deadline
		) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(channels.status("badbot").lastError).not.toBeNull();
		expect(channels.status("badbot").nextAttemptAt).not.toBeNull();
		fake.calls.length = 0;
		await channels.saveChannel(admin, "badbot", { token: fake.token });
		await fake.waitFor("getMe");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(channels.status("badbot").lastError).toBeNull();
		// Leave no second bot polling the same fake server: it would consume later tests' updates.
		await channels.deleteChannel(admin, "badbot");
	});

	/** A `call` job over an external call row, for the completion-notice tests. */
	async function insertCallJob(sessionId: string, callKey: string): Promise<{ jobId: string; callId: string }> {
		const callId = externalCallId(callKey);
		const now = new Date().toISOString();
		await db
			.insertInto("external_calls")
			.values({
				id: callId,
				org_id: orgId,
				actor_type: "session",
				actor_id: sessionId,
				on_behalf_of_user_id: aliceId,
				extension_name: "fake",
				tool_name: "echo",
				arguments: "{}",
				operation: JSON.stringify({ method: "ext.read", target: "fake/echo" }),
				annotations: null,
				rule_chain: null,
				approval: null,
				pending_input: null,
				root_session_id: null,
				handler_type: null,
				handler_session_id: null,
				state: "running",
				created_at: now,
				finished_at: null,
				source_tool_task: null,
				tool_rev: null,
			})
			.execute();
		const job = await runtime.jobs?.ensure({
			kind: "call",
			callKey,
			actor: { type: "session", id: sessionId, onBehalfOfUserId: aliceId },
			sessionId,
			resourceType: "external_call",
			resourceId: callId,
			action: { type: "extension_tool", extension: "fake", tool: "echo" },
		});
		if (!job) throw new Error("the job service is missing");
		return { jobId: job.id, callId };
	}

	async function settleCallJob(callKey: string, callId: string): Promise<void> {
		await db
			.updateTable("external_calls")
			.set({ state: "succeeded", finished_at: new Date().toISOString() })
			.where("id", "=", callId)
			.execute();
		await runtime.jobs?.callChanged(callKey);
	}

	describe("completion notices in a chat", () => {
		beforeEach(() => {
			fake.calls.length = 0;
		});

		it("sends one notice line per finished job where the session's text goes, without marking it read", async () => {
			const userId = 9311;
			await link(userId);
			faux.setResponses([fauxAssistantMessage([fauxText("first answer")])]);
			fake.text(userId, "hello");
			await fake.waitForSent((call) => plainText(call).includes("first answer"));
			const thread = await threadFor(userId);
			if (!thread) throw new Error("the chat has no session thread");
			const sessionId = thread.session_id;
			// The notice must not mark the session read; a value no run touches makes an unwanted mark visible.
			await db
				.updateTable("sessions")
				.set({ owner_read_at: "2020-01-01T00:00:00.000Z", reply_at: null })
				.where("id", "=", sessionId)
				.execute();

			const callKey = `channel-notice-${newId()}`;
			const { callId } = await insertCallJob(sessionId, callKey);
			// The wake's answer has no text, so nothing but the notice itself is sent.
			faux.setResponses([fauxAssistantMessage([])]);
			const before = fake.calls.length;
			await settleCallJob(callKey, callId);
			const notice = await fake.waitForSent(
				(call) => fake.calls.indexOf(call) >= before && plainText(call).includes("Background job finished:"),
			);
			expect(plainText(notice)).toBe("Background job finished: fake/echo · Done · the agent was woken");
			const sent = fake.calls.slice(before).map(sentText);
			expect(sent.filter((text) => text.includes("Background job finished:"))).toHaveLength(1);
			const row = await db
				.selectFrom("sessions")
				.select("owner_read_at")
				.where("id", "=", sessionId)
				.executeTakeFirstOrThrow();
			expect(row.owner_read_at).toBe("2020-01-01T00:00:00.000Z");
		});

		it("sends no notice line for a scheduled run's session", async () => {
			const userId = 9312;
			await link(userId);
			faux.setResponses([fauxAssistantMessage([fauxText("scheduled-looking")])]);
			fake.text(userId, "hello");
			await fake.waitForSent((call) => plainText(call).includes("scheduled-looking"));
			const thread = await threadFor(userId);
			if (!thread) throw new Error("the chat has no session thread");
			const sessionId = thread.session_id;
			// A scheduled run's latest input came from nowhere, so its text goes nowhere.
			await db.updateTable("sessions").set({ last_used_from: null }).where("id", "=", sessionId).execute();

			const callKey = `channel-scheduled-${newId()}`;
			const { callId } = await insertCallJob(sessionId, callKey);
			faux.setResponses([fauxAssistantMessage([])]);
			const before = fake.calls.length;
			await settleCallJob(callKey, callId);
			// The wake ran server-side (the entry was placed)…
			const deadline = Date.now() + 5000;
			for (;;) {
				const row = await db
					.selectFrom("sessions")
					.select("notice_wakes")
					.where("id", "=", sessionId)
					.executeTakeFirst();
				if (row?.notice_wakes === 1) break;
				if (Date.now() > deadline) throw new Error("timed out waiting for the notice wake");
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			// …but nothing was pushed to the chat.
			await settle();
			expect(
				fake.calls
					.slice(before)
					.map(sentText)
					.some((text) => text.includes("Background job finished:")),
			).toBe(false);
		});
	});

	it("stops every channel and clears drafts when one adapter's stop fails", async () => {
		const admin = { sessionId: "test", userId: adminId, username: "admin", kind: "admin" as const };
		const manager = new ChannelManager({
			db,
			masterKey,
			runtime,
			models,
			cluster,
			taskGroups,
			audit,
			libraryBackend: backend,
			publicUrl: "https://crh.example",
			telegramApiRoot: fake.apiRoot,
			fetch: fake.fetch,
			pollTimeoutSeconds: 1,
			backoffBaseMs: 20,
			backoffMaxMs: 100,
		});
		const firstToken = "111:STOP_A";
		const secondToken = "222:STOP_B";
		fake.allowToken(firstToken);
		fake.allowToken(secondToken);
		const first = await manager.saveChannel(admin, "stop-a", { kind: "telegram", token: firstToken });
		const second = await manager.saveChannel(admin, "stop-b", { kind: "telegram", token: secondToken });
		const stopped: string[] = [];
		const originalStop = TelegramChannel.prototype.stop;
		const spy = vi.spyOn(TelegramChannel.prototype, "stop").mockImplementation(async function (this: TelegramChannel) {
			stopped.push(this.channelId);
			await originalStop.call(this);
			if (this.channelId === first.id) throw new Error("stopping this channel failed");
		});
		try {
			await expect(manager.stop()).resolves.toBeUndefined();
			expect(stopped).toContain(first.id);
			expect(stopped).toContain(second.id);
		} finally {
			spy.mockRestore();
			await manager.deleteChannel(admin, "stop-a").catch(() => {});
			await manager.deleteChannel(admin, "stop-b").catch(() => {});
		}
	});

	it("sends /help as a Markdown list with one command per item", async () => {
		const userId = 9301;
		await link(userId);
		fake.text(userId, "/help");
		const help = await fake.waitForSent((call) => plainText(call).includes("ClusterRightHand commands:"));
		const text = sentText(help);
		expect(text.startsWith("ClusterRightHand commands:\n\n")).toBe(true);
		const items = text.split("\n").filter((line) => line.startsWith("- "));
		expect(items.length).toBeGreaterThanOrEqual(15);
		for (const item of items) expect(item).toMatch(/^- \/[a-z]+/);
		expect(text).toContain("- /model \\[n\\] — choose the session's model by number");
		expect(text).toContain("- /extensions \\[n\\] — turn an extension on or off by number");
		expect(text).toContain("- /approve \\[id\\] — approve a waiting request");
		expect(text).toContain("the only one waiting here when the id is left out");
		expect(text).toContain("- /reject \\[id\\] \\[reason\\] — reject it");
	});

	it("pages /model five at a time and sets the selected model on the session", async () => {
		const userId = 9302;
		await link(userId);
		const thread = await chatSession(userId);
		const available = models.available();
		expect(available.length).toBeGreaterThanOrEqual(12);

		fake.text(userId, "/model");
		const first = await fake.waitForSent((call) => plainText(call).includes("Choose a model (page 1 of"));
		const firstButtons = buttonsOf(first);
		const firstModels = firstButtons.filter((button) => button.callback_data.startsWith("model:"));
		expect(firstModels).toHaveLength(5);
		expect(firstButtons.some((button) => button.text === "‹ Previous")).toBe(false);
		const next = firstButtons.find((button) => button.text === "Next ›");
		expect(next?.callback_data).toMatch(/^modelp:2:[0-9a-f]{8}:[0-9a-f]{8}$/);

		const second = await pressButton(userId, next?.callback_data ?? "");
		expect(second.body.message_id).toBe(7777);
		expect(plainText(second)).toContain("page 2 of");
		const secondButtons = buttonsOf(second);
		expect(secondButtons.filter((button) => button.callback_data.startsWith("model:"))).toHaveLength(5);
		expect(secondButtons.some((button) => button.text === "‹ Previous")).toBe(true);

		// The index names the page it appeared on, never the model id, and stays inside Telegram's callback limit.
		const target = available[6];
		if (!target) throw new Error("no seventh offered model");
		const choice = secondButtons.find((button) => button.callback_data.startsWith("model:2:1:"));
		expect(choice).toBeDefined();
		expect(choice?.callback_data.length).toBeLessThanOrEqual(64);
		expect(choice?.callback_data).not.toContain(target.modelId);

		const confirmed = await pressButton(userId, choice?.callback_data ?? "");
		expect(plainText(confirmed)).toContain("Model set to");
		const session = await runtime.getSession(thread.sessionId);
		expect(session?.model).toMatchObject({ provider: target.provider, modelId: target.modelId });
	});

	it("keeps a draft, writes its changes to the user defaults and starts its first message with them", async () => {
		const userId = 9303;
		await link(userId);
		const sessionsBefore = await db.selectFrom("sessions").select("id").where("owner_user_id", "=", aliceId).execute();
		fake.text(userId, "/new");
		const draftMessage = await fake.waitForSent((call) => plainText(call).startsWith("New session draft:"));
		const text = plainText(draftMessage);
		expect(text).toContain("- Model:");
		expect(text).toContain("- Thinking:");
		expect(text).toContain("- Rules: Ask");
		expect(text).toContain("/model, /think, /rules or /extensions");
		const draftThread = await rawThreadFor(userId);
		expect(draftThread?.session_id).toBeNull();
		const draft = JSON.parse(draftThread?.draft ?? "{}") as {
			model: { provider: string; modelId: string };
			rulePreset: string;
			disabledExtensions: string[];
		};
		expect(draft.rulePreset).toBe("ask");
		expect(draft.disabledExtensions).toEqual([]);
		expect(await db.selectFrom("sessions").select("id").where("owner_user_id", "=", aliceId).execute()).toHaveLength(
			sessionsBefore.length,
		);
		// A draft has no running turn to stop.
		fake.text(userId, "/stop");
		await fake.waitForSent((call) => plainText(call).includes("no running session"));

		// /model picks a page and a slot, and the draft's model becomes the user's default.
		const available = models.available();
		const picked = available[3];
		if (!picked) throw new Error("no fourth offered model");
		fake.text(userId, "/model");
		const list = await fake.waitForSent((call) => plainText(call).includes("Choose a model (page 1 of"));
		const choose = buttonsOf(list).find((button) => button.callback_data.startsWith("model:1:3:"));
		expect(choose).toBeDefined();
		await pressButton(userId, choose?.callback_data ?? "");
		expect((await getUserSettings(db, aliceId)).defaultModel).toMatchObject({
			provider: picked.provider,
			modelId: picked.modelId,
		});

		// /think offers only the levels of that model and also writes the user default.
		fake.text(userId, "/think");
		const thinking = await fake.waitForSent((call) => plainText(call).includes("Thinking level for"));
		const medium = buttonsOf(thinking).find((button) => button.text.replace("✓ ", "") === "medium");
		expect(medium?.callback_data).toMatch(/^think:medium:[0-9a-f]{8}:[0-9a-f]{8}$/);
		const thinkingConfirmed = await pressButton(userId, medium?.callback_data ?? "");
		expect(plainText(thinkingConfirmed)).toContain("Thinking level set to medium.");
		expect((await getUserSettings(db, aliceId)).defaultModel).toMatchObject({
			provider: picked.provider,
			modelId: picked.modelId,
			thinkingLevel: "medium",
		});

		// /rules writes the draft and the user default.
		fake.text(userId, "/rules");
		const rules = await fake.waitForSent((call) => plainText(call).includes("Rule preset:"));
		expect(buttonsOf(rules).find((button) => button.text === "✓ Ask")).toBeDefined();
		const autoReview = buttonsOf(rules).find((button) => button.callback_data.startsWith("rules:auto_review:"));
		const rulesConfirmed = await pressButton(userId, autoReview?.callback_data ?? "");
		expect(plainText(rulesConfirmed)).toContain("Rule preset set to Auto Review.");
		expect((await getUserSettings(db, aliceId)).defaultRulePreset).toBe("auto_review");

		// /extensions changes only the draft; it toggles in place.
		fake.text(userId, "/extensions");
		const extensions = await fake.waitForSent((call) => plainText(call).includes("Extensions (page 1 of"));
		const ext = buttonsOf(extensions).find((button) => button.text === "✓ ext-1");
		expect(ext?.callback_data).toMatch(/^ext:1:\d+:[0-9a-f]{8}:[0-9a-f]{8}$/);
		const toggled = await pressButton(userId, ext?.callback_data ?? "");
		expect(buttonsOf(toggled).some((button) => button.text === "ext-1")).toBe(true);

		const savedDraft = JSON.parse((await rawThreadFor(userId))?.draft ?? "{}") as {
			model: { provider: string; modelId: string; thinkingLevel?: string };
			rulePreset: string;
			disabledExtensions: string[];
		};
		expect(savedDraft.model).toEqual({ provider: picked.provider, modelId: picked.modelId, thinkingLevel: "medium" });
		expect(savedDraft.rulePreset).toBe("auto_review");
		expect(savedDraft.disabledExtensions).toContain("ext-1");

		// The first ordinary message creates the session with the draft and sends the notice before the answer.
		manyFaux.setResponses([fauxAssistantMessage("draft started answer")]);
		const before = fake.calls.length;
		fake.text(userId, "start it");
		const notice = await fake.waitForSent(
			(call) => fake.calls.indexOf(call) >= before && plainText(call).includes("Started a new session."),
		);
		const answer = await fake.waitForSent(
			(call) =>
				fake.calls.indexOf(call) > fake.calls.indexOf(notice) && plainText(call).includes("draft started answer"),
		);
		expect(fake.calls.indexOf(notice)).toBeLessThan(fake.calls.indexOf(answer));
		await runtime.waitForIdle();
		const thread = await threadFor(userId);
		const session = await runtime.getSession(thread?.session_id ?? "");
		expect(session?.model).toMatchObject({
			provider: picked.provider,
			modelId: picked.modelId,
			thinkingLevel: "medium",
		});
		expect(session?.rules?.rulePreset).toBe("auto_review");
		const row = await db
			.selectFrom("sessions")
			.select("disabled_extensions")
			.where("id", "=", thread?.session_id ?? "")
			.executeTakeFirst();
		expect(JSON.parse(row?.disabled_extensions ?? "[]")).toEqual(["ext-1"]);
		await patchUserSettings(db, aliceId, { defaultModel: null, defaultRulePreset: null });
	});

	it("changes a session's model, thinking level, rules and extensions from chat", async () => {
		const userId = 9304;
		await link(userId);
		const thread = await chatSession(userId);

		// /model on the session.
		const available = models.available();
		const picked = available[3];
		if (!picked) throw new Error("no fourth offered model");
		fake.text(userId, "/model");
		const list = await fake.waitForSent((call) => plainText(call).includes("Choose a model (page 1 of"));
		const choose = buttonsOf(list).find((button) => button.callback_data.startsWith("model:1:3:"));
		await pressButton(userId, choose?.callback_data ?? "");
		expect((await runtime.getSession(thread.sessionId))?.model).toMatchObject({
			provider: picked.provider,
			modelId: picked.modelId,
		});

		// /think of that model; a level press edits the message to confirm.
		fake.text(userId, "/think");
		const thinking = await fake.waitForSent((call) => plainText(call).includes("Thinking level for"));
		const high = buttonsOf(thinking).find((button) => button.text.replace("✓ ", "") === "high");
		const levelConfirmed = await pressButton(userId, high?.callback_data ?? "");
		expect(plainText(levelConfirmed)).toContain("Thinking level set to high.");
		expect((await runtime.getSession(thread.sessionId))?.model.thinkingLevel).toBe("high");

		// A model without levels gets a short message.
		await runtime.configure(thread.sessionId, { model: model() });
		fake.text(userId, "/think");
		await fake.waitForSent((call) => plainText(call).includes("has no thinking levels."));

		// /rules sets the session's preset and is audited like the WebUI's change.
		fake.text(userId, "/rules");
		const rules = await fake.waitForSent((call) => plainText(call).includes("Rule preset:"));
		const yolo = buttonsOf(rules).find((button) => button.callback_data.startsWith("rules:yolo:"));
		const rulesConfirmed = await pressButton(userId, yolo?.callback_data ?? "");
		expect(plainText(rulesConfirmed)).toContain("Rule preset set to Yolo.");
		expect((await runtime.getSession(thread.sessionId))?.rules?.rulePreset).toBe("yolo");
		const changed = await db
			.selectFrom("audit_events")
			.select(["action", "detail"])
			.where("action", "=", "rules.changed")
			.where("target_id", "=", thread.sessionId)
			.executeTakeFirst();
		expect(JSON.parse(changed?.detail ?? "{}")).toMatchObject({ channel: "testbot", via: "telegram" });

		// /extensions pages, toggles in place and writes sessions.disabled_extensions.
		fake.text(userId, "/extensions");
		const first = await fake.waitForSent((call) => plainText(call).includes("Extensions (page 1 of"));
		const next = buttonsOf(first).find((button) => button.text === "Next ›");
		const second = await pressButton(userId, next?.callback_data ?? "");
		expect(plainText(second)).toContain("page 2 of");
		const ext = buttonsOf(second).find((button) => button.text === "✓ ext-4");
		const toggled = await pressButton(userId, ext?.callback_data ?? "");
		expect(buttonsOf(toggled).some((button) => button.text === "ext-4")).toBe(true);
		const row = await db
			.selectFrom("sessions")
			.select("disabled_extensions")
			.where("id", "=", thread.sessionId)
			.executeTakeFirst();
		expect(JSON.parse(row?.disabled_extensions ?? "[]")).toEqual(["ext-4"]);
	});

	it("does not apply a settings button from another target after the chat switched", async () => {
		const userId = 9312;
		await link(userId);
		const first = await chatSession(userId);
		await runtime.configure(first.sessionId, { rulePreset: "ask" });
		fake.text(userId, "/rules");
		const firstRules = await fake.waitForSent((call) => plainText(call).includes("Rule preset:"));
		const stale = buttonsOf(firstRules).find((button) => button.callback_data.startsWith("rules:yolo:"));
		expect(stale).toBeDefined();
		expect(stale?.callback_data.length).toBeLessThanOrEqual(64);

		// A new session takes over the chat; the old button still names the first session.
		await newSession(userId);
		faux.setResponses([fauxAssistantMessage("second session ready")]);
		fake.text(userId, "second session");
		await fake.waitForSent((call) => plainText(call).includes("second session ready"));
		await runtime.waitForIdle();
		const second = await threadFor(userId);
		if (!second) throw new Error("no second thread");
		expect(second.session_id).not.toBe(first.sessionId);
		await runtime.configure(second.session_id, { rulePreset: "auto_review" });

		const rerendered = await pressButton(userId, stale?.callback_data ?? "");
		expect(plainText(rerendered)).toContain("Rule preset:");
		expect(buttonsOf(rerendered).find((button) => button.text === "✓ Auto Review")).toBeDefined();
		expect((await runtime.getSession(second.session_id))?.rules?.rulePreset).toBe("auto_review");
		expect((await runtime.getSession(first.sessionId))?.rules?.rulePreset).toBe("ask");
	});

	it("replies that there is no session yet to commands before a draft or a message", async () => {
		const userId = 9305;
		await link(userId);
		for (const [index, command] of ["/model", "/think", "/rules", "/extensions"].entries()) {
			fake.text(userId, command);
			await waitForMessage("There is no session in this chat yet.", index + 1);
		}
	});

	it("discards a draft when /sessions switches the chat to a session", async () => {
		const userId = 9306;
		await link(userId);
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const session = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });
		fake.text(userId, "/new");
		await fake.waitForSent((call) => plainText(call).startsWith("New session draft:"));
		expect((await rawThreadFor(userId))?.session_id).toBeNull();
		fake.text(userId, "/sessions");
		const list = await fake.waitForSent((call) => plainText(call).includes("Switch this chat to a session"));
		const button = buttonsOf(list).find((entry) => entry.callback_data === `switch:${session.id}`);
		expect(button).toBeDefined();
		fake.callback(userId, button?.callback_data ?? "", {});
		const deadline = Date.now() + 5_000;
		while ((await rawThreadFor(userId))?.session_id !== session.id && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const thread = await rawThreadFor(userId);
		expect(thread?.session_id).toBe(session.id);
		expect(thread?.draft).toBeNull();
	});

	it("escapes a session title interpolated into a framework text", async () => {
		const userId = 9307;
		await link(userId);
		const thread = await chatSession(userId);
		await db.updateTable("sessions").set({ title: "*x* [a](b)" }).where("id", "=", thread.sessionId).execute();
		await db
			.updateTable("sessions")
			.set({
				quota_tokens: -1,
				state: "awaiting",
				waiting_kind: "quota",
				waiting_level_id: thread.sessionId,
				waiting_handler_id: null,
				state_changed_at: new Date().toISOString(),
			})
			.where("id", "=", thread.sessionId)
			.execute();
		await channels.refreshWaits(thread.sessionId);
		const wait = await fake.waitForSent((call) => plainText(call).includes("Token quota used up"));
		expect(sentText(wait)).toContain("\\*x\\* \\[a\\]\\(b\\)");
	});

	it("numbers model choices across pages and chooses one by number", async () => {
		const userId = 9401;
		await link(userId);
		const thread = await chatSession(userId);
		const available = models.available();
		expect(available.length).toBeGreaterThanOrEqual(12);

		fake.text(userId, "/model");
		const first = await fake.waitForSent((call) => plainText(call).includes("Choose a model (page 1 of"));
		const firstText = plainText(first);
		expect(firstText).toContain(available[0]?.name);
		expect(firstText).toContain(`5. ${available[4]?.name}`);
		expect(firstText).not.toContain("6. ");
		expect(firstText).toContain("Send /model and a number to choose, /model page 2 for the next page.");

		fake.text(userId, "/model page 2");
		const second = await fake.waitForSent((call) => plainText(call).includes("Choose a model (page 2 of"));
		expect(plainText(second)).toContain(`6. ${available[5]?.name}`);
		expect(plainText(second)).toContain(`10. ${available[9]?.name}`);
		expect(plainText(second)).toContain("/model page 3 for the next page.");

		const target = available[6];
		if (!target) throw new Error("no seventh offered model");
		fake.text(userId, "/model 7");
		const confirmed = await fake.waitForSent((call) => plainText(call).includes("Model set to"));
		expect(plainText(confirmed)).toContain(target.name);
		expect((await runtime.getSession(thread.sessionId))?.model).toMatchObject({
			provider: target.provider,
			modelId: target.modelId,
		});

		fake.text(userId, "/model 99");
		await fake.waitForSent((call) => plainText(call).includes("That is not a choice. Send /model for the list."));
		fake.text(userId, "/model page x");
		await waitForMessage("That is not a choice. Send /model for the list.", 2);
	});

	it("switches sessions by number and names the session it chose", async () => {
		const userId = 9402;
		await link(userId);
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const session = await runtime.createSession(alice, {
			title: "numbered session",
			model: model(),
			rulePreset: "yolo",
		});
		await db
			.updateTable("sessions")
			.set({ updated_at: "2030-01-01T00:00:00.000Z" })
			.where("id", "=", session.id)
			.execute();
		fake.text(userId, "/sessions");
		const list = await fake.waitForSent((call) => plainText(call).includes("1. numbered session"));
		expect(plainText(list)).toContain("Send /sessions and a number to choose");
		fake.text(userId, "/sessions 1");
		const switched = await fake.waitForSent((call) => plainText(call).includes('Switched to "numbered session".'));
		expect(fake.calls.indexOf(switched)).toBeGreaterThan(fake.calls.indexOf(list));
		const thread = await rawThreadFor(userId);
		expect(thread?.session_id).toBe(session.id);
	});

	it("toggles an extension by its global number", async () => {
		const userId = 9403;
		await link(userId);
		const thread = await chatSession(userId);
		const names = (
			await db.selectFrom("extensions").select("name").where("enabled", "=", 1).orderBy("name").execute()
		).map((row) => row.name);
		expect(names.length).toBeGreaterThanOrEqual(7);
		const sixth = names[5];
		if (!sixth) throw new Error("no sixth extension");

		fake.text(userId, "/extensions page 2");
		const page = await fake.waitForSent((call) => plainText(call).includes("Extensions (page 2 of"));
		expect(plainText(page)).toMatch(new RegExp(`6\\. (✓ )?${sixth}`));
		expect(plainText(page)).toContain(
			"Send /extensions and a number to choose, /extensions page 1 for the previous page.",
		);

		fake.text(userId, "/extensions 6");
		const toggled = await fake.waitForSent((call) => plainText(call).includes(`Extension ${sixth} is now off.`));
		expect(toggled).toBeDefined();
		const row = await db
			.selectFrom("sessions")
			.select("disabled_extensions")
			.where("id", "=", thread.sessionId)
			.executeTakeFirst();
		expect(JSON.parse(row?.disabled_extensions ?? "[]")).toContain(sixth);

		fake.text(userId, "/extensions 99");
		await fake.waitForSent((call) => plainText(call).includes("That is not a choice. Send /extensions for the list."));
	});

	it("sets the thinking level and rule preset by their ids and refuses unknown ones", async () => {
		const userId = 9404;
		await link(userId);
		const thread = await chatSession(userId);
		// The default model has no thinking levels; a model with several is needed to choose one.
		fake.text(userId, "/model 4");
		await fake.waitForSent((call) => plainText(call).includes("Model set to"));

		fake.text(userId, "/think");
		const thinking = await fake.waitForSent((call) => plainText(call).includes("Thinking level for"));
		expect(plainText(thinking)).toContain("- low");
		expect(plainText(thinking)).toContain("Send /think with a level id");
		fake.text(userId, "/think HIGH");
		const levelSet = await fake.waitForSent((call) => plainText(call).includes("Thinking level set to high."));
		expect(levelSet).toBeDefined();
		expect((await runtime.getSession(thread.sessionId))?.model.thinkingLevel).toBe("high");
		fake.text(userId, "/think louder");
		await fake.waitForSent((call) => plainText(call).includes("That is not a choice. Send /think for the list."));

		fake.text(userId, "/rules");
		const rules = await fake.waitForSent((call) => plainText(call).includes("Rule preset:"));
		expect(plainText(rules)).toContain("Ask (ask)");
		expect(plainText(rules)).toContain("Send /rules with a preset id");
		fake.text(userId, "/rules YOLO");
		const presetSet = await fake.waitForSent((call) => plainText(call).includes("Rule preset set to Yolo."));
		expect(presetSet).toBeDefined();
		expect((await runtime.getSession(thread.sessionId))?.rules?.rulePreset).toBe("yolo");
		fake.text(userId, "/rules chaos");
		await fake.waitForSent((call) => plainText(call).includes("That is not a choice. Send /rules for the list."));
	});

	it("validates Satori gateway settings on the admin route", async () => {
		const invalidUrl = await call(app, "/api/channels/satori-bad-url", {
			method: "PUT",
			cookie: adminCookie,
			body: {
				kind: "satori",
				token: "gateway-token",
				config: { url: "ftp://example.test/satori", platform: "telegram", botId: "424242" },
			},
		});
		expect(invalidUrl.status).toBe(400);
		const emptyPlatform = await call(app, "/api/channels/satori-empty", {
			method: "PUT",
			cookie: adminCookie,
			body: {
				kind: "satori",
				token: "gateway-token",
				config: { url: "http://127.0.0.1:9/satori", platform: " ", botId: "424242" },
			},
		});
		expect(emptyPlatform.status).toBe(400);
		const missingConfig = await call(app, "/api/channels/satori-missing", {
			method: "PUT",
			cookie: adminCookie,
			body: { kind: "satori", token: "gateway-token" },
		});
		expect(missingConfig.status).toBe(400);
		const noKind = await call(app, "/api/channels/no-kind", {
			method: "PUT",
			cookie: adminCookie,
			body: { id: "x" },
		});
		expect(noKind.status).toBe(400);

		const saved = await call(app, "/api/channels/satori-disabled", {
			method: "PUT",
			cookie: adminCookie,
			body: {
				kind: "satori",
				token: "gateway-token",
				config: { url: "http://127.0.0.1:9/satori", platform: "telegram", botId: "424242" },
				linkInstructions: "Open @ops_bot\nThen send /link <code>.",
			},
		});
		expect(saved.status).toBe(200);
		const body = (await saved.json()) as { channel: Record<string, unknown> };
		expect(body.channel).toMatchObject({
			kind: "satori",
			enabled: true,
			hasCredentials: true,
			config: { url: "http://127.0.0.1:9/satori", platform: "telegram", botId: "424242" },
			linkInstructions: "Open @ops_bot\nThen send /link <code>.",
		});

		const accounts = await call(app, "/api/channel-accounts", { cookie: adminCookie });
		const accountsBody = (await accounts.json()) as {
			channels: { name: string; linkInstructions: string | null }[];
		};
		expect(accountsBody.channels.find((channel) => channel.name === "satori-disabled")?.linkInstructions).toBe(
			"Open @ops_bot\nThen send /link <code>.",
		);
		// The kind of an existing channel cannot change under it.
		const changed = await call(app, "/api/channels/satori-disabled", {
			method: "PUT",
			cookie: adminCookie,
			body: { kind: "telegram", token: fake.token },
		});
		expect(changed.status).toBe(400);
		await channels.deleteChannel(
			{ sessionId: "test", userId: adminId, username: "admin", kind: "admin" },
			"satori-disabled",
		);
	});

	it("ignores removed channel defaults and starts chat sessions from the user's settings", async () => {
		const res = await call(app, "/api/channels/testbot", {
			method: "PUT",
			cookie: adminCookie,
			body: { token: fake.token, defaultModel: model(), defaultRulePreset: "yolo" },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { channel: Record<string, unknown> };
		expect(body.channel).not.toHaveProperty("defaultModel");
		expect(body.channel).not.toHaveProperty("defaultRulePreset");

		await patchUserSettings(db, aliceId, {
			defaultModel: { provider: manyFaux.provider.id, modelId: "many-1", thinkingLevel: "high" },
			defaultRulePreset: "yolo",
		});
		try {
			const userId = 9308;
			await link(userId);
			manyFaux.setResponses([fauxAssistantMessage("user defaults answer")]);
			fake.text(userId, "use my defaults");
			await fake.waitForSent((call) => plainText(call).includes("user defaults answer"));
			await runtime.waitForIdle();
			const thread = await threadFor(userId);
			const session = await runtime.getSession(thread?.session_id ?? "");
			expect(session?.model).toMatchObject({ provider: "many-faux", modelId: "many-1", thinkingLevel: "high" });
			expect(session?.rules?.rulePreset).toBe("yolo");
		} finally {
			await patchUserSettings(db, aliceId, { defaultModel: null, defaultRulePreset: null });
		}
	});

	it("resets the stored cursor when a Telegram bot token changes", async () => {
		const admin = { sessionId: "test", userId: adminId, username: "admin", kind: "admin" as const };
		const oldToken = "880001:OLD_BOT";
		const newToken = "880002:NEW_BOT";
		fake.allowToken(oldToken);
		fake.allowToken(newToken);
		try {
			await channels.saveChannel(admin, "resetbot", { kind: "telegram", token: oldToken });
			await fake.waitFor("getMe", (call) => call.token === oldToken);
			// The old bot handled updates up to this id; another bot's numbering starts over.
			await db.updateTable("channels").set({ cursor: "500" }).where("name", "=", "resetbot").execute();

			// Stop the main bot meanwhile, so the low update below reaches the channel under test.
			await channels.saveChannel(admin, "testbot", { enabled: false });
			const before = fake.calls.length;
			await channels.saveChannel(admin, "resetbot", { token: newToken });
			await fake.waitFor(
				"getUpdates",
				(call) => call.token === newToken && call.body.offset === 1 && fake.calls.indexOf(call) >= before,
			);
			const stored = await db.selectFrom("channels").select("cursor").where("name", "=", "resetbot").executeTakeFirst();
			expect(stored?.cursor).toBeNull();

			// An update below the old cursor is new to this bot and is handled.
			const injected = fake.calls.length;
			fake.inject(
				{
					message: {
						message_id: 8801,
						date: Math.floor(Date.now() / 1000),
						chat: { id: 9551, type: "private", first_name: "Tester" },
						from: { id: 9551, is_bot: false, first_name: "Tester" },
						text: "hello low id",
					},
				},
				10,
			);
			await fake.waitForSent((call) => fake.calls.indexOf(call) >= injected && String(call.body.chat_id) === "9551");
			await until(async () => {
				const row = await db.selectFrom("channels").select("cursor").where("name", "=", "resetbot").executeTakeFirst();
				return Number(row?.cursor) === 10;
			});
		} finally {
			await channels.deleteChannel(admin, "resetbot").catch(() => {});
			await channels.saveChannel(admin, "testbot", { enabled: true });
			await fake.waitFor("getMe", (call) => call.token === fake.token);
		}
	});

	it("serializes reloads of one channel and leaves no orphan adapter after delete", async () => {
		const admin = { sessionId: "test", userId: adminId, username: "admin", kind: "admin" as const };
		const serialToken = "880010:SERIAL_BOT";
		fake.allowToken(serialToken);
		try {
			await channels.saveChannel(admin, "serialbot", { kind: "telegram", token: serialToken });
			await fake.waitFor("getMe", (call) => call.token === serialToken);
			// Two overlapping saves both restart the channel; the second must stop the first before starting.
			const restarted = fake.calls.length;
			await Promise.all([
				channels.saveChannel(admin, "serialbot", { token: serialToken }),
				channels.saveChannel(admin, "serialbot", { token: serialToken }),
			]);
			await fake.waitFor("getUpdates", (call) => call.token === serialToken && fake.calls.indexOf(call) >= restarted);
			// Long enough for an orphaned adapter's poll to overlap the new one by more than maxConcurrentPolls' minimum.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(fake.maxConcurrentPolls(serialToken)).toBe(1);

			// Nothing is left polling after the delete.
			await channels.deleteChannel(admin, "serialbot");
			// Counted where the polls are sent: a poll sent before the delete may reach the server only after it.
			const polls = () => fake.pollsStarted(serialToken);
			const afterDelete = polls();
			await new Promise((resolve) => setTimeout(resolve, 1_300));
			expect(polls()).toBe(afterDelete);
			expect(channels.status("serialbot").state).toBe("disabled");
		} finally {
			await channels.deleteChannel(admin, "serialbot").catch(() => {});
		}
	});

	it("releases a session's watcher when no thread needs it and its run ended", async () => {
		const userId = 9601;
		await link(userId);
		const thread = await chatSession(userId);
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const other = await runtime.createSession(alice, {
			title: "watcher target",
			model: model(),
			rulePreset: "yolo",
		});
		expect(channels.watchesSession(thread.sessionId)).toBe(true);
		await runtime.configure(thread.sessionId, { model: slowModel() });
		try {
			slowFaux.setResponses([fauxAssistantMessage("a slow watched run")]);
			fake.text(userId, "run while switching");
			await fake.waitFor("sendMessageDraft");
			fake.text(userId, "/sessions");
			const list = await fake.waitForSent((call) =>
				buttonsOf(call).some((button) => button.callback_data === `switch:${other.id}`),
			);
			const button = buttonsOf(list).find((entry) => entry.callback_data === `switch:${other.id}`);
			fake.callback(userId, button?.callback_data ?? "", {});
			await until(async () => (await rawThreadFor(userId))?.session_id === other.id);
			// The old session still runs, so its watch outlives the switch ...
			expect(channels.watchesSession(thread.sessionId)).toBe(true);
			await runtime.abort(thread.sessionId, alice);
			await runtime.waitForIdle();
			await until(async () => !channels.watchesSession(thread.sessionId));
			// ... and is dropped when the run ends; the session the chat switched to keeps its own.
			expect(channels.watchesSession(thread.sessionId)).toBe(false);
			expect(channels.watchesSession(other.id)).toBe(true);

			// /new with no run going drops the current session's watch at once.
			fake.text(userId, "/new");
			await fake.waitForSent((call) => plainText(call).startsWith("New session draft:"));
			await until(async () => !channels.watchesSession(other.id));
			expect(channels.watchesSession(other.id)).toBe(false);
		} finally {
			await runtime.abort(thread.sessionId, alice).catch(() => {});
			await runtime.waitForIdle();
		}
	});

	it("keeps the unlinked replies bounded and answers an evicted sender again", async () => {
		for (let index = 0; index < 6; index++) fake.text(200001 + index, "hello from an unlinked chat");
		await fake.waitForSent(
			(call) => String(call.body.chat_id) === "200006" && plainText(call).includes("open Settings in the WebUI"),
		);
		expect(channels.unlinkedReplyCount()).toBe(5);

		const before = fake.calls.length;
		fake.text(200001, "hello again");
		await fake.waitForSent(
			(call) =>
				fake.calls.indexOf(call) >= before &&
				String(call.body.chat_id) === "200001" &&
				plainText(call).includes("open Settings in the WebUI"),
		);
		expect(channels.unlinkedReplyCount()).toBe(5);
	});

	it("limits a chat download by the user's library single-file limit", async () => {
		const userId = 9501;
		await link(userId);
		const library = await findUserLibrary(db, aliceId);
		if (!library) throw new Error("alice has no library");
		const previousLimit = library.row.max_file_bytes;
		await updateLibraryLimits(db, library.row.id, { fileBytes: 1024 });
		try {
			// A known size over the limit is refused before the file is even named.
			fake.addFile("too-big-known", {
				bytes: new Uint8Array(2048),
				name: "known.bin",
				mediaType: "application/octet-stream",
			});
			const getFiles = fake.callsOf("getFile").length;
			const downloads = fake.callsOf("fileDownload").length;
			fake.document(userId, "too-big-known", "known.bin", { fileSize: 2048 });
			await fake.waitForSent((call) =>
				plainText(call).includes("The file is larger than your library's limit of 1 KiB."),
			);
			expect(fake.callsOf("getFile").length).toBe(getFiles);
			expect(fake.callsOf("fileDownload").length).toBe(downloads);

			// An announced size under the limit is stopped while streaming, and nothing is stored.
			fake.addFile("too-big-streamed", {
				bytes: new Uint8Array(2048),
				name: "streamed.bin",
				mediaType: "application/octet-stream",
				chunked: true,
			});
			fake.document(userId, "too-big-streamed", "streamed.bin", { fileSize: 5 });
			await waitForMessage("The file is larger than your library's limit of 1 KiB.", 2);
			expect(
				await db.selectFrom("library_files").select("path").where("path", "like", "%streamed.bin").executeTakeFirst(),
			).toBeUndefined();

			// A file under the limit is stored and the message runs.
			fake.addFile("small-ok", {
				bytes: new Uint8Array(512),
				name: "small.bin",
				mediaType: "application/octet-stream",
			});
			faux.setResponses([fauxAssistantMessage("small file answer")]);
			fake.document(userId, "small-ok", "small.bin", { fileSize: 512, caption: "a small file" });
			await fake.waitForSent((call) => plainText(call).includes("small file answer"));
			const saved = await db
				.selectFrom("library_files")
				.select("path")
				.where("path", "like", "%small.bin")
				.executeTakeFirst();
			expect(saved?.path).toContain("attachments/");
			await waitIdle();
		} finally {
			await updateLibraryLimits(db, library.row.id, { fileBytes: previousLimit });
		}
	});

	it("pushes no text, file link or turn error for a scheduled run, but still pushes requests", async () => {
		const userId = 9901;
		await link(userId);
		const thread = await chatSession(userId);
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirstOrThrow();
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: account.id, showProgress: true });
		channels.presence.forget(aliceId);
		const library = await findUserLibrary(db, aliceId);
		if (!library) throw new Error("alice has no library");
		const upload = beginLibraryUpload(db, backend, {
			library: library.row,
			path: "reports/hidden.txt",
			overwrite: false,
			rename: false,
			createdBy: aliceId,
		});
		await upload.write(Buffer.from("hidden delivery"));
		await upload.finish();
		await upload.commit();
		try {
			// A scheduled turn that delivers a file and answers: neither reaches any chat.
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("copy_file", {
							source: { library: "user:alice", path: "reports/hidden.txt" },
							destination: { user_interface: true },
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("scheduled hidden answer"),
			]);
			await runtime.submitAsSchedule(thread.sessionId, "schedule-source", "a scheduled prompt", "hidden-run-1");
			await settle();
			expect(await lastUsed(thread.sessionId)).toBeNull();
			expect(fake.sentCalls().some((call) => plainText(call).includes("scheduled hidden answer"))).toBe(false);
			expect(fake.sentCalls().some((call) => plainText(call).includes("File offered: hidden.txt"))).toBe(false);

			// A failed scheduled turn pushes no error either.
			faux.setResponses([
				() => {
					throw new Error("scheduled failure");
				},
			]);
			await runtime.submitAsSchedule(thread.sessionId, "schedule-source", "a failing prompt", "hidden-run-2");
			await settle();
			expect(fake.sentCalls().some((call) => plainText(call).includes("The run failed"))).toBe(false);

			// Requests that need the user still go to the default account, as before.
			const approvalId = await insertExternalCall(thread.sessionId, "hidden-approval");
			await wakeWait(thread.sessionId);
			// A full sweep reads the request even when a just-finished run left a state change queued.
			await channels.refreshAllWaits();
			const card = await fake.waitForSent((call) => plainText(call).includes(`/reject ${approvalId} reason`));
			expect(String(card.body.chat_id)).toBe(String(userId));
			await db.updateTable("external_calls").set({ state: "rejected" }).where("id", "=", approvalId).execute();
			// The test faked a running state to wake the wait; settle it again before submitting.
			await runtime.refreshState(thread.sessionId);
			// Once the owner writes in the session from the WebUI, normal text pushes resume. The answer is
			// gated so the WebUI request's presence has been forgotten again before it is sent.
			let release = (): void => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			faux.setResponses([
				async () => {
					await gate;
					return fauxAssistantMessage("visible answer");
				},
			]);
			const sent = await call(app, `/api/sessions/${thread.sessionId}/messages`, {
				method: "POST",
				cookie: aliceCookie,
				body: { text: "from the WebUI", requestId: "hidden-source-web" },
			});
			expect(sent.status).toBe(202);
			channels.presence.forget(aliceId);
			release();
			await fake.waitForSent((call) => plainText(call).includes("visible answer"));
		} finally {
			await patchUserSettings(db, aliceId, { defaultChannelAccountId: null, showProgress: true });
			await runtime.waitForIdle();
		}
	});

	it("ends a scheduled run failed when its owner stops the quota from chat", async () => {
		const userId = 9905;
		await link(userId);
		const schedule = await createSchedule(db, aliceId, {
			name: "Quota stop run",
			prompt: "Check the nodes",
			model: model(),
			rulePreset: "yolo",
			tokenBudget: 1,
			cron: "0 9 * * *",
			timezone: "UTC",
			catchUp: false,
			enabled: false,
			report: null,
		});
		const scheduler = new Scheduler({ db, runtime, audit, reporter: channels });
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		let asked!: () => void;
		const inFlight = new Promise<void>((resolve) => {
			asked = resolve;
		});
		faux.setResponses([
			async () => {
				asked();
				await new Promise((resolve) => setTimeout(resolve, 100));
				return fauxAssistantMessage([fauxToolCall("list_nodes", {}, { id: "chat-quota-tool" })], {
					stopReason: "toolUse",
				});
			},
		]);
		channels.setScheduler(scheduler);
		try {
			const run = await scheduler.runNow(schedule.id, alice);
			await inFlight;
			const sessionId = run.sessionId as string;
			await until(
				async () =>
					(await db.selectFrom("sessions").select("state").where("id", "=", sessionId).executeTakeFirst())?.state ===
					"awaiting",
			);
			const channel = await db
				.selectFrom("channels")
				.select("id")
				.where("name", "=", "testbot")
				.executeTakeFirstOrThrow();
			await bindThread(db, {
				channelId: channel.id,
				platform: "telegram",
				chatId: String(userId),
				sessionId,
			});
			fake.text(userId, "/quota stop");
			await fake.waitForSent((call) => plainText(call).includes("Ended the turn."));
			await until(async () => (await getRun(db, run.id))?.status === "failed");
			const failed = await getRun(db, run.id);
			expect(failed?.reason).toContain("quota denied");
			const audits = await db
				.selectFrom("audit_events")
				.selectAll()
				.where("action", "=", "quota.denied")
				.where("target_id", "=", sessionId)
				.execute();
			expect(audits).toHaveLength(1);
			expect(JSON.parse(audits[0]?.detail ?? "{}")).toMatchObject({
				level: sessionId,
				sessions: [sessionId],
				channel: "testbot",
				via: "telegram",
			});
		} finally {
			channels.setScheduler(undefined);
			await scheduler.stop();
			await runtime.waitForIdle();
		}
	});

	it("reports a successful run with its full reply, delivered files and a switch button", async () => {
		const userId = 9911;
		await link(userId);
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirstOrThrow();
		const library = await findUserLibrary(db, aliceId);
		if (!library) throw new Error("alice has no library");
		const upload = beginLibraryUpload(db, backend, {
			library: library.row,
			path: "reports/report.txt",
			overwrite: false,
			rename: false,
			createdBy: aliceId,
		});
		await upload.write(Buffer.from("report delivery"));
		await upload.finish();
		await upload.commit();
		const schedule = await createSchedule(db, aliceId, {
			name: "Nightly report",
			prompt: "Report the nodes",
			model: model(),
			rulePreset: "yolo",
			tokenBudget: null,
			cron: "0 9 * * *",
			timezone: "UTC",
			catchUp: false,
			enabled: false,
			report: { accountId: account.id, on: "always" },
		});
		const scheduler = new Scheduler({ db, runtime, audit, reporter: channels });
		const alice = { sessionId: "test", userId: aliceId, username: "alice", kind: "member" as const };
		const paragraphs = Array.from({ length: 520 }, (_, index) => `Paragraph ${index}: ${"x".repeat(60)}`);
		const longReply = `${paragraphs.join("\n\n")}\n\nEND-OF-REPORT`;
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("copy_file", {
						source: { library: "user:alice", path: "reports/report.txt" },
						destination: { user_interface: true },
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(longReply),
		]);
		try {
			await scheduler.start();
			const run = await scheduler.runNow(schedule.id, alice);
			const tail = await fake.waitForSent((call) => plainText(call).includes("END-OF-REPORT"));
			const reports = fake.sentCalls().filter((call) => {
				const text = plainText(call);
				return (
					text.includes('Schedule "Nightly report" succeeded at') ||
					text.includes("Paragraph 0:") ||
					text.includes("END-OF-REPORT") ||
					text.includes("File offered: report.txt")
				);
			});
			expect(reports.length).toBeGreaterThan(1);
			const first = reports[0];
			if (!first) throw new Error("no report");
			expect(plainText(first)).toContain('Session "Nightly report":');
			expect(plainText(first)).toContain("Paragraph 0:");
			expect(plainText(tail)).toContain("Paragraph 519:");
			expect(plainText(tail)).toContain("END-OF-REPORT");
			expect(plainText(tail)).toContain("File offered: report.txt");
			expect(plainText(tail)).toContain(
				`https://crh.example/download?libraryId=${library.row.id}&library=user%3Aalice&path=reports%2Freport.txt`,
			);
			expect(tail.body.reply_markup).toEqual({
				inline_keyboard: [[{ text: "Open session", callback_data: `switch:${run.sessionId}` }]],
			});
			expect(await runtime.getSession(run.sessionId ?? "")).toBeDefined();
			// The report was the owner's notification of the run, so the session is read in the WebUI.
			await until(async () => {
				const row = await db
					.selectFrom("sessions")
					.select(["reply_at", "owner_read_at"])
					.where("id", "=", run.sessionId ?? "")
					.executeTakeFirstOrThrow();
				return row.reply_at !== null && row.owner_read_at !== null && row.owner_read_at >= row.reply_at;
			});
		} finally {
			await scheduler.stop();
			await runtime.waitForIdle();
		}
	});

	it("clears a schedule's report target when its chat account is unlinked and audits it", async () => {
		const userId = 9921;
		await link(userId);
		const account = await db
			.selectFrom("channel_accounts")
			.select("id")
			.where("platform_user_id", "=", String(userId))
			.executeTakeFirstOrThrow();
		const schedule = await createSchedule(db, aliceId, {
			name: "Unlink report",
			prompt: "check",
			model: model(),
			rulePreset: "yolo",
			tokenBudget: null,
			cron: "0 9 * * *",
			timezone: "UTC",
			catchUp: false,
			enabled: false,
			report: { accountId: account.id, on: "failure" },
		});
		const res = await call(app, `/api/channel-accounts/${account.id}`, {
			method: "DELETE",
			cookie: aliceCookie,
			body: {},
		});
		expect(res.status).toBe(200);
		expect((await getSchedule(db, schedule.id))?.reportAccountId).toBeNull();
		await audit.flush();
		const events = await db
			.selectFrom("audit_events")
			.select("detail")
			.where("action", "=", "schedule.updated")
			.where("target_type", "=", "schedule")
			.where("target_id", "=", schedule.id)
			.execute();
		expect(events.some((event) => JSON.parse(event.detail).report_cleared === "account_unlinked")).toBe(true);
	});
});

/** Sends /new and waits for the draft it records, not for an earlier message. */
async function newSession(userId: number): Promise<void> {
	const before = fake.calls.length;
	fake.text(userId, "/new");
	await fake.waitForSent(
		(call) =>
			fake.calls.indexOf(call) >= before &&
			String(call.body.chat_id) === String(userId) &&
			plainText(call).startsWith("New session draft:"),
	);
}

/** Waits for the nth message containing `needle`; earlier tests' calls are cleared, this test's are not. */
async function waitForMessage(needle: string, occurrence = 1): Promise<void> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		const found = fake.sentCalls().filter((call) => plainText(call).includes(needle));
		if (found.length >= occurrence) return;
		if (Date.now() > deadline) throw new Error(`timed out waiting for message ${occurrence} containing ${needle}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Polls a condition until it holds; a test uses it for state that changes after a reply was sent. */
async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

type FakeButton = { text: string; callback_data: string };

/** The inline buttons of a sent or edited message, row by row flattened. */
function buttonsOf(call: FakeCall): FakeButton[] {
	const markup = call.body.reply_markup as { inline_keyboard: FakeButton[][] } | undefined;
	return markup?.inline_keyboard.flat() ?? [];
}

/** Presses a session list page button on message 7777 and returns the edit it made. */
async function pressPage(userId: number, data: string): Promise<FakeCall> {
	const before = fake.calls.length;
	fake.callback(userId, data, { messageId: 7777 });
	return fake.waitFor("editMessageText", (call) => fake.calls.indexOf(call) >= before);
}

it("deletes a decided approval card, and edits it when Telegram refuses deletion", async () => {
	const userId = 9801;
	await link(userId);
	const thread = await chatSession(userId);
	const first = await insertExternalCall(thread.sessionId, "delete-ok");
	await wakeWait(thread.sessionId);
	const firstCard = await fake.waitForSent((call) => plainText(call).includes(`/reject ${first} reason`));
	const buttons = (firstCard.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
	const deletesBefore = fake.callsOf("deleteMessage").length;
	fake.callback(userId, buttons.flat()[0]?.callback_data ?? "", {});
	await fake.waitFor("deleteMessage", () => fake.callsOf("deleteMessage").length > deletesBefore);

	const second = await insertExternalCall(thread.sessionId, "delete-refused");
	await wakeWait(thread.sessionId);
	const secondCard = await fake.waitForSent((call) => plainText(call).includes(`/reject ${second} reason`));
	const secondButtons = (secondCard.body.reply_markup as { inline_keyboard: { callback_data: string }[][] })
		.inline_keyboard;
	fake.failNextDeleteMessageIn(userId);
	fake.callback(userId, secondButtons.flat()[0]?.callback_data ?? "", {});
	// The fallback keeps the card's title, meta and detail and replaces only its hints.
	const edited = await fake.waitFor("editMessageText", (call) => plainText(call).includes("✅ Approved · by alice"));
	expect(plainText(edited)).toContain("Approval needed");
	expect(plainText(edited)).toContain("`test/echo`");
	expect(plainText(edited)).not.toContain(`/reject ${second} reason`);
	const decided = await db.selectFrom("external_calls").select("state").where("id", "=", second).executeTakeFirst();
	expect(decided?.state).toBe("running");

	// When editing fails too, the result line is sent as a new message.
	const third = await insertExternalCall(thread.sessionId, "delete-and-edit-refused");
	await wakeWait(thread.sessionId);
	const thirdCard = await fake.waitForSent((call) => plainText(call).includes(`/reject ${third} reason`));
	const thirdButtons = (thirdCard.body.reply_markup as { inline_keyboard: { callback_data: string }[][] })
		.inline_keyboard;
	fake.failNextDeleteMessageIn(userId);
	fake.failEditsIn(userId);
	fake.callback(userId, thirdButtons.flat()[0]?.callback_data ?? "", {});
	await fake.waitForSent((call) => plainText(call).includes("✅ Approved · by alice"));
	const thirdDecided = await db.selectFrom("external_calls").select("state").where("id", "=", third).executeTakeFirst();
	expect(thirdDecided?.state).toBe("running");
});

it("decides the only waiting approval when /approve or /reject leaves the id out", async () => {
	const userId = 9811;
	await link(userId);
	const thread = await chatSession(userId);
	const approvedId = await insertExternalCall(thread.sessionId, "command-only-one");
	await wakeWait(thread.sessionId);
	await fake.waitForSent((call) => plainText(call).includes(`/reject ${approvedId} reason`));

	fake.text(userId, "/approve");
	await fake.waitForSent(
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("✅ Approved · by alice"),
	);
	const approved = await db
		.selectFrom("external_calls")
		.select("state")
		.where("id", "=", approvedId)
		.executeTakeFirst();
	expect(approved?.state).toBe("running");

	// Nothing waits now: both commands ask for an id.
	fake.text(userId, "/approve");
	await fake.waitForSent(
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("Use /approve <id>."),
	);
	fake.text(userId, "/reject");
	await fake.waitForSent(
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("Use /reject <id> [reason]."),
	);

	// `/reject <reason…>` with no id rejects the only waiting request with the whole argument as its reason.
	const rejectedId = await insertExternalCall(thread.sessionId, "command-reason-only");
	await wakeWait(thread.sessionId);
	await fake.waitForSent((call) => plainText(call).includes(`/reject ${rejectedId} reason`));
	fake.text(userId, "/reject too risky");
	await fake.waitForSent(
		(call) =>
			String(call.body.chat_id) === String(userId) && plainText(call).includes("❌ Rejected · by alice: too risky"),
	);
	const rejected = await db
		.selectFrom("external_calls")
		.select(["state", "approval"])
		.where("id", "=", rejectedId)
		.executeTakeFirst();
	expect(rejected?.state).toBe("rejected");
	expect(rejected?.approval).toContain("too risky");
});

it("asks for an id when several approvals wait in the chat", async () => {
	const userId = 9812;
	await link(userId);
	const thread = await chatSession(userId);
	const first = await insertExternalCall(thread.sessionId, "several-first");
	const second = await insertExternalCall(thread.sessionId, "several-second");
	await wakeWait(thread.sessionId);
	await fake.waitForSent((call) => plainText(call).includes(`/reject ${first} reason`));
	await fake.waitForSent((call) => plainText(call).includes(`/reject ${second} reason`));

	fake.text(userId, "/approve");
	await fake.waitForSent(
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("Use /approve <id>."),
	);
	fake.text(userId, "/reject not now");
	await fake.waitForSent(
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("Use /reject <id> [reason]."),
	);
	const rows = await db
		.selectFrom("external_calls")
		.select(["id", "state"])
		.where("id", "in", [first, second])
		.execute();
	expect(rows.map((row) => row.state)).toEqual(["awaiting_approval", "awaiting_approval"]);
});

it("edits a card's hints into the result when deletion fails, naming Auto Review or Expired", async () => {
	const userId = 9813;
	await link(userId);
	const thread = await chatSession(userId);
	const evaluation = { result: "require-approval", levels: [] };

	const reviewedId = await insertExternalCall(thread.sessionId, "auto-review-card");
	await wakeWait(thread.sessionId);
	await fake.waitForSent((call) => plainText(call).includes(`/reject ${reviewedId} reason`));
	await db
		.updateTable("external_calls")
		.set({
			state: "running",
			approval: JSON.stringify({
				evaluation,
				decision: { decision: "approved", by: { type: "system", id: "auto-review" }, at: new Date().toISOString() },
			}),
		})
		.where("id", "=", reviewedId)
		.execute();
	fake.failNextDeleteMessageIn(userId);
	await channels.refreshWaits(thread.sessionId);
	const reviewed = await fake.waitFor(
		"editMessageText",
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("✅ Approved · by Auto Review"),
	);
	expect(plainText(reviewed)).toContain("Approval needed");
	expect(plainText(reviewed)).not.toContain(`/reject ${reviewedId} reason`);

	const expiredId = await insertExternalCall(thread.sessionId, "expired-card");
	await wakeWait(thread.sessionId);
	await fake.waitForSent((call) => plainText(call).includes(`/reject ${expiredId} reason`));
	await db
		.updateTable("external_calls")
		.set({
			state: "rejected",
			approval: JSON.stringify({
				evaluation,
				decision: { decision: "rejected", by: { type: "system", id: "rules" }, at: new Date().toISOString() },
			}),
		})
		.where("id", "=", expiredId)
		.execute();
	fake.failNextDeleteMessageIn(userId);
	await channels.refreshWaits(thread.sessionId);
	const expired = await fake.waitFor(
		"editMessageText",
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("Expired"),
	);
	expect(plainText(expired)).toContain("Approval needed");
	expect(plainText(expired)).not.toContain(`/reject ${expiredId} reason`);
});

it("pushes an approval without a session only while its owner is offline, in the account's language, and deletes it after a decision", async () => {
	const userId = 9701;
	await link(userId);
	const account = await db
		.selectFrom("channel_accounts")
		.select(["id"])
		.where("platform_user_id", "=", String(userId))
		.executeTakeFirstOrThrow();
	await patchUserSettings(db, aliceId, { defaultChannelAccountId: account.id, showProgress: false });
	// The platform language is remembered from a command; alice has no saved locale.
	fake.text(userId, "/help", { languageCode: "zh-CN" });
	await fake.waitForSent((call) => plainText(call).includes("ClusterRightHand 命令"));
	const stored = await db
		.selectFrom("channel_accounts")
		.select("language_code")
		.where("id", "=", account.id)
		.executeTakeFirstOrThrow();
	expect(stored.language_code).toBe("zh-CN");
	try {
		const tokenId = await insertApiToken("deploy", aliceId);
		const onlineTask = `orphan-online-${Date.now()}`;
		await insertOrphanTask(onlineTask, tokenId);
		channels.presence.touch(aliceId);
		await channels.refreshAllWaits();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(fake.sentCalls().some((call) => plainText(call).includes(`/reject ${onlineTask} 原因`))).toBe(false);
		await call(app, `/api/tasks/${onlineTask}/approval`, { cookie: aliceCookie, body: { decision: "reject" } });

		channels.presence.forget(aliceId);
		const offlineTask = `orphan-offline-${Date.now()}`;
		await insertOrphanTask(offlineTask, tokenId);
		await channels.refreshAllWaits();
		const card = await fake.waitForSent((call) => plainText(call).includes(`/reject ${offlineTask} 原因`));
		expect(plainText(card)).toContain("需要你的审批");
		expect(plainText(card)).toContain("请求源：API 令牌 deploy");
		expect(plainText(card)).toContain("`uptime`");
		const deletesBefore = fake.callsOf("deleteMessage").length;
		const decided = await call(app, `/api/tasks/${offlineTask}/approval`, {
			cookie: aliceCookie,
			body: { decision: "reject", reason: "not now" },
		});
		expect(decided.status).toBe(200);
		// The decision reaches the channel through the approval-change hook: the card is deleted.
		await fake.waitFor("deleteMessage", () => fake.callsOf("deleteMessage").length > deletesBefore);
		const row = await db.selectFrom("tasks").select("state").where("id", "=", offlineTask).executeTakeFirst();
		expect(row?.state).toBe("rejected");
	} finally {
		await patchUserSettings(db, aliceId, { defaultChannelAccountId: null, showProgress: true });
	}
});

/** Presses a management button on message 7777 and returns the edit it made. */
async function pressButton(userId: number, data: string): Promise<FakeCall> {
	return pressPage(userId, data);
}

/** Creates a chat session with one message and returns its thread row, with that message as the session's source. */
async function chatSession(userId: number) {
	await newSession(userId);
	// The draft's first ordinary message creates its session and makes the thread the message's source.
	faux.setResponses([fauxAssistantMessage("chat session ready")]);
	fake.text(userId, "ready");
	await fake.waitForSent(
		(call) => String(call.body.chat_id) === String(userId) && plainText(call).includes("chat session ready"),
	);
	await runtime.waitForIdle();
	const thread = await threadFor(userId);
	if (!thread) throw new Error("no thread");
	return { ...thread, sessionId: thread.session_id };
}

/** Wakes the runtime's state computation so the channel manager sees a newly inserted wait. */
async function wakeWait(sessionId: string): Promise<void> {
	await db
		.updateTable("sessions")
		.set({ state: "running", waiting_kind: null, waiting_level_id: null })
		.where("id", "=", sessionId)
		.execute();
	await channels.refreshWaits(sessionId);
}

async function insertExternalCall(sessionId: string, id: string): Promise<string> {
	await db
		.insertInto("external_calls")
		.values({
			id,
			org_id: orgId,
			actor_type: "session",
			actor_id: sessionId,
			on_behalf_of_user_id: aliceId,
			extension_name: "test",
			tool_name: "echo",
			arguments: "{}",
			operation: JSON.stringify({ method: "ext.write", target: "test/echo" }),
			annotations: null,
			rule_chain: JSON.stringify([{ type: "user", id: aliceId }]),
			approval: null,
			pending_input: null,
			root_session_id: sessionId,
			handler_type: "user",
			handler_session_id: null,
			state: "awaiting_approval",
			created_at: new Date().toISOString(),
			finished_at: null,
		})
		.execute();
	return id;
}

async function insertApiToken(name: string, userId: string): Promise<string> {
	const id = `token-${newId()}`;
	await db
		.insertInto("api_tokens")
		.values({
			id,
			org_id: orgId,
			user_id: userId,
			name,
			token_hash: `hash-${id}`,
			created_at: new Date().toISOString(),
			expires_at: null,
			revoked_at: null,
			last_used_at: null,
		})
		.execute();
	return id;
}

/** A task started by an API token: it has no root session, so its approval is routed by owner. */
async function insertOrphanTask(id: string, tokenId: string): Promise<string> {
	await db
		.insertInto("tasks")
		.values({
			id,
			org_id: orgId,
			node_id: "node-orphan",
			task_group_id: null,
			kind: "exec",
			spec: JSON.stringify({ kind: "exec", command: { argv: ["uptime"] }, env: {}, cwd: "", stdin: null }),
			input_size: null,
			input_sha256: null,
			attempt: 1,
			rev: 1,
			privileged: 0,
			authorization: JSON.stringify({
				options: [
					{
						kind: "sign",
						entries: [{ name: "alice", role: "user", credential: "sshsig" }],
						ttlMs: 3_600_000,
						payload: {
							payload: "AA==",
							id: "sign-payload",
							deadline: new Date(Date.now() + 3_600_000).toISOString(),
							taskIds: [id],
							attempt: 1,
						},
					},
				],
				crhsRejected: null,
				rejectedBefore: null,
				dispatchedPath: null,
				payloadId: null,
				attempt: 1,
				trustDigest: null,
				lastRejection: null,
				updatedAt: new Date().toISOString(),
			}),
			timeout_ms: null,
			output_mode: "full",
			max_lines: null,
			max_bytes: null,
			state: "awaiting_approval",
			exit_code: null,
			signal: null,
			timed_out: 0,
			error_code: null,
			error_message: null,
			actor_type: "api_token",
			actor_id: tokenId,
			on_behalf_of_user_id: aliceId,
			created_at: new Date().toISOString(),
			dispatched_at: null,
			accepted_at: null,
			finished_at: null,
			output_bytes: 0,
			output_head: null,
			output_tail: null,
			notice: null,
			output_lines: null,
			output_file: null,
			result: null,
			transfer: null,
			purpose: null,
			rule_chain: JSON.stringify([{ type: "api_token", id: tokenId }]),
			approval: JSON.stringify({ evaluation: { result: "require-approval", levels: [] } }),
			pending_input: null,
			root_session_id: null,
			handler_type: "user",
			handler_session_id: null,
		})
		.execute();
	return id;
}

/** A task group waiting for a signature with one member, inserted directly like insertSignatureTask. */
async function insertSignatureGroup(
	sessionId: string,
	groupId: string,
	taskId: string,
	state: "awaiting_authorization" | "running" = "awaiting_authorization",
): Promise<string> {
	const spec = JSON.stringify({ kind: "exec", command: { argv: ["true"] } });
	await db
		.insertInto("task_groups")
		.values({
			id: groupId,
			org_id: orgId,
			targets: JSON.stringify(["node-x"]),
			node_ids: JSON.stringify(["node-x"]),
			kind: "exec",
			parallel: 1,
			fail_fast: 0,
			skipped: "[]",
			state,
			actor_type: "session",
			actor_id: sessionId,
			on_behalf_of_user_id: aliceId,
			created_at: new Date().toISOString(),
			finished_at: null,
			rule_chain: JSON.stringify([{ type: "user", id: aliceId }]),
			approval: null,
			pending_input: null,
			spec,
			timeout_ms: null,
			root_session_id: sessionId,
			handler_type: "user",
			handler_session_id: null,
			output_mode: "status",
			privileged: 1,
			node_max_lines: null,
			node_max_bytes: null,
		})
		.execute();
	await insertSignatureTask(sessionId, taskId, groupId);
	return groupId;
}

async function insertSignatureTask(sessionId: string, id: string, groupId: string | null = null): Promise<string> {
	await db
		.insertInto("tasks")
		.values({
			id,
			org_id: orgId,
			node_id: "node-x",
			task_group_id: groupId,
			kind: "exec",
			spec: JSON.stringify({ kind: "exec", command: { argv: ["true"] }, env: {}, cwd: "", stdin: null }),
			input_size: null,
			input_sha256: null,
			attempt: 1,
			rev: 1,
			privileged: 0,
			authorization: JSON.stringify({
				options: [
					{
						kind: "sign",
						entries: [{ name: "alice", role: "user", credential: "sshsig" }],
						ttlMs: 3_600_000,
						payload: {
							payload: "AA==",
							id: "sign-payload",
							deadline: new Date(Date.now() + 3_600_000).toISOString(),
							taskIds: [id],
							attempt: 1,
						},
					},
				],
				crhsRejected: null,
				rejectedBefore: null,
				dispatchedPath: null,
				payloadId: null,
				attempt: 1,
				trustDigest: null,
				lastRejection: null,
				updatedAt: new Date().toISOString(),
			}),
			timeout_ms: null,
			output_mode: "full",
			max_lines: null,
			max_bytes: null,
			state: "awaiting_authorization",
			exit_code: null,
			signal: null,
			timed_out: 0,
			error_code: null,
			error_message: null,
			actor_type: "session",
			actor_id: sessionId,
			on_behalf_of_user_id: aliceId,
			created_at: new Date().toISOString(),
			dispatched_at: null,
			accepted_at: null,
			finished_at: null,
			output_bytes: 0,
			output_head: null,
			output_tail: null,
			notice: null,
			output_lines: null,
			output_file: null,
			result: null,
			transfer: null,
			purpose: null,
			rule_chain: JSON.stringify([{ type: "user", id: aliceId }]),
			approval: null,
			pending_input: null,
			root_session_id: sessionId,
			handler_type: "user",
			handler_session_id: null,
		})
		.execute();
	return id;
}

/** A task waiting for its owner's approval, carrying the sign options its signature wait will use. */
async function insertApprovalTask(sessionId: string, id: string): Promise<string> {
	await insertSignatureTask(sessionId, id);
	await db
		.updateTable("tasks")
		.set({
			state: "awaiting_approval",
			approval: JSON.stringify({ evaluation: { result: "require-approval", levels: [] } }),
		})
		.where("id", "=", id)
		.execute();
	return id;
}
