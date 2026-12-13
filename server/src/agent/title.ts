import { defaultThinkingLevel } from "@crh/api";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { SubmissionId } from "@earendil-works/pi-durable";
import { getServerLogger } from "../logging/logging.ts";
import { writeSessionTitle } from "../sessions/titles.ts";
import { streamSimpleWithTimeouts } from "./llm-timeout.ts";
import { DEFAULT_TITLE_PROMPT, TITLE_PROTOCOL } from "./model-presets.ts";
import type { ModelRef } from "./models.ts";
import { chargeCall, exhaustedLevel } from "./quota.ts";
import type { RuntimeHost } from "./runtime-core.ts";
import { conversationOf } from "./runtime-core.ts";
import { streamSessionId } from "./stream-session-id.ts";
import { callTokens, estimateRequestTokens, hasTokenActivity } from "./tokens.ts";

const log = getServerLogger("agent");

/**
 * Session title generation (doc/design/agent-runtime.md "Title generation"). When a root session's run ends and its title is
 * still pending, one background model call turns the latest user input and that run's final answer into a title.
 * The call is charged like Auto Review, never moves the context fill, and a failure only leaves the session
 * pending for the next run. At most one generation runs per session; the in-flight set is memory-only, so a
 * restart simply waits for the next run end.
 */

/** The full title system prompt: the custom prompt when set, else the default, then the fixed protocol. */
export function titleSystemPrompt(custom: string | null | undefined): string {
	return `${custom ?? DEFAULT_TITLE_PROMPT}\n\n${TITLE_PROTOCOL}`;
}

/** The input texts are cut to this many code points before they are sent. */
export const TITLE_INPUT_MAX_CHARS = 2000;

const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
	['"', '"'],
	["'", "'"],
	["“", "”"],
	["‘", "’"],
	["「", "」"],
	["『", "』"],
	["(", ")"],
	["[", "]"],
	["（", "）"],
	["【", "】"],
];

/** Punctuation a title may end in after the model adds a sentence period or a closing quote. */
const TRAILING_PUNCTUATION = new Set([
	".",
	",",
	";",
	":",
	"!",
	"?",
	"…",
	"。",
	"，",
	"；",
	"：",
	"！",
	"？",
	"、",
	"·",
]);

/** Quote marks that may wrap a title without a distinct closing character. */
const QUOTES = new Set(['"', "'", "“", "”", "‘", "’", "「", "」", "『", "』"]);

function stripOnce(value: string): string {
	const trimmed = value.trim();
	for (const [open, close] of QUOTE_PAIRS) {
		if (trimmed.length >= 2 && trimmed.startsWith(open) && trimmed.endsWith(close)) {
			return trimmed.slice(open.length, trimmed.length - close.length).trim();
		}
	}
	let result = trimmed;
	while (result.length > 0 && TRAILING_PUNCTUATION.has(result.at(-1) ?? "")) result = result.slice(0, -1).trimEnd();
	while (result.length > 0 && QUOTES.has(result.at(-1) ?? "")) result = result.slice(0, -1).trimEnd();
	while (result.length > 0 && QUOTES.has(result[0] ?? "")) result = result.slice(1).trimStart();
	return result;
}

/**
 * The title a model answer carries: its first non-empty line, with surrounding quotes/brackets, leading quote
 * marks and trailing punctuation removed. Undefined when nothing is left; the length and one-line form belong to
 * the write, not here (`writeSessionTitle`).
 */
export function sanitizeTitle(answer: string): string | undefined {
	const line = answer
		.split(/\r?\n/)
		.map((entry) => entry.trim())
		.find((entry) => entry !== "");
	if (!line) return undefined;
	let title = line;
	for (let previous = ""; title !== previous; ) {
		previous = title;
		title = stripOnce(title);
	}
	return title === "" ? undefined : title;
}

/**
 * A title preset supplies its own level. When using the session's model, titles run at the lowest
 * supported level. A reasoning title needs more output tokens than a direct answer.
 */
export function titleThinking(
	model: Model<Api>,
	presetLevel?: ModelThinkingLevel,
): { level: ModelThinkingLevel; maxTokens: number } {
	const supported = getSupportedThinkingLevels(model);
	const level = presetLevel === undefined ? (supported[0] ?? "off") : clampThinkingLevel(model, presetLevel);
	return { level, maxTokens: level === "off" ? 256 : 2048 };
}

/** The first text block of a user message: its typed text. */
function firstTextOf(message: { readonly content?: unknown } | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	for (const part of message.content) {
		const block = part as { type?: unknown; text?: unknown };
		if (block.type === "text" && typeof block.text === "string") return block.text;
	}
	return "";
}

/** The text parts of a durable message, joined; user content may also be a bare string. */
function textOf(message: { readonly content?: unknown } | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.flatMap((part: unknown) => {
			const block = part as { type?: unknown; text?: unknown };
			return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
		})
		.join("");
}

function truncate(text: string): string {
	return Array.from(text).slice(0, TITLE_INPUT_MAX_CHARS).join("");
}

/**
 * Generates a title for the run that just ended, if the session still needs one. The caller must not await this
 * on the run's end path: it returns at once and generation continues in the background. `sessionId` is only a
 * hint for an overlapping trigger; every check is repeated from the database.
 */
export function maybeGenerateTitle(host: RuntimeHost, sessionId: string, submissionId: string): void {
	if (!host.sessionFlags.beginTitle(sessionId)) return;
	void generateTitle(host, sessionId, submissionId)
		.catch((err: unknown) => {
			if (!host.closing())
				log.error("title generation: session {sessionId} failed: {error}", { sessionId, error: err });
		})
		.finally(() => host.sessionFlags.endTitle(sessionId));
}

async function generateTitle(host: RuntimeHost, sessionId: string, submissionId: string): Promise<void> {
	if (host.closing()) return;
	const row = await host.db
		.selectFrom("sessions")
		.select(["id", "conversation_id", "parent_session_id", "title_pending", "model"])
		.where("id", "=", sessionId)
		.executeTakeFirst();
	// Only a user-created root starts pending; a child or a scheduled run never does.
	if (!row || row.parent_session_id !== null || row.title_pending !== 1) return;

	const over = await exhaustedLevel(host.db, sessionId);
	if (over) {
		log.error("title generation: session {sessionId} skipped, quota level {level} is used up", {
			sessionId,
			level: over,
		});
		return;
	}

	const submission = await host.harness().submission(Number(submissionId) as unknown as SubmissionId, host.context);
	if (!submission) return;
	const settled = await submission.wait(host.context);
	if (settled.status !== "done" || settled.type !== "input") return;

	const conversation = await conversationOf(host, row);
	if (!conversation) return;
	const submissionEntry = await conversation
		.entries({ minEntryId: settled.entry, maxEntryId: settled.entry, order: "ascending" }, 1, undefined, host.context)
		.then((page) => page.items[0]);
	// Only a real user message titles a session: a `crh.notice` wake is not one, so the title stays pending for
	// the next user turn (doc/design/jobs.md "Completion notices").
	if (submissionEntry?.kind !== "pi.user" && submissionEntry?.kind !== "crh.user_input") return;
	const [userEntry, answerEntry] = await Promise.all([
		Promise.resolve(submissionEntry),
		conversation
			.entries(
				{ minEntryId: settled.answer, maxEntryId: settled.answer, order: "ascending" },
				1,
				undefined,
				host.context,
			)
			.then((page) => page.items[0]),
	]);
	// Only the typed text: attachment notes and the sent time come after it (doc/design/agent-runtime.md "Message time").
	const userText = truncate(firstTextOf(userEntry?.model?.[0] as { content?: unknown } | undefined));
	const answerText = truncate(textOf(answerEntry?.model?.[0] as { content?: unknown } | undefined));
	if (userText === "" || answerText === "") {
		log.error("title generation: session {sessionId} has no text to title", { sessionId });
		return;
	}

	const preset = host.modelPresets.get("title");
	const ref = preset.model ?? (JSON.parse(row.model) as ModelRef);
	const resolved = host.models.getModel(ref.provider, ref.modelId);
	if (!resolved) {
		log.error("title generation: model {provider}/{modelId} is not configured", {
			provider: ref.provider,
			modelId: ref.modelId,
		});
		return;
	}

	const systemPrompt = titleSystemPrompt(preset.systemPrompt);
	const messages = [
		{
			role: "user" as const,
			content: `User message:\n${userText}\n\nAssistant answer:\n${answerText}`,
			timestamp: Date.now(),
		},
	];
	const presetLevel =
		preset.model === null
			? undefined
			: (preset.model.thinkingLevel ?? defaultThinkingLevel(getSupportedThinkingLevels(resolved)));
	const { level, maxTokens } = titleThinking(resolved, presetLevel);
	// The stream is driven event by event so a provider that stalls after its headers cannot hold the
	// title forever; a failure leaves the session pending for the next run (doc/design/agent-runtime.md
	// "Title generation").
	const answer = await streamSimpleWithTimeouts(
		(streamSignal) =>
			host.models.streamSimple(
				resolved,
				{ systemPrompt, messages },
				{
					// Title generation is its own request stream, with a prefix unlike the conversation's
					// (doc/design/agent-runtime.md "Custom providers").
					sessionId: streamSessionId(sessionId, "title"),
					maxTokens,
					...(level === "off" ? {} : { reasoning: level }),
					signal: streamSignal,
				},
			),
		{ limits: host.models.llmTimeouts },
	);
	if (hasTokenActivity(answer)) {
		await chargeCall(host.db, sessionId, callTokens(answer, estimateRequestTokens({ systemPrompt, messages })));
	}
	if (answer.stopReason === "error" || answer.stopReason === "aborted") {
		log.error("title generation: session {sessionId} failed: {error}", {
			sessionId,
			error:
				answer.stopReason === "aborted"
					? "the title model call was aborted"
					: answer.errorMessage?.trim() || "the title model returned an error",
		});
		return;
	}

	const title = sanitizeTitle(answer.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""));
	if (!title) {
		log.error("title generation: session {sessionId} produced no usable title", { sessionId });
		return;
	}

	// One conditional UPDATE: the `title_pending` check and the write are atomic without a transaction.
	const written = await writeSessionTitle(host.db, sessionId, title, { onlyIfPending: true });
	// A manual rename during the generation cleared `title_pending`; its title wins and this one is dropped.
	if (written) host.sessionList.publishSession(sessionId);
}
