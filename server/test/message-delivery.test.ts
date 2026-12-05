import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingInput, SessionEvent } from "@crh/api";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/agent/models.ts";
import { AgentRuntime, type AgentRuntimeOptions } from "../src/agent/runtime.ts";
import { Audit } from "../src/audit/audit.ts";
import type { SessionUser } from "../src/auth/sessions.ts";
import { Cluster } from "../src/cluster/cluster.ts";
import { TaskGroups } from "../src/cluster/task-groups.ts";
import { CallRunner } from "../src/extensions/call-runner.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { MasterKey } from "../src/keys/master-key.ts";
import { createLibraryBackend } from "../src/library/backend.ts";
import type { Db } from "../src/storage/db.ts";
import { createUser } from "../src/users/service.ts";
import { openTestDb } from "./helpers/db.ts";
import { waitSubmission } from "./helpers/runtime.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const faux = fauxProvider();
const model = () => ({ provider: faux.provider.id, modelId: faux.getModel().id });

let db: Db;
let runtime: AgentRuntime;
let runtimeOptions: AgentRuntimeOptions;
let alice: SessionUser;
let bob: SessionUser;
let libraryRoot: string;

beforeAll(async () => {
	db = await openTestDb("sqlite");
	libraryRoot = await mkdtemp(join(tmpdir(), "crhs-message-delivery-"));
	const audit = new Audit(db);
	const cluster = new Cluster(db, { audit, libraryBackend: createLibraryBackend({ backend: "local" }, libraryRoot) });
	const models = new ModelConfig(db, MasterKey.generate());
	models.addProvider(faux.provider);
	await models.reload();
	runtimeOptions = {
		callRunner: new CallRunner(),
		db,
		storage: () => openNodeSqliteStorage(join(libraryRoot, "durable.sqlite"), { prefix: "pi_" }),
		models,
		cluster,
		taskGroups: new TaskGroups(db, cluster, { audit }),
		audit,
	};
	runtime = await AgentRuntime.open(runtimeOptions);
	const [a, b] = await Promise.all([
		createUser(db, { username: "alice", kind: "member", password: "password-123" }),
		createUser(db, { username: "bob", kind: "member", password: "password-123" }),
	]);
	alice = { sessionId: "delivery", userId: a.id, username: a.username, kind: "member" };
	bob = { sessionId: "delivery-bob", userId: b.id, username: b.username, kind: "member" };
});

afterAll(async () => {
	await runtime.waitForIdle();
	await runtime.close();
	await db.destroy();
	await rm(libraryRoot, { recursive: true, force: true });
});

/** The queued inputs the session's own stream reports now. */
async function pendingOf(sessionId: string): Promise<PendingInput[]> {
	let pending: PendingInput[] = [];
	const stop = await runtime.watch(sessionId, (events) => {
		for (const event of events as SessionEvent[]) {
			if (event.type === "snapshot") pending = event.snapshot.pending ?? [];
			else if (event.type === "inbox_update") pending = event.pending ?? [];
		}
	});
	stop();
	return pending;
}

/** The first text block of a message: the typed text, before the sent time the server appends. */
function firstBlockText(content: { type: string; text?: string }[] | string): string {
	if (typeof content === "string") return content;
	return content.find((block) => block.type === "text")?.text ?? "";
}

/** The text of the last user message a request carried. */
function lastUserText(context: TranscriptContext): string {
	const messages = [...context.messages].reverse();
	const message = messages.find((candidate) => candidate.role === "user");
	if (message?.role !== "user") return "";
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

async function newSession(): Promise<string> {
	const session = await runtime.createSession(alice, { model: model(), rulePreset: "yolo" });
	return session.id;
}

/** A model call the test holds open, so the session stays busy while messages are sent. */
function heldCall(): { response: FauxResponseFactory; release: () => void; started: Promise<void> } {
	const { promise: started, resolve: start } = Promise.withResolvers<void>();
	let release!: () => void;
	const gate = new Promise<AssistantMessage>((resolve) => {
		release = () => resolve(fauxAssistantMessage([fauxToolCall("list_nodes", {})], { stopReason: "toolUse" }));
	});
	// A provider call ends with the run that made it, as pi-ai's do.
	const aborted = (signal: AbortSignal | undefined) =>
		new Promise<AssistantMessage>((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(new Error("the request was aborted")), { once: true });
		});
	return {
		response: (_context, options) => {
			start();
			return Promise.race([gate, aborted(options?.signal)]);
		},
		release,
		started,
	};
}

async function waitRunning(sessionId: string): Promise<void> {
	await vi.waitFor(async () => expect((await runtime.getSession(sessionId))?.state).toBe("running"), {
		timeout: 10_000,
	});
}

async function waitIdle(sessionId: string): Promise<void> {
	await vi.waitFor(async () => expect((await runtime.getSession(sessionId))?.state).toBe("idle"), { timeout: 20_000 });
}

it("places every message the owner sends during a step at that step's boundary, in order", async () => {
	const sessionId = await newSession();
	const held = heldCall();
	const contexts: TranscriptContext[] = [];
	faux.setResponses([
		held.response,
		(context) => {
			contexts.push(context);
			return fauxAssistantMessage([fauxText("done")]);
		},
	]);
	await runtime.submit(sessionId, alice, "start", "delivery-1", {});
	await held.started;
	const liveEvents: SessionEvent[] = [];
	const unwatch = await runtime.watch(sessionId, (events) => {
		liveEvents.push(...events);
	});
	const one = await runtime.submit(sessionId, alice, "one", "delivery-2", {});
	await runtime.submit(sessionId, alice, "two", "delivery-3", {});

	// Both are queued for the boundary, and the transcript shows them while the run works.
	expect((await pendingOf(sessionId)).map((item) => item.text)).toEqual(["one", "two"]);

	held.release();
	expect(await waitSubmission(runtime, sessionId, one)).toMatchObject({ status: "done", answer: "done" });
	await waitIdle(sessionId);

	// The boundary placed both in the one request that followed the tool round.
	expect(contexts).toHaveLength(1);
	const { messages } = contexts[0] as TranscriptContext;
	const userTexts = messages.flatMap((message) => (message.role === "user" ? [firstBlockText(message.content)] : []));
	expect(userTexts.filter((text) => text === "one" || text === "two")).toHaveLength(2);
	expect(lastUserText(contexts[0] as TranscriptContext)).toContain("two");
	expect(await pendingOf(sessionId)).toEqual([]);
	const { entries } = await runtime.entriesPage(sessionId, undefined, 100);
	const inputs = entries.filter((entry) => entry.kind === "crh.user_input");
	expect(inputs.map((entry) => entry.data)).toEqual([
		{ clientId: "delivery-1", turnStart: true },
		{ clientId: "delivery-2", turnStart: false },
		{ clientId: "delivery-3", turnStart: false },
	]);
	const messagesWithUsage = entries
		.flatMap((entry) => entry.model ?? [])
		.flatMap((message) => (message.role === "assistant" && message.usage ? [message.usage.totalTokens] : []));
	expect(messagesWithUsage).toHaveLength(2);
	const total = messagesWithUsage.reduce((sum, value) => sum + value, 0);
	expect(entries.at(-1)?.turnUsage?.usage.totalTokens).toBe(total);
	await vi.waitFor(() =>
		expect(liveEvents).toContainEqual(
			expect.objectContaining({
				type: "message_end",
				entry: expect.objectContaining({
					turnUsage: expect.objectContaining({ usage: expect.objectContaining({ totalTokens: total }) }),
				}),
			}),
		),
	);
	unwatch();
	expect(await runtime.insertNow(sessionId, one, alice)).toEqual({ status: "not_queued" });
});

it("queues a shared user's message for the next turn instead of interjecting", async () => {
	const sessionId = await newSession();
	const held = heldCall();
	faux.setResponses([
		held.response,
		fauxAssistantMessage([fauxText("first")]),
		fauxAssistantMessage([fauxText("next")]),
	]);
	await runtime.submit(sessionId, alice, "start", "shared-1", {});
	await waitRunning(sessionId);
	const shared = await runtime.submit(sessionId, bob, "from bob", "shared-2", {});

	// A shared user's message is not placed mid-run: the owner's rule is the only one that steers.
	expect(await pendingOf(sessionId)).toEqual([]);
	held.release();
	expect(await waitSubmission(runtime, sessionId, shared)).toMatchObject({ status: "done" });
	await waitIdle(sessionId);
	const { entries } = await runtime.entriesPage(sessionId, undefined, 100);
	const inputs = entries.filter((entry) => entry.kind === "crh.user_input");
	expect(inputs).toHaveLength(2);
});

it("places a queued message now, ending the run it waited for", async () => {
	const sessionId = await newSession();
	const held = heldCall();
	faux.setResponses([held.response, fauxAssistantMessage([fauxText("now")])]);
	await runtime.submit(sessionId, alice, "start", "insert-1", {});
	await held.started;
	await runtime.submit(sessionId, alice, "do this now", "insert-2", {});
	const [pending] = await pendingOf(sessionId);
	if (pending === undefined) throw new Error("the message was not queued");

	expect(await runtime.insertNow(sessionId, pending.submissionId, bob)).toEqual({ status: "not_owner" });
	expect(await runtime.insertNow(sessionId, "999999999", alice)).toEqual({ status: "not_queued" });
	const silence = Jobs.prototype.silenceSessionJobs;
	const race = vi.spyOn(Jobs.prototype, "silenceSessionJobs").mockImplementationOnce(function (this: Jobs, sessions) {
		// The reservation committed. Let the old provider response arrive before cleanup calls abort.
		held.release();
		return silence.call(this, sessions);
	});
	try {
		expect(await runtime.insertNow(sessionId, pending.submissionId, alice)).toEqual({
			status: "placed",
			submissionId: pending.submissionId,
		});
	} finally {
		race.mockRestore();
	}
	await waitIdle(sessionId);

	const { entries } = await runtime.entriesPage(sessionId, undefined, 100);
	expect(entries.filter((entry) => entry.kind === "crh.user_input").map((entry) => entry.data)).toEqual([
		{ clientId: "insert-1", turnStart: true },
		{ clientId: "insert-2", turnStart: true },
	]);
	const answers = entries
		.filter((entry) => entry.kind === "pi.assistant")
		.flatMap((entry) =>
			(entry.model ?? []).flatMap((message) =>
				message.role === "assistant"
					? message.content.flatMap((block) => (block.type === "text" && "text" in block ? [block.text] : []))
					: [],
			),
		);
	expect(answers.at(-1)).toBe("now");
	expect(await pendingOf(sessionId)).toEqual([]);
});

it("recovers an interrupted delivery after reopening and preserves the original submissions", async () => {
	const sessionId = await newSession();
	const held = heldCall();
	faux.setResponses([held.response]);
	await runtime.submit(sessionId, alice, "start", "recover-start", {});
	await held.started;
	const earlier = await runtime.submit(sessionId, alice, "earlier", "recover-earlier", {});
	const clicked = await runtime.submit(sessionId, alice, "send now", "recover-clicked", {});
	const later = await runtime.submit(sessionId, alice, "later", "recover-later", {});
	const silence = vi.spyOn(Jobs.prototype, "silenceSessionJobs").mockRejectedValueOnce(new Error("stop interrupted"));
	try {
		await expect(runtime.insertNow(sessionId, clicked, alice)).rejects.toThrow("stop interrupted");
	} finally {
		silence.mockRestore();
		await runtime.close();
	}
	faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("rest answered")]);
	runtime = await AgentRuntime.open(runtimeOptions);
	for (const submissionId of [clicked, earlier, later]) {
		expect(await runtime.waitForSubmission(submissionId)).toEqual({ status: "done" });
	}
	await waitIdle(sessionId);
	const { entries } = await runtime.entriesPage(sessionId, undefined, 100);
	expect(entries.filter((entry) => entry.kind === "crh.user_input").map((entry) => entry.data)).toEqual([
		{ clientId: "recover-start", turnStart: true },
		{ clientId: "recover-clicked", turnStart: true },
		{ clientId: "recover-earlier", turnStart: true },
		{ clientId: "recover-later", turnStart: false },
	]);
});
