import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message as PiMessage, Usage as PiUsage } from "@earendil-works/pi-ai";
import type {
	CompactionStatus,
	ConversationId,
	ConversationView,
	EntryId,
	LiveState,
	EntryRecord as PiEntryRecord,
	ToolSlot as PiToolSlot,
	SubmissionId,
	TaskId,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
	startingTools,
	toConversationEvents,
	toEntryRecord,
	toMessage,
	toSnapshotEvent,
} from "../src/agent/session-events.ts";

/** A pi assistant message with every field an upgrade could add to the wire; only the WebUI's fields survive. */
const piUsage = {
	input: 3,
	output: 4,
	cacheRead: 5,
	cacheWrite: 6,
	cacheWrite1h: 7,
	reasoning: 2,
	totalTokens: 18,
	cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
} satisfies PiUsage;

const piAssistant = {
	role: "assistant",
	content: [
		{ type: "text", text: "hi", textSignature: "text-signature" },
		{ type: "thinking", thinking: "hmm", thinkingSignature: "thinking-signature", redacted: true },
		{
			type: "toolCall",
			id: "call-1",
			name: "exec",
			arguments: { cmd: "true" },
			thoughtSignature: "sig",
			namespace: "ns",
		},
	],
	api: "faux",
	provider: "faux",
	model: "faux/model",
	responseModel: "response-model",
	responseId: "response-id",
	providerThinkingLevel: "high",
	thinkingLevel: "high",
	usage: piUsage,
	stopReason: "stop",
	errorMessage: "boom",
	rawStopReason: "end_turn",
	endTurn: true,
	timestamp: 10,
	durationMs: 5,
} satisfies AssistantMessage;

const wireUsage = {
	input: 3,
	output: 4,
	cacheRead: 5,
	cacheWrite: 6,
	totalTokens: 18,
	cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
};

const wireAssistant = {
	role: "assistant" as const,
	content: [
		{ type: "text" as const, text: "hi" },
		{ type: "thinking" as const, thinking: "hmm", redacted: true },
		{ type: "toolCall" as const, id: "call-1", name: "exec", arguments: { cmd: "true" } },
	],
	usage: wireUsage,
	stopReason: "stop",
	errorMessage: "boom",
	timestamp: 10,
	durationMs: 5,
};

const piEntry: PiEntryRecord = {
	id: 42 as EntryId,
	conversationId: 7 as ConversationId,
	kind: "pi.assistant",
	model: [piAssistant],
	data: { nested: [1, { ok: true }] },
	head: 1 as EntryId,
	byTaskId: 3 as TaskId,
};

const piToolSlot: PiToolSlot = {
	callId: "call-1",
	name: "exec",
	status: "running",
	output: "line",
	droppedBytes: 10,
	droppedLines: 2,
	details: { state: "working" },
	diagnostics: [{ severity: "warn", message: "slow", code: "slow" }],
	taskId: 4 as TaskId,
	entry: 42 as EntryId,
};

const piCompaction: CompactionStatus = {
	taskId: 9 as CompactionStatus["taskId"],
	trigger: "manual",
	blocking: false,
	attempt: 1,
	retry: { at: 100, error: "again" },
};

const NESTED_TOOL = {
	callId: "call-1/0",
	name: "inner",
	status: "running" as const,
	parentCallId: "call-1",
	parentTaskId: 4 as TaskId,
	taskId: 5 as TaskId,
	arguments: { a: 1 },
	output: "nested",
};

function view(live: LiveState = {}, entries: ConversationView["entries"] = []): ConversationView {
	return {
		conversation: { id: 7 as ConversationId },
		entries,
		docs: { "pi.live": live as Record<string, JsonValue> },
	};
}

describe("conversation view projection", () => {
	it("wraps a Pi view and copies only the wire fields", () => {
		const state = view(
			{
				run: { taskId: 3 as TaskId, inputs: [1 as SubmissionId], turns: 0 },
				generation: {
					attempt: 1,
					message: piAssistant,
					retry: { at: 2, error: "retrying" },
					deferred: { pollAt: 3 },
				},
				tools: [piToolSlot],
				nestedTools: [NESTED_TOOL],
				compactions: [piCompaction],
				compactionFailure: { taskId: piCompaction.taskId, trigger: "manual", error: "failed" },
			},
			[piEntry],
		);
		const current = {
			...state,
			docs: {
				...state.docs,
				"pi.inbox": { items: [{ id: 2, mode: "steer" }] },
				"pi.agent": { model: { provider: "faux", modelId: "faux/model" } },
				"pi.usage": { models: { "faux/model": piUsage }, tools: {} },
			},
		};
		expect(toSnapshotEvent(current, current.entries, null, new Map(), [])).toEqual({
			type: "snapshot",
			snapshot: {
				entries: [{ id: 42, kind: "pi.assistant", model: [wireAssistant], data: { nested: [1, { ok: true }] } }],
				historyCursor: null,
				run: { inputs: [1] },
				generation: { attempt: 1, message: wireAssistant, retry: { at: 2, error: "retrying" } },
				tools: [
					{
						callId: "call-1",
						name: "exec",
						status: "running",
						output: "line",
						details: { state: "working" },
						entry: 42,
					},
				],
				inbox: [{ id: 2, mode: "steer" }],
				pending: [],
				usage: { models: { "faux/model": wireUsage }, tools: {} },
				compactions: [{ taskId: 9, reason: "manual", blocking: false, attempt: 1, retry: { at: 100, error: "again" } }],
			},
		});
	});

	it("copies a message block by block, dropping provider signatures and unknown extras", () => {
		const user: PiMessage = {
			role: "user",
			content: [
				{ type: "text", text: "look", textSignature: "sig" },
				{ type: "image", data: "BASE64", mimeType: "image/png" },
			],
			timestamp: 5,
		};
		expect(toMessage(user)).toEqual({
			role: "user",
			content: [{ type: "text", text: "look" }, { type: "image" }],
			timestamp: 5,
		});
		expect(toMessage(piAssistant)).toEqual(wireAssistant);
	});

	it("copies running tool events without task ids or diagnostics", () => {
		const events = toConversationEvents({
			before: view(),
			after: view({ tools: [piToolSlot] }),
			entries: [],
			ops: [],
			turnUsages: new Map(),
			toolArgs: new Map([["call-1", { cmd: "true" }]]),
		});
		expect(events).toEqual([
			{ type: "tool_execution_start", toolCallId: "call-1", toolName: "exec", args: { cmd: "true" } },
			{
				type: "tool_execution_update",
				toolCallId: "call-1",
				toolName: "exec",
				output: { set: "line" },
				details: { state: "working" },
			},
		]);
	});

	it.each(["same run", "next run"])("loads arguments when a different task reuses a call id in the %s", (scope) => {
		const run = { taskId: 3 as TaskId, inputs: [1 as SubmissionId], turns: 0 };
		const before = view({ run, tools: [piToolSlot] });
		const nextSlot = { ...piToolSlot, taskId: 5 as TaskId };
		const after = view({
			run: scope === "same run" ? run : { ...run, taskId: 6 as TaskId, inputs: [2 as SubmissionId] },
			tools: [nextSlot],
		});
		expect(startingTools(before, before)).toEqual([]);
		expect(startingTools(before, after)).toEqual([nextSlot]);
		expect(
			toConversationEvents({
				before,
				after,
				entries: [],
				ops: [],
				turnUsages: new Map(),
				toolArgs: new Map([[nextSlot.callId, { cmd: "second" }]]),
			}),
		).toContainEqual({
			type: "tool_execution_start",
			toolCallId: nextSlot.callId,
			toolName: nextSlot.name,
			args: { cmd: "second" },
		});
	});

	it("converts an entry's model messages and data explicitly", () => {
		expect(toEntryRecord(piEntry)).toEqual({
			id: 42,
			kind: "pi.assistant",
			model: [wireAssistant],
			data: { nested: [1, { ok: true }] },
		});
	});

	it("projects folded text deltas and falls back to an explicit sanitized message on replacement", () => {
		const before = view({ generation: { attempt: 1, message: piAssistant } });
		const message = {
			...piAssistant,
			content: [{ type: "text", text: "hi again", textSignature: "secret" }, ...piAssistant.content.slice(1)],
		} satisfies AssistantMessage;
		const after = view({ generation: { attempt: 1, message } });
		const ops = [["a", ["docs", "pi.live", "generation", "message", "content", 0, "text"], " again"]] as const;
		expect(toConversationEvents({ before, after, entries: [], ops, turnUsages: new Map() })).toEqual([
			{ type: "message_update", usage: wireUsage, changes: [{ type: "text_delta", contentIndex: 0, delta: " again" }] },
		]);
		expect(toConversationEvents({ before, after, entries: [], ops: [["r", {}]], turnUsages: new Map() })).toEqual([
			{ type: "message_update", usage: wireUsage, changes: [{ type: "message", message: toMessage(message) }] },
		]);
	});

	it("settles a streamed reply before ending its run and ignores otherwise unused document changes", () => {
		const before = view({
			run: { taskId: 3 as TaskId, inputs: [1 as SubmissionId], turns: 0 },
			generation: { attempt: 1, message: piAssistant },
		});
		const after = { ...view(), docs: { "pi.agent": {}, "some.private.document": { secret: true } } };
		expect(
			toConversationEvents({ before, after, entries: [piEntry], ops: [], turnUsages: new Map() }).map(
				(event) => event.type,
			),
		).toEqual(["message_end", "turn_end", "run_end"]);
	});

	it("keeps complete runs in order when a single frame folds multiple run boundaries", () => {
		const input: PiEntryRecord = { id: 40 as EntryId, conversationId: piEntry.conversationId, kind: "crh.user_input" };
		const nextInput = { ...input, id: 50 as EntryId };
		const nextReply = { ...piEntry, id: 51 as EntryId };
		const codes = toConversationEvents({
			before: view(),
			after: view(),
			entries: [input, piEntry, nextInput, nextReply],
			ops: [],
			turnUsages: new Map(),
		})
			.filter((event) => event.type === "run_start" || event.type === "run_end" || event.type === "message_end")
			.map((event) => (event.type === "message_end" ? event.entry.id : event.type));
		expect(codes).toEqual(["run_start", 42, "run_end", "run_start", 51, "run_end"]);
	});
});
