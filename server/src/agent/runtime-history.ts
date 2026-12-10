import type { SessionEntriesPage, SessionOutlinePage, SessionOutlineTurn, TurnUsage } from "@crh/api";
import { type Context, withAbortSignal, withCancel } from "@earendil-works/chord/context";
import type { JsonObject as PiJsonObject } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationView,
	type Cursor,
	type EntryId,
	type EntryRecord as PiEntryRecord,
	type TaskId,
	ToolTask,
	type ToolTaskCheckpoint,
	type ToolTaskInput,
} from "@earendil-works/pi-durable";
import { getServerLogger } from "../logging/logging.ts";
import type { SessionRow } from "../sessions/session-chain.ts";
import { encodeCursor } from "../util/cursor.ts";
import { UserError } from "../util/errors.ts";
import { pendingInputs } from "./pending-inputs.ts";
import { type ReviewHistoryEntry, type ReviewToolCallRecord, reviewHistoryEntries } from "./review-history.ts";
import type { RuntimeHost, SessionEvent } from "./runtime-core.ts";
import { conversationOf, loadConversation, loadSession } from "./runtime-core.ts";
import {
	conversationFailure,
	conversationInbox,
	startingTools,
	toConversationEvents,
	toEntryRecord,
	toSnapshotEvent,
} from "./session-events.ts";
import { isFinalAssistantEntry, isTurnStart, MAX_TURN_USAGE_ENTRIES, turnUsageOfEntries } from "./turn-usage.ts";

const log = getServerLogger("agent");

/** Entries a snapshot carries; older ones are paged through `GET /api/sessions/:id/entries`. */
const SNAPSHOT_ENTRIES = 100;

/** Whether a pi message is shown in the chat; the system prompt and tool schemas are not. */
function isShownMessage(message: { readonly role?: string }): boolean {
	return message.role !== "system";
}

/** System messages (the prompt and tool schemas) are not shown in the chat; neither is the entry that holds them. */
function isShownEntry(entry: { readonly model?: readonly { readonly role?: string }[] }): boolean {
	return (entry.model ?? []).every(isShownMessage);
}

/**
 * Streams the session's events: `onEvents` first gets a snapshot event, then batches as commits land.
 * Returns a function that stops the stream.
 */
export async function watch(
	host: RuntimeHost,
	sessionId: string,
	onEvents: (events: SessionEvent[]) => Promise<void> | void,
	signal?: AbortSignal,
	onWatchEnded?: () => void,
) {
	const { row, conversation } = await loadConversation(host, sessionId);
	const { context, cancel } = withCancel(signal ? withAbortSignal(signal, host.context) : host.context);
	const stream = await conversation.watch(context, { min: SNAPSHOT_ENTRIES, max: SNAPSHOT_ENTRIES * 2 });
	let previous = stream.value;
	let unsubscribe: (() => void) | undefined;
	const stop = () => {
		unsubscribe?.();
		void stream.stop();
		cancel();
	};
	void stream.closed.then((end) => {
		unsubscribe?.();
		cancel();
		if (end.kind !== "stopped" && end.kind !== "aborted") onWatchEnded?.();
	});
	try {
		const snapshot = await snapshotEvent(host, row, conversation, previous, context);
		if (context.abortSignal?.aborted) return stop;
		const failure = conversationFailure(previous);
		await onEvents(failure === undefined ? [snapshot] : [snapshot, failure]);
		if (context.abortSignal?.aborted) return stop;
		unsubscribe = host.signals.subscribe(sessionId, (event) => {
			void Promise.resolve()
				.then(() => {
					if (!context.abortSignal?.aborted) return onEvents([event]);
				})
				.catch(() => {});
		});
		const goal = await host.goals.get(host, sessionId);
		if (context.abortSignal?.aborted) return stop;
		if (goal) await onEvents([{ type: "goal.changed", goal }]);
		if (context.abortSignal?.aborted) return stop;
		stream.start(async (change) => {
			// A failed view is followed by a root replacement. Keep our last delivered view for backfill.
			if (change.kind !== "value" || context.abortSignal?.aborted) return;
			try {
				const view = change.value;
				const entries = (await appendedEntries(conversation, previous, view, context)).filter(isShownEntry);
				const turnUsages = await liveTurnUsages(conversation, row, entries, context);
				const inbox = conversationInbox(view);
				const pending = inbox !== conversationInbox(previous) ? pendingInputs(inbox) : undefined;
				const toolArgs = await startingToolArgs(host.harness(), previous, view, entries, context);
				const events = toConversationEvents({
					before: previous,
					after: view,
					entries,
					ops: change.ops,
					turnUsages,
					pending,
					toolArgs,
				});
				previous = view;
				if (!context.abortSignal?.aborted && events.length > 0) await onEvents(events);
			} catch (error) {
				if (!context.abortSignal?.aborted) throw error;
			}
		});
		return stop;
	} catch (error) {
		const cancelled = context.abortSignal?.aborted;
		stop();
		if (cancelled) return stop;
		throw error;
	}
}

async function startingToolArgs(
	harness: ReturnType<RuntimeHost["harness"]>,
	before: ConversationView,
	after: ConversationView,
	entries: readonly PiEntryRecord[],
	context: Context,
): Promise<Map<string, PiJsonObject>> {
	context.abortSignal?.throwIfAborted();
	const args = new Map<string, PiJsonObject>();
	await Promise.all(
		startingTools(before, after).map(async (slot) => {
			if (slot.taskId === undefined) return;
			const task = await harness.getTask(slot.taskId, context);
			if (task?.kind !== ToolTask.definition.name) return;
			const checkpoint =
				"checkpoint" in task.state ? (task.state.checkpoint as ToolTaskCheckpoint | undefined) : undefined;
			if (checkpoint?.phase === "execute" || checkpoint?.phase === "parked") {
				args.set(slot.callId, checkpoint.arguments);
				return;
			}
			const input = task.input as ToolTaskInput;
			if (input.kind === "nested") {
				args.set(slot.callId, input.call.arguments);
				return;
			}
			// A folded frame can move the originating assistant message out of the window.
			const assistant =
				after.entries.find((entry) => entry.id === input.assistant) ??
				entries.find((entry) => entry.id === input.assistant);
			const call = assistant?.model
				?.flatMap((message) => (message.role === "assistant" ? message.content : []))
				.find((block) => block.type === "toolCall" && block.id === input.callId);
			if (call?.type === "toolCall") args.set(slot.callId, call.arguments);
		}),
	);
	return args;
}

/** A folded frame may have dropped entries from the bounded watch window. Read just that gap. */
async function appendedEntries(
	conversation: Conversation,
	before: ConversationView,
	after: ConversationView,
	context: Context,
): Promise<PiEntryRecord[]> {
	const last = before.entries.at(-1)?.id ?? before.before;
	const entries: PiEntryRecord[] = [];
	if (after.before !== undefined && (last === undefined || last < after.before)) {
		let cursor: Cursor | undefined = last === undefined ? undefined : { after: Number(last), order: "ascending" };
		do {
			context.abortSignal?.throwIfAborted();
			const page = await conversation.entries(
				{ order: "ascending", maxEntryId: after.before },
				SNAPSHOT_ENTRIES,
				cursor,
				context,
			);
			entries.push(...page.items);
			cursor = page.next;
		} while (cursor !== undefined);
	}
	entries.push(...after.entries.filter((entry) => last === undefined || entry.id > last));
	return entries;
}

/** Entries one backward read asks for while completing the turn that starts before a page. */
const TURN_USAGE_READ_PAGE = 100;

/**
 * The usage of each turn whose final reply is in `entries`, keyed by that entry's id (doc/design/webui.md
 * "Message rendering"). A page can start inside a turn: its oldest segment is completed by reading older
 * entries, up to `MAX_TURN_USAGE_ENTRIES`; a longer turn gets no badge. Subagent sessions get none.
 */
async function turnUsageByEntry(
	conversation: Conversation,
	row: SessionRow,
	entries: readonly PiEntryRecord[],
	context: Context,
): Promise<Map<number, TurnUsage>> {
	const result = new Map<number, TurnUsage>();
	if (row.parent_session_id !== null || entries.length === 0) return result;
	const segments: { entries: PiEntryRecord[]; startsBefore: boolean }[] = [];
	for (const entry of entries) {
		const last = segments[segments.length - 1];
		if (last === undefined || isTurnStart(entry)) {
			segments.push({ entries: [entry], startsBefore: last === undefined && !isTurnStart(entry) });
		} else {
			last.entries.push(entry);
		}
	}
	for (const segment of segments) {
		const final = [...segment.entries].reverse().find(isFinalAssistantEntry);
		if (final === undefined) continue;
		// The starting input is not a model call, so it is not one of the turn's usage entries.
		const turnEntries = segment.startsBefore ? [...segment.entries] : segment.entries.slice(1);
		let complete = !segment.startsBefore;
		let cursor: Cursor | undefined = segment.startsBefore
			? { after: Number(segment.entries[0]?.id), order: "descending" }
			: undefined;
		while (!complete && turnEntries.length <= MAX_TURN_USAGE_ENTRIES) {
			context.abortSignal?.throwIfAborted();
			const page = await conversation.entries({ order: "descending" }, TURN_USAGE_READ_PAGE, cursor, context);
			for (const entry of page.items) {
				if (!isShownEntry(entry)) continue;
				if (isTurnStart(entry)) {
					complete = true;
					break;
				}
				turnEntries.push(entry);
				if (turnEntries.length > MAX_TURN_USAGE_ENTRIES) break;
			}
			if (complete) break;
			if (!page.next) {
				// The conversation starts here: the turn has no earlier entries.
				complete = true;
				break;
			}
			cursor = page.next;
		}
		if (!complete) continue;
		const turnUsage = turnUsageOfEntries(turnEntries);
		if (turnUsage === undefined) continue;
		result.set(Number(final.id), turnUsage);
	}
	return result;
}

/** One final reply's turn usage, reading backwards from it to the turn's start (bounded by the cap). */
async function liveTurnUsage(
	conversation: Conversation,
	row: SessionRow,
	final: PiEntryRecord,
	context: Context,
): Promise<TurnUsage | undefined> {
	if (row.parent_session_id !== null || !isFinalAssistantEntry(final)) return undefined;
	const entries: PiEntryRecord[] = [final];
	let cursor: Cursor | undefined = { after: Number(final.id), order: "descending" };
	for (;;) {
		if (entries.length > MAX_TURN_USAGE_ENTRIES) return undefined;
		context.abortSignal?.throwIfAborted();
		const page = await conversation.entries({ order: "descending" }, TURN_USAGE_READ_PAGE, cursor, context);
		for (const entry of page.items) {
			if (!isShownEntry(entry)) continue;
			if (isTurnStart(entry)) return turnUsageOfEntries(entries);
			entries.push(entry);
			if (entries.length > MAX_TURN_USAGE_ENTRIES) return undefined;
		}
		if (!page.next) return turnUsageOfEntries(entries);
		cursor = page.next;
	}
}

/** The turn usage for final replies in one live event batch, so their badge appears without a reload. */
async function liveTurnUsages(
	conversation: Conversation,
	row: SessionRow,
	entries: readonly PiEntryRecord[],
	context: Context,
): Promise<Map<number, TurnUsage>> {
	const result = new Map<number, TurnUsage>();
	if (row.parent_session_id !== null) return result;
	for (const entry of entries) {
		if (!isFinalAssistantEntry(entry)) continue;
		const usage = await liveTurnUsage(conversation, row, entry, context);
		if (usage !== undefined) result.set(Number(entry.id), usage);
	}
	return result;
}

/**
 * The first event of a watch, cut down to what the WebUI renders: the newest `SNAPSHOT_ENTRIES` shown entries
 * (system messages are not shown) and a `historyCursor` for `GET /sessions/:id/entries` when older records
 * exist (doc/design/webui.md "Session event stream and history"). The cursor points just before the oldest returned entry, so the
 * snapshot and the pages that follow it never overlap or skip.
 */
async function snapshotEvent(
	host: RuntimeHost,
	row: SessionRow,
	conversation: Conversation,
	view: ConversationView,
	context: Context,
): Promise<SessionEvent> {
	const entries = view.entries.filter(isShownEntry);
	const first = view.entries[0]?.id;
	let cursor: Cursor | undefined =
		view.before !== undefined && first !== undefined && entries.length <= SNAPSHOT_ENTRIES
			? { after: Number(first), order: "descending" }
			: undefined;
	while (cursor !== undefined && entries.length <= SNAPSHOT_ENTRIES) {
		context.abortSignal?.throwIfAborted();
		const page = await conversation.entries({ order: "descending" }, SNAPSHOT_ENTRIES, cursor, context);
		entries.unshift(...page.items.filter(isShownEntry).reverse());
		cursor = page.next;
	}
	const kept = entries.slice(-SNAPSHOT_ENTRIES);
	const oldest = kept[0];
	const historyCursor =
		oldest !== undefined && entries.length > kept.length ? encodeCursor([], Number(oldest.id)) : null;
	const turnUsages = await turnUsageByEntry(conversation, row, kept, context);
	const event = toSnapshotEvent(view, kept, historyCursor, turnUsages, pendingInputs(conversationInbox(view)));
	event.snapshot.goal = await host.goals.get(host, row.id);
	return event;
}

/**
 * A page of a session's history for `GET /sessions/:id/entries`: shown entries only, oldest first, ending
 * immediately before `before`. The durable scan is indexed by (conversation, entry id), so a page costs
 * O(page) reads; fork chains are walked segment by segment. New entries append at higher ids and cannot
 * disturb pages that walk backwards.
 */
export async function entriesPage(
	host: RuntimeHost,
	sessionId: string,
	before: number | undefined,
	limit: number,
): Promise<SessionEntriesPage> {
	const { row, conversation } = await loadConversation(host, sessionId);
	const wanted = limit + 1;
	const collected: PiEntryRecord[] = [];
	let cursor: Cursor | undefined = before === undefined ? undefined : { after: before, order: "descending" };
	while (collected.length < wanted) {
		const page = await conversation.entries({ order: "descending" }, wanted - collected.length, cursor, host.context);
		for (const entry of page.items) if (isShownEntry(entry)) collected.push(entry);
		if (!page.next) break;
		cursor = page.next;
	}
	const pageEntries = collected.slice(0, limit);
	const oldest = pageEntries[pageEntries.length - 1];
	const ordered = [...pageEntries].reverse();
	const turnUsages = await turnUsageByEntry(conversation, row, ordered, host.context);
	return {
		entries: ordered.map((entry) => toEntryRecord(entry, turnUsages.get(Number(entry.id)))),
		historyCursor: collected.length > limit && oldest ? encodeCursor([], Number(oldest.id)) : null,
	};
}

/** How many code points of a user message the outline keeps (doc/design/webui.md "Turn rail"). */
const OUTLINE_TEXT_POINTS = 50;
/** The most entries, shown or not, one outline request reads, so a long run of tool output stays one bounded read. */
export const OUTLINE_SCAN_BUDGET = 2000;
const OUTLINE_SCAN_BATCH = 200;

/**
 * The outline line of an entry, or undefined when the entry is not a user message as the WebUI shows it: a
 * completion notice and a compaction summary are user-role messages but not turns. The text is the typed text,
 * which a user input carries first, before its attachments and the sent time.
 */
export function outlineTurn(entry: PiEntryRecord): SessionOutlineTurn | undefined {
	if (entry.kind === "pi.compaction" || entry.kind === "crh.notice" || !isShownEntry(entry)) return undefined;
	const message = entry.model?.[0];
	if (message?.role !== "user") return undefined;
	const content = message.content;
	const typed =
		typeof content === "string"
			? content
			: (content.find((block): block is { type: "text"; text: string } => block.type === "text")?.text ?? "");
	const points = Array.from(typed.replace(/\s+/g, " ").trim());
	return {
		entryId: Number(entry.id),
		text: points.slice(0, OUTLINE_TEXT_POINTS).join(""),
		truncated: points.length > OUTLINE_TEXT_POINTS,
	};
}

/**
 * A page of a session's outline for `GET /sessions/:id/outline` (doc/design/webui.md "Turn rail"): its user
 * messages immediately before `before`, oldest first, each cut to 50 code points. One request reads at most
 * `budget` entries; a page that stopped there may hold fewer than `limit` turns, and its cursor is the oldest entry
 * it read. The cursor has the history cursor's format, so the WebUI can start the outline where its loaded history
 * starts.
 */
export async function outlinePage(
	host: RuntimeHost,
	sessionId: string,
	before: number | undefined,
	limit: number,
	budget = OUTLINE_SCAN_BUDGET,
): Promise<SessionOutlinePage> {
	const { conversation } = await loadConversation(host, sessionId);
	const turns: SessionOutlineTurn[] = [];
	let scanned = 0;
	let oldestScanned: number | undefined;
	let cursor: Cursor | undefined = before === undefined ? undefined : { after: before, order: "descending" };
	let exhausted = false;
	// One turn past `limit` tells whether an older one exists, so the last page ends with a null cursor.
	while (turns.length <= limit) {
		if (scanned >= budget) break;
		const size = Math.min(OUTLINE_SCAN_BATCH, budget - scanned);
		const page = await conversation.entries({ order: "descending" }, size, cursor, host.context);
		for (const entry of page.items) {
			scanned += 1;
			oldestScanned = Number(entry.id);
			const turn = outlineTurn(entry);
			if (turn) turns.push(turn);
			if (turns.length > limit) break;
		}
		if (!page.next) {
			exhausted = true;
			break;
		}
		cursor = page.next;
	}
	const kept = turns.slice(0, limit);
	let next: string | null = null;
	if (turns.length > limit) {
		const oldestKept = kept[kept.length - 1];
		if (oldestKept) next = encodeCursor([], oldestKept.entryId);
	} else if (!exhausted && oldestScanned !== undefined) {
		next = encodeCursor([], oldestScanned);
	}
	return { turns: kept.reverse(), cursor: next };
}

/**
 * The newest visible entry id of a conversation; one indexed read. The image hook compares it with the id
 * its in-memory derivation covered, so new entries invalidate the cache (doc/design/library.md "view_image").
 */
export async function latestEntryId(host: RuntimeHost, conversationId: string): Promise<number | undefined> {
	const conversation = await conversationOf(host, { conversation_id: conversationId });
	if (!conversation) return undefined;
	const page = await conversation.entries({ order: "descending" }, 1, undefined, host.context);
	const newest = page.items[0];
	return newest === undefined ? undefined : Number(newest.id);
}

/** A conversation's visible entries, oldest first, including the system entries the chat does not show. */
export async function transcriptEntries(host: RuntimeHost, conversationId: string): Promise<PiEntryRecord[]> {
	const conversation = await conversationOf(host, { conversation_id: conversationId });
	if (!conversation) return [];
	const entries: PiEntryRecord[] = [];
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await conversation.entries({ order: "ascending" }, 200, cursor, host.context);
		entries.push(...page.items);
		if (!page.next) return entries;
		cursor = page.next;
	}
}

/** The reviewer's ordered history of a session: user instructions, the latest checkpoint and tool calls only. */
export async function reviewHistory(host: RuntimeHost, sessionId: string): Promise<ReviewHistoryEntry[]> {
	const row = await host.db
		.selectFrom("sessions")
		.select("conversation_id")
		.where("id", "=", sessionId)
		.executeTakeFirst();
	if (!row) return [];
	return reviewHistoryEntries(await transcriptEntries(host, row.conversation_id));
}

/**
 * The tool call behind a durable tool task, exactly as the model requested it, for the reviewer's operation
 * block. The task's input names the assistant entry and the call id, so a reused model call id cannot select
 * another call. Null when the task is unknown, too old for retention, belongs to another conversation or is
 * not a tool task, or when its entry no longer holds exactly one matching call.
 */
export async function reviewToolCall(
	host: RuntimeHost,
	sessionId: string,
	toolTaskId: string,
): Promise<ReviewToolCallRecord | null> {
	try {
		if (!/^\d+$/.test(toolTaskId)) return null;
		const id = Number(toolTaskId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;
		const row = await host.db
			.selectFrom("sessions")
			.select("conversation_id")
			.where("id", "=", sessionId)
			.executeTakeFirst();
		if (!row) return null;
		const task = await host.harness().getTask(id as unknown as TaskId, host.context);
		if (!task || task.kind !== ToolTask.definition.name) return null;
		if (String(task.conversationId) !== row.conversation_id) return null;
		const input = task.input as ToolTaskInput;
		if (input?.kind === "nested") {
			return { id: `${input.parentCallId}/${input.key}`, name: input.call.name, arguments: input.call.arguments };
		}
		if (input?.kind !== "model" || typeof input.callId !== "string") return null;
		const conversation = await conversationOf(host, row);
		if (!conversation) return null;
		const page = await conversation.entries(
			{ order: "ascending", minEntryId: input.assistant, maxEntryId: input.assistant },
			1,
			undefined,
			host.context,
		);
		const entry = page.items[0];
		if (entry?.kind !== "pi.assistant") return null;
		const blocks = entry.model?.[0]?.content;
		if (!Array.isArray(blocks)) return null;
		const matches = blocks.filter(
			(block) => block.type === "toolCall" && (block as { id?: unknown }).id === input.callId,
		);
		const call = matches[0] as { name?: unknown; arguments?: unknown } | undefined;
		if (matches.length !== 1 || !call || typeof call.name !== "string") return null;
		return { id: input.callId, name: call.name, arguments: call.arguments };
	} catch (err) {
		log.error("review: reading the tool call {toolTaskId} of session {sessionId} failed: {error}", {
			toolTaskId,
			sessionId,
			error: err,
		});
		return null;
	}
}

/** Whether the entry is a final assistant reply: one completed assistant message, no tool call, and answer text. */
function isFinalReplyEntry(entry: PiEntryRecord): boolean {
	if (entry.kind !== "pi.assistant" || entry.model?.length !== 1) return false;
	const message = entry.model[0];
	if (message?.role !== "assistant") return false;
	// A failed or interrupted message is not a final answer (doc/design/webui.md "Message view"); neither is an
	// intermediate message that announced a tool call, or one that has not finished yet.
	const stop = message.stopReason;
	if (stop === "toolUse" || stop === "error" || stop === "aborted" || stop === "pending" || stop === "deferred") {
		return false;
	}
	if (message.content.some((block) => block.type === "toolCall")) return false;
	return message.content.some((block) => block.type === "text" && block.text.trim() !== "");
}

/**
 * Whether the entry starts a user turn; a compaction summary is a user message but not a turn start, and
 * neither is a `crh.notice` wake, which no display surface and no transcript reader treats as a user message
 * (doc/design/jobs.md "Completion notices").
 */
function isUserTurnEntry(entry: PiEntryRecord): boolean {
	return entry.kind !== "pi.compaction" && entry.kind !== "crh.notice" && entry.model?.[0]?.role === "user";
}

/**
 * Validates that `entryId` is the final reply of an ended turn of this conversation (fork-aware history). The
 * checks mirror the WebUI's final-answer rule (doc/design/webui.md "Message view"): an assistant message that
 * ended without tool calls, as the last non-compaction entry before the next user turn, and either a later user
 * turn exists or the session is idle. A compaction committed after the reply does not end its turn.
 */
export async function assertForkableReply(
	host: RuntimeHost,
	conversation: Conversation,
	source: SessionRow,
	entryId: number,
): Promise<void> {
	if (!Number.isSafeInteger(entryId) || entryId < 0) throw new UserError("entryId must be an entry id");
	const page = await conversation.entries(
		{
			order: "ascending",
			minEntryId: entryId as unknown as EntryId,
			maxEntryId: entryId as unknown as EntryId,
		},
		1,
		undefined,
		host.context,
	);
	const entry = page.items[0];
	// The id may name an entry of another conversation, or no entry at all: neither is visible here.
	if (!entry) throw new UserError("no such entry in this session");
	if (!isFinalReplyEntry(entry)) throw new UserError("the entry is not a final assistant reply");

	let cursor: Cursor | undefined;
	let endedByUserTurn = false;
	for (;;) {
		const next = await conversation.entries(
			{ order: "ascending", minEntryId: (entryId + 1) as unknown as EntryId },
			200,
			cursor,
			host.context,
		);
		for (const later of next.items) {
			if (isUserTurnEntry(later)) {
				endedByUserTurn = true;
				break;
			}
			// Anything but a compaction after the reply means the reply is not the last item of its turn.
			if (later.kind !== "pi.compaction") {
				throw new UserError("the entry is not the last item of its turn");
			}
		}
		if (endedByUserTurn || !next.next) break;
		cursor = next.next;
	}
	if (!endedByUserTurn && source.state !== "idle") throw new UserError("the turn has not ended yet");
}

/** One message of a chat's history replay (doc/design/channels.md "Conversations"). */
export interface ChatHistoryMessage {
	role: "user" | "assistant";
	text: string;
}

/**
 * The last messages a chat shows when it switches to a session: user messages and each turn's final answer, without
 * intermediate text, tool calls, thinking or attachments. A final answer is an assistant message with text and no
 * tool call; a message that streams text before its tool call therefore does not count. `limit` counts messages.
 */
export async function chatHistory(host: RuntimeHost, sessionId: string, limit = 10): Promise<ChatHistoryMessage[]> {
	const row = await loadSession(host, sessionId);
	const entries = await transcriptEntries(host, row.conversation_id);
	const messages: ChatHistoryMessage[] = [];
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message === undefined) continue;
		if (entry.kind === "pi.user" || entry.kind === "crh.user_input") {
			const text = userText(message);
			if (text !== null) messages.push({ role: "user", text });
			continue;
		}
		if (entry.kind === "pi.assistant") {
			const text = assistantFinalText(message);
			if (text !== null) messages.push({ role: "assistant", text });
		}
	}
	return messages.slice(-limit);
}

/** A file a finished run offered to the user, as the report links it (doc/design/library.md "Deliveries"). */
export interface RunReportDelivery {
	name: string;
	source: {
		library?: string;
		libraryId?: string;
		node?: string;
		nodeId?: string;
		path?: string;
	};
}

/** What a finished run's report shows: the first turn's final reply and the files it offered. */
export interface RunReportContent {
	/** The full final reply of the session's first turn; null when that turn produced none. */
	reply: string | null;
	deliveries: RunReportDelivery[];
}

/**
 * Reads a scheduled run's report content from its first turn (doc/design/scheduling.md "Reports"): the final
 * assistant reply, not a mid-turn text, and the `copy_file` deliveries the turn made. The first user turn is
 * the schedule's own prompt, so the scan stops at the next user turn.
 */
export async function runReport(host: RuntimeHost, sessionId: string): Promise<RunReportContent> {
	const row = await loadSession(host, sessionId);
	const entries = await transcriptEntries(host, row.conversation_id);
	const deliveries: RunReportDelivery[] = [];
	let started = false;
	for (const entry of entries) {
		if (!started) {
			if (isUserTurnEntry(entry)) started = true;
			continue;
		}
		if (isUserTurnEntry(entry)) break;
		if (isFinalReplyEntry(entry)) {
			const message = entry.model?.[0];
			if (message?.role !== "assistant") continue;
			const reply = message.content
				.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
				.join("");
			return { reply: reply === "" ? null : reply, deliveries };
		}
		const delivery = deliveryOf(entry);
		if (delivery) deliveries.push(delivery);
	}
	return { reply: null, deliveries };
}

/** The `details.delivery` of a tool result, if the turn offered a file to the user. */
function deliveryOf(entry: PiEntryRecord): RunReportDelivery | undefined {
	const message = entry.model?.[0];
	if (message?.role !== "toolResult") return undefined;
	const details = message.details;
	if (typeof details !== "object" || details === null || !("delivery" in details)) return undefined;
	const delivery = (details as { delivery?: { name?: unknown; source?: unknown } }).delivery;
	if (!delivery || typeof delivery.name !== "string") return undefined;
	const source = delivery.source;
	if (typeof source !== "object" || source === null) return undefined;
	const typed = source as { library?: unknown; libraryId?: unknown; node?: unknown; nodeId?: unknown; path?: unknown };
	if (typeof typed.path !== "string") return undefined;
	if (typeof typed.library !== "string" && typeof typed.node !== "string") return undefined;
	return {
		name: delivery.name,
		source: {
			...(typeof typed.library === "string" ? { library: typed.library } : {}),
			...(typeof typed.libraryId === "string" ? { libraryId: typed.libraryId } : {}),
			...(typeof typed.node === "string" ? { node: typed.node } : {}),
			...(typeof typed.nodeId === "string" ? { nodeId: typed.nodeId } : {}),
			path: typed.path,
		},
	};
}

/** The typed text of a user message; an attachment's note is not part of it. */
function userText(message: { readonly role?: string; readonly content?: unknown }): string | null {
	if (message.role !== "user") return null;
	const content = message.content;
	if (typeof content === "string") return content.trim() === "" ? null : content;
	if (!Array.isArray(content)) return null;
	const first = content.find(
		(block): block is { type: "text"; text: string } =>
			typeof block === "object" &&
			block !== null &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string",
	);
	return first === undefined || first.text.trim() === "" ? null : first.text;
}

/** A final answer's text: text blocks when the message has no tool call and no error. */
function assistantFinalText(message: {
	readonly role?: string;
	readonly content?: unknown;
	readonly stopReason?: string;
	readonly errorMessage?: string;
}): string | null {
	if (message.role !== "assistant" || message.errorMessage !== undefined) return null;
	if (!Array.isArray(message.content)) return null;
	const hasToolCall = message.content.some(
		(block) => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "toolCall",
	);
	if (hasToolCall) return null;
	const text = message.content
		.flatMap((block) => {
			if (typeof block !== "object" || block === null) return [];
			const typed = block as { type?: unknown; text?: unknown; thinking?: unknown };
			if (typed.type === "thinking") return [];
			return typed.type === "text" && typeof typed.text === "string" ? [typed.text] : [];
		})
		.join("");
	return text.trim() === "" ? null : text;
}
