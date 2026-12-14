/**
 * The wire format of a session's event stream (`GET /api/sessions/:id/events`) and of its history pages
 * (`GET /api/sessions/:id/entries`), shared by the server and the WebUI (doc/design/webui.md "Session event stream and history").
 *
 * The server converts pi-durable's agent events to these types at one boundary
 * (`server/src/agent/session-events.ts`): no pi type reaches the wire, and a pi upgrade that changes an event
 * is a compile error there instead of a silent WebUI break.
 */

import type { SessionGoal } from "./goals.ts";
import type { JobView } from "./jobs.ts";
import type { TodoItem } from "./sessions.ts";

/** A JSON value as it appears on the wire. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A JSON object as it appears on the wire. */
export type JsonObject = { [key: string]: Json };

/** Token and cost counters of one model call or tool result. */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface TextBlock {
	type: "text";
	text: string;
}

export interface ThinkingBlock {
	type: "thinking";
	thinking: string;
	redacted?: boolean;
}

export interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	arguments: JsonObject;
	argumentsError?: string;
}

/** A content block of an assistant message; `{ type: string }` admits a block type this version does not know. */
export type Block = TextBlock | ThinkingBlock | ToolCallBlock | { type: string };

/** One model-facing message as a session event carries it. */
export type Message =
	| { role: "user"; content: string | { type: string; text?: string }[]; timestamp?: number }
	| {
			role: "assistant";
			content: Block[];
			usage?: Usage;
			stopReason?: string;
			errorMessage?: string;
			timestamp?: number;
			durationMs?: number;
	  }
	| {
			role: "toolResult";
			toolCallId: string;
			toolName: string;
			content: { type: string; text?: string }[];
			details?: Json;
			isError: boolean;
			timestamp?: number;
			durationMs?: number;
	  }
	/** The prompt and tool schemas: the server drops their events, so the WebUI never renders one. */
	| { role: "system"; content: unknown };

/** One transcript entry as the WebUI receives it (pi's conversation bookkeeping fields do not leave the server). */
export interface EntryRecord {
	/** The conversation's commit order; a mock transcript may use strings. */
	id: string | number;
	kind: string;
	/** The model-facing messages the entry contributes. */
	model?: Message[];
	/** Application payload of the entry kind, for example a compaction's reason and summary. */
	data?: Json;
	/**
	 * On a turn's final reply: the turn's own model calls and their summed usage, for the badge beside the
	 * reply actions. Absent when the provider reported none, the session is a subagent, or the turn holds more
	 * entries than the aggregation reads (doc/design/webui.md "Message rendering").
	 */
	turnUsage?: TurnUsage;
}

/** A turn's summed model usage and the models that produced it. */
export interface TurnUsage {
	/** Every main-agent call of the turn, the final answer included. */
	usage: Usage;
	/** The `provider`/`model` pairs used in the turn, in order; usually one. */
	models: { provider: string; modelId: string }[];
}

/** One tool call of the current round, as the snapshot presents it. */
export interface ToolSlot {
	callId: string;
	name: string;
	status: "pending" | "running" | "done";
	/** The retained running output. */
	output?: string;
	details?: Json;
	/** The result entry once the call is done. */
	entry?: string | number;
}

/** One change to the in-flight assistant message, relative to that message. */
export type MessageChange =
	| { type: "text_start" | "thinking_start" | "toolcall_start"; contentIndex: number; block: Block }
	| { type: "text_delta" | "thinking_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_delta"; contentIndex: number; path: (string | number)[]; delta: string }
	| { type: "block"; contentIndex: number; block: Block }
	| { type: "message"; message: Message };

/** The session's accumulated spend, per model and per tool. */
export interface UsageState {
	models: Record<string, Usage>;
	tools: Record<string, Usage>;
}

/** Why a context compaction was started. */
export type CompactionReason = "manual" | "threshold" | "overflow";

/** A context compaction the snapshot reports as still running. */
export interface SnapshotCompaction {
	taskId: number;
	reason: CompactionReason;
	blocking: boolean;
	attempt: number;
	retry?: { at: number; error: string };
}

/**
 * A message the owner sent during a run, waiting for the run's next step boundary to place it
 * (doc/design/agent-runtime.md "Message delivery"). The transcript shows it until `entry_appended` carries the
 * entry it is placed as, which names the same `clientId`.
 */
export interface PendingInput {
	/** The submission a boundary places; the insert-now request names it. */
	submissionId: string;
	/** The sending message's request id, carried by the entry it is placed as, so the row is replaced. */
	clientId: string;
	/** The typed text, without the attachment notes and the sent time the model reads. */
	text: string;
	/** How many files the message carries. */
	attachmentCount: number;
}

/** The state a `snapshot` event carries. */
export interface SnapshotState {
	/** The newest page of displayable entries (doc/design/webui.md "Session event stream and history"). */
	entries: EntryRecord[];
	goal?: SessionGoal | null;
	/** Cursor before the oldest entry above; null when no older entry exists. */
	historyCursor?: string | null;
	run?: { inputs: number[] };
	generation?: { attempt: number; message?: Message; retry?: { at: number; error: string } };
	tools: ToolSlot[];
	inbox: { id: number; mode: string }[];
	/** The queued steers the transcript shows (doc/design/agent-runtime.md "Message delivery"). */
	pending?: PendingInput[];
	usage?: UsageState;
	/** Live compactions (a manual one can outlive its run). */
	compactions?: readonly SnapshotCompaction[];
}

/**
 * The first event of every connection: it replaces everything. The server wraps the snapshot state as
 * `{ type: "snapshot", snapshot }`, and a stream that overflows its buffer sends the same form again.
 */
export interface SnapshotEvent {
	type: "snapshot";
	snapshot: SnapshotState;
}

/** Everything an `events` SSE batch of a session carries. */
export type SessionEvent =
	| SnapshotEvent
	| { type: "run_start" | "run_end"; inputs: number[] }
	| { type: "turn_start" | "turn_end" }
	| { type: "message_start"; message: Message }
	| { type: "message_update"; usage?: Usage; changes: MessageChange[] }
	| { type: "message_end"; entry: EntryRecord }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: JsonObject; parentToolCallId?: string }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			parentToolCallId?: string;
			output?: { trimStart?: number; append?: string } | { set: string };
			details?: Json;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			parentToolCallId?: string;
			entry?: EntryRecord;
	  }
	| { type: "inbox_update"; items: { id: number; mode: string }[]; pending?: PendingInput[] }
	| { type: "entry_appended"; entry: EntryRecord }
	| { type: "usage_changed"; usage: UsageState }
	| { type: "auto_retry_start"; attempt: number; at: number; errorMessage: string }
	| { type: "auto_retry_end"; attempt: number }
	| { type: "task_failed"; taskId: number; kind: string; message: string }
	| { type: "compaction_start"; taskId: number; reason: CompactionReason; blocking: boolean }
	| { type: "compaction_end"; taskId: number; reason: CompactionReason; error?: string }
	/**
	 * A job of this session changed projection (doc/design/jobs.md "WebUI and API"). The session page's background bar
	 * follows it; the transcript reducer ignores it. Jobs started by a subagent belong to the child's stream.
	 */
	| { type: "job.changed"; job: JobView }
	/**
	 * The session's todo list was replaced by `todo_write` (doc/design/todo.md "Storage and API"); `todos` null means the
	 * list was cleared. The session page's background bar replaces its copy.
	 */
	| { type: "goal.changed"; goal: SessionGoal | null }
	| { type: "todo.changed"; todos: TodoItem[] | null };

/** One user message in `GET /api/sessions/:id/outline` (doc/design/webui.md "Message view"). */
export interface SessionOutlineTurn {
	entryId: number;
	/** The typed text's first 50 code points, whitespace collapsed. */
	text: string;
	truncated: boolean;
}

/** `GET /api/sessions/:id/outline`: the user messages before a cursor, oldest first. */
export interface SessionOutlinePage {
	turns: SessionOutlineTurn[];
	cursor: string | null;
}

/** `GET /api/sessions/:id/entries`: one page of older entries, oldest first. */
export interface SessionEntriesPage {
	entries: EntryRecord[];
	historyCursor: string | null;
}
