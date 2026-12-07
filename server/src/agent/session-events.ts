/* Project the Durable conversation view onto the CRH wire protocol. Provider and task metadata stay server-side. */
import type {
	Block,
	EntryRecord,
	Json,
	JsonObject,
	Message,
	MessageChange,
	PendingInput,
	SessionEvent,
	SnapshotCompaction,
	SnapshotEvent,
	SnapshotState,
	TurnUsage,
	Usage,
	UsageState,
} from "@crh/api";
import type { Op, Path } from "@earendil-works/chord/delta";
import type {
	AssistantMessage,
	ImageContent,
	JsonValue,
	JsonObject as PiJsonObject,
	Message as PiMessage,
	Usage as PiUsage,
	TextContent,
} from "@earendil-works/pi-ai";
import type {
	CompactionStatus,
	ConversationView,
	InboxState,
	LiveRun,
	LiveState,
	NestedToolSlot,
	EntryRecord as PiEntryRecord,
	ToolSlot as PiToolSlot,
	UsageState as PiUsageState,
} from "@earendil-works/pi-durable";
import { isTurnStart } from "./turn-usage.ts";

const EMPTY_USAGE: PiUsageState = { models: {}, tools: {} };

function liveState(view: ConversationView): LiveState {
	return (view.docs["pi.live"] as LiveState | undefined) ?? {};
}

export function conversationFailure(view: ConversationView): SessionEvent | undefined {
	const failure = liveState(view).runFailure;
	if (failure === undefined || failure.reason === "aborted" || failure.reason === "reset") return undefined;
	return {
		type: "task_failed",
		taskId: failure.taskId,
		kind: "pi.generation",
		message: failure.detail ?? failure.reason,
	};
}

export function conversationInbox(view: ConversationView): InboxState | undefined {
	return view.docs["pi.inbox"] as InboxState | undefined;
}

function conversationUsage(view: ConversationView): PiUsageState | undefined {
	return view.docs["pi.usage"] as PiUsageState | undefined;
}

function inboxItems(view: ConversationView): SnapshotState["inbox"] {
	return conversationInbox(view)?.items.map(({ id, mode }) => ({ id, mode })) ?? [];
}

export function toSnapshotEvent(
	view: ConversationView,
	entries: readonly PiEntryRecord[],
	historyCursor: string | null,
	turnUsages: ReadonlyMap<number, TurnUsage>,
	pending: PendingInput[],
): SnapshotEvent {
	const live = liveState(view);
	return {
		type: "snapshot",
		snapshot: {
			entries: entries.map((entry) => toEntryRecord(entry, turnUsages.get(Number(entry.id)))),
			historyCursor,
			...(live.run === undefined ? {} : { run: { inputs: [...live.run.inputs] } }),
			...(live.generation === undefined ? {} : { generation: toGeneration(live.generation) }),
			tools: (live.tools ?? []).map(toToolSlot),
			inbox: inboxItems(view),
			pending,
			usage: toUsageState(conversationUsage(view) ?? EMPTY_USAGE),
			compactions: (live.compactions ?? []).map(toSnapshotCompaction),
		},
	};
}

type Slot = PiToolSlot | NestedToolSlot;

function slotMap(live: LiveState): ReadonlyMap<string, Slot> {
	return new Map([...(live.tools ?? []), ...(live.nestedTools ?? [])].map((slot) => [slot.callId, slot]));
}

function slotEvent(slot: Slot) {
	return {
		toolCallId: slot.callId,
		toolName: slot.name,
		...("parentCallId" in slot ? { parentToolCallId: slot.parentCallId } : {}),
	};
}

function isSameRun(prev: LiveRun | undefined, next: LiveRun | undefined): boolean {
	// The generation task can hand off and afterRun can empty its inputs. The first entry stays fixed.
	return (
		prev !== undefined &&
		next !== undefined &&
		(prev.taskId === next.taskId ||
			(prev.first !== undefined && prev.first === next.first) ||
			(prev.inputs[0] !== undefined && prev.inputs[0] === next.inputs[0]))
	);
}

function previousToolSlot(slot: Slot, prevSlot: Slot | undefined): Slot | undefined {
	// A model can reuse a call id for a different task even inside one run.
	return prevSlot?.taskId === slot.taskId ? prevSlot : undefined;
}

function toolStarted(slot: Slot, prevSlot: Slot | undefined): boolean {
	return slot.status === "running" && prevSlot?.status !== "running";
}

export function startingTools(before: ConversationView, after: ConversationView): PiToolSlot[] {
	const prevLive = liveState(before);
	const live = liveState(after);
	const prevTools = isSameRun(prevLive.run, live.run)
		? new Map(prevLive.tools?.map((slot) => [slot.callId, slot]))
		: undefined;
	return live.tools?.filter((slot) => toolStarted(slot, previousToolSlot(slot, prevTools?.get(slot.callId)))) ?? [];
}

type ConversationChanges = {
	before: ConversationView;
	after: ConversationView;
	entries: readonly PiEntryRecord[];
	ops: readonly Op[];
	turnUsages: ReadonlyMap<number, TurnUsage>;
	pending?: PendingInput[];
	toolArgs?: ReadonlyMap<string, PiJsonObject>;
};

export function toConversationEvents({
	before,
	after,
	entries,
	ops,
	turnUsages,
	pending,
	toolArgs,
}: ConversationChanges): SessionEvent[] {
	const events: SessionEvent[] = [];
	const prevLive = liveState(before);
	const live = liveState(after);
	const prevSlots = slotMap(prevLive);
	const slots = slotMap(live);
	const prevRun = prevLive.run;
	const run = live.run;
	const sameRun = isSameRun(prevRun, run);
	const prevGeneration = prevLive.generation;
	const resultCalls = new Set<string>();
	let activeInputs = prevRun?.inputs;
	let currentRunAnnounced = sameRun;
	let hasStreamedAssistant = prevGeneration?.message !== undefined;
	let appendedAssistant = false;
	const endRun = () => {
		if (activeInputs === undefined) return;
		events.push({ type: "turn_end" }, { type: "run_end", inputs: [...activeInputs] });
		activeInputs = undefined;
		hasStreamedAssistant = false;
	};
	const startRun = (inputs: LiveRun["inputs"]) => {
		endRun();
		activeInputs = inputs;
		events.push({ type: "run_start", inputs: [...inputs] }, { type: "turn_start" });
	};
	for (const entry of entries) {
		if (!currentRunAnnounced && run?.first !== undefined && entry.id >= run.first) {
			startRun(run.inputs);
			currentRunAnnounced = true;
		} else if (!currentRunAnnounced && isTurnStart(entry) && entry.id !== prevRun?.first) {
			// A whole run can fit inside a folded frame. Its input still marks the boundary.
			startRun([]);
		}
		const wire = toEntryRecord(entry, turnUsages.get(Number(entry.id)));
		const message = entry.model?.[0];
		if (message?.role === "toolResult") {
			const slot = slots.get(message.toolCallId) ?? prevSlots.get(message.toolCallId);
			events.push({
				type: "tool_execution_end",
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				...(slot && "parentCallId" in slot ? { parentToolCallId: slot.parentCallId } : {}),
				entry: wire,
			});
			resultCalls.add(message.toolCallId);
		}
		if (message !== undefined) {
			if (message.role !== "assistant" || !hasStreamedAssistant) {
				events.push({ type: "message_start", message: toMessage(message) });
			}
			if (message.role === "assistant") {
				appendedAssistant = true;
				hasStreamedAssistant = false;
			}
		}
		events.push({ type: message === undefined ? "entry_appended" : "message_end", entry: wire });
	}

	for (const [callId, slot] of prevSlots) {
		const next = slots.get(callId);
		if (
			slot.status !== "done" &&
			!resultCalls.has(callId) &&
			(next === undefined || next.status === "done" || previousToolSlot(next, slot) === undefined)
		) {
			events.push({ type: "tool_execution_end", ...slotEvent(slot) });
		}
	}
	if (!currentRunAnnounced) {
		if (run === undefined) endRun();
		else startRun(run.inputs);
	}

	events.push(...toolProgressEvents(slots, sameRun ? prevSlots : undefined, toolArgs));
	const changedRun = !sameRun && (run !== undefined || prevRun !== undefined);
	events.push(...generationEvents(prevGeneration, live.generation, changedRun || appendedAssistant, ops));
	events.push(...compactionEvents(prevLive, live));
	if (prevLive.runFailure?.taskId !== live.runFailure?.taskId) {
		const failure = conversationFailure(after);
		if (failure !== undefined) events.push(failure);
	}
	if (pending !== undefined) events.push({ type: "inbox_update", items: inboxItems(after), pending });
	const usage = conversationUsage(after);
	if (usage !== conversationUsage(before))
		events.push({ type: "usage_changed", usage: toUsageState(usage ?? EMPTY_USAGE) });
	return events;
}

function toolProgressEvents(
	slots: ReadonlyMap<string, Slot>,
	prevSlots: ReadonlyMap<string, Slot> | undefined,
	toolArgs: ConversationChanges["toolArgs"],
): SessionEvent[] {
	const events: SessionEvent[] = [];
	for (const [callId, slot] of slots) {
		const prevSlot = previousToolSlot(slot, prevSlots?.get(callId));
		if (slot.status === "done") continue;
		if (toolStarted(slot, prevSlot)) {
			const args = toolArgs?.get(callId) ?? ("arguments" in slot ? slot.arguments : {});
			events.push({ type: "tool_execution_start", ...slotEvent(slot), args: toJsonObject(args) });
		}
		if (slot.output !== prevSlot?.output || slot.details !== prevSlot?.details) {
			const output = slot.output ?? "";
			const prevOutput = prevSlot?.output ?? "";
			events.push({
				type: "tool_execution_update",
				...slotEvent(slot),
				...(slot.output === prevSlot?.output
					? {}
					: {
							output:
								prevOutput !== "" && output.startsWith(prevOutput)
									? { trimStart: 0, append: output.slice(prevOutput.length) }
									: { set: output },
						}),
				...(slot.details === prevSlot?.details ? {} : { details: toJson(slot.details ?? null) }),
			});
		}
	}
	return events;
}

function generationEvents(
	prevGeneration: LiveState["generation"],
	generation: LiveState["generation"],
	resetPartial: boolean,
	ops: readonly Op[],
): SessionEvent[] {
	const events: SessionEvent[] = [];
	const partial = generation?.message;
	const prevPartial = resetPartial ? undefined : prevGeneration?.message;
	if (partial !== undefined && prevPartial === undefined) {
		events.push({ type: "message_start", message: toMessage(partial) });
	} else if (partial !== undefined && prevPartial !== undefined && partial !== prevPartial) {
		events.push({
			type: "message_update",
			usage: toUsage(partial.usage),
			changes: messageChanges(ops, prevPartial, partial),
		});
	}
	if (generation?.retry === undefined) {
		if (prevGeneration?.retry !== undefined) events.push({ type: "auto_retry_end", attempt: prevGeneration.attempt });
	} else if (generation.retry !== prevGeneration?.retry) {
		events.push({
			type: "auto_retry_start",
			attempt: generation.attempt,
			at: generation.retry.at,
			errorMessage: generation.retry.error,
		});
	}
	return events;
}

function compactionEvents(prevLive: LiveState, live: LiveState): SessionEvent[] {
	const events: SessionEvent[] = [];
	for (const compaction of prevLive.compactions ?? []) {
		if (live.compactions?.some((item) => item.taskId === compaction.taskId)) continue;
		const failure = live.compactionFailure;
		events.push({
			type: "compaction_end",
			taskId: compaction.taskId,
			reason: compaction.trigger,
			...(failure?.taskId === compaction.taskId ? { error: failure.error } : {}),
		});
	}
	for (const compaction of live.compactions ?? []) {
		if (!prevLive.compactions?.some((item) => item.taskId === compaction.taskId)) {
			events.push({
				type: "compaction_start",
				taskId: compaction.taskId,
				reason: compaction.trigger,
				blocking: compaction.blocking,
			});
		}
	}
	return events;
}

const MESSAGE_PATH: Path = ["docs", "pi.live", "generation", "message"];

function startsWith(path: Path, prefix: Path): boolean {
	return prefix.length <= path.length && prefix.every((part, index) => part === path[index]);
}

/** Forward append operations as deltas even when the watch folded multiple commits. */
function messageChanges(ops: readonly Op[], previous: AssistantMessage, message: AssistantMessage): MessageChange[] {
	const replacement = (): MessageChange[] => [{ type: "message", message: toMessage(message) }];
	const changes = new Map<number, MessageChange[]>();
	const whole = new Set<number>();
	let length = previous.content.length;
	for (const op of ops) {
		if (op[0] === "r") return replacement();
		const path = op[1];
		if (!startsWith(path, MESSAGE_PATH)) {
			if (startsWith(MESSAGE_PATH, path)) return replacement();
			continue;
		}
		const [prop, index, field, ...tail] = path.slice(MESSAGE_PATH.length);
		if (prop === "usage") continue;
		if (prop !== "content") return replacement();
		if (index === undefined) {
			if (op[0] !== "p" || op[2] !== length || op[3] !== 0) return replacement();
			length += op[4].length;
			for (let i = op[2]; i < op[2] + op[4].length; i++) {
				const block = message.content[i];
				if (block === undefined) return replacement();
				const type =
					block.type === "text" ? "text_start" : block.type === "thinking" ? "thinking_start" : "toolcall_start";
				changes.set(i, [{ type, contentIndex: i, block: toBlock(block) }]);
				whole.add(i);
			}
			continue;
		}
		if (typeof index !== "number") return replacement();
		if (whole.has(index)) continue;
		const deltas = changes.get(index) ?? [];
		if (op[0] === "a" && tail.length === 0 && (field === "text" || field === "thinking")) {
			deltas.push({ type: field === "text" ? "text_delta" : "thinking_delta", contentIndex: index, delta: op[2] });
		} else if (op[0] === "a" && field === "arguments") {
			deltas.push({ type: "toolcall_delta", contentIndex: index, path: tail, delta: op[2] });
		} else {
			const block = message.content[index];
			if (block === undefined) return replacement();
			changes.set(index, [{ type: "block", contentIndex: index, block: toBlock(block) }]);
			whole.add(index);
			continue;
		}
		changes.set(index, deltas);
	}
	return [...changes.values()].flat();
}

/** One pi entry as the WebUI's EntryRecord: identity, kind, model messages, data and the turn's usage only. */
export function toEntryRecord(entry: PiEntryRecord, turnUsage?: TurnUsage): EntryRecord {
	const data = entry.data === undefined ? undefined : toJson(entry.data);
	if (entry.kind === "crh.user_input" && data !== null && typeof data === "object" && !Array.isArray(data)) {
		delete data.goalOwner;
	}
	return {
		id: entry.id,
		kind: entry.kind,
		...(entry.model === undefined ? {} : { model: entry.model.map(toMessage) }),
		...(data === undefined ? {} : { data }),
		...(turnUsage === undefined ? {} : { turnUsage }),
	};
}

/** One pi-ai message as the wire Message: provider/model bookkeeping and raw signatures stay inside. */
export function toMessage(message: PiMessage): Message {
	switch (message.role) {
		case "user":
			return {
				role: "user",
				content: typeof message.content === "string" ? message.content : toContentBlocks(message.content),
				...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
			};
		case "assistant":
			return {
				role: "assistant",
				content: message.content.map(toBlock),
				...(message.usage === undefined ? {} : { usage: toUsage(message.usage) }),
				...(message.stopReason === undefined ? {} : { stopReason: message.stopReason }),
				...(message.errorMessage === undefined ? {} : { errorMessage: message.errorMessage }),
				...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
				...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
			};
		case "toolResult":
			return {
				role: "toolResult",
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				content: toContentBlocks(message.content),
				...(message.details === undefined ? {} : { details: toJson(message.details) }),
				isError: message.isError,
				...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
				...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
			};
		case "system":
			return {
				role: "system",
				content: typeof message.content === "string" ? message.content : toContentBlocks(message.content),
			};
		default: {
			const _exhaustive: never = message;
			throw new Error(`unhandled pi message: ${JSON.stringify(_exhaustive)}`);
		}
	}
}

type PiGeneration = NonNullable<LiveState["generation"]>;

function toGeneration(generation: PiGeneration): NonNullable<SnapshotState["generation"]> {
	return {
		attempt: generation.attempt,
		...(generation.message === undefined ? {} : { message: toMessage(generation.message) }),
		...(generation.retry === undefined ? {} : { retry: { at: generation.retry.at, error: generation.retry.error } }),
	};
}

/** One assistant content block; an unknown pi block type becomes the wire's open `{ type: string }` form. */
function toBlock(block: AssistantMessage["content"][number]): Block {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };
		case "thinking":
			return {
				type: "thinking",
				thinking: block.thinking,
				...(block.redacted === undefined ? {} : { redacted: block.redacted }),
			};
		case "toolCall":
			return {
				type: "toolCall",
				id: block.id,
				name: block.name,
				arguments: toJsonObject(block.arguments),
				...(block.argumentsError === undefined ? {} : { argumentsError: block.argumentsError }),
			};
		default:
			return { type: (block as { type: string }).type };
	}
}

/** A user or tool-result content block. An image keeps only its type: the WebUI renders a placeholder, not pixels. */
function toContentBlocks(content: readonly (TextContent | ImageContent)[]): { type: string; text?: string }[] {
	return content.map((block) => {
		switch (block.type) {
			case "text":
				return { type: "text", text: block.text };
			case "image":
				return { type: "image" };
			default:
				return { type: (block as { type: string }).type };
		}
	});
}

function toUsage(usage: PiUsage): Usage {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		totalTokens: usage.totalTokens,
		cost: {
			input: usage.cost.input,
			output: usage.cost.output,
			cacheRead: usage.cost.cacheRead,
			cacheWrite: usage.cost.cacheWrite,
			total: usage.cost.total,
		},
	};
}

function toUsageState(state: PiUsageState): UsageState {
	const models: Record<string, Usage> = {};
	for (const [model, usage] of Object.entries(state.models)) models[model] = toUsage(usage);
	const tools: Record<string, Usage> = {};
	for (const [tool, usage] of Object.entries(state.tools)) tools[tool] = toUsage(usage);
	return { models, tools };
}

function toToolSlot(slot: PiToolSlot): SnapshotState["tools"][number] {
	return {
		callId: slot.callId,
		name: slot.name,
		status: slot.status === "sleeping" || slot.status === "waiting" ? "pending" : slot.status,
		...(slot.output === undefined ? {} : { output: slot.output }),
		...(slot.details === undefined ? {} : { details: toJson(slot.details) }),
		...(slot.entry === undefined ? {} : { entry: slot.entry }),
	};
}

function toSnapshotCompaction(compaction: CompactionStatus): SnapshotCompaction {
	return {
		taskId: compaction.taskId,
		reason: compaction.trigger,
		blocking: compaction.blocking,
		attempt: compaction.attempt,
		...(compaction.retry === undefined ? {} : { retry: { at: compaction.retry.at, error: compaction.retry.error } }),
	};
}

/** A pi JSON value as the wire's JSON: a fresh tree, never a pi object the caller could still mutate. */
function toJson(value: JsonValue): Json {
	if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) return value.map((item) => toJson(item));
	const object: JsonObject = {};
	for (const [key, item] of Object.entries(value)) object[key] = toJson(item);
	return object;
}

function toJsonObject(value: PiJsonObject): JsonObject {
	const object: JsonObject = {};
	for (const [key, item] of Object.entries(value)) object[key] = toJson(item);
	return object;
}
