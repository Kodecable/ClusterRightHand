/**
 * The tool result shape shared by the cluster tools and the job layer, and its three renderers: text (raw block
 * plus note block), compact JSON, and an expected error in the tool's own output shape
 * (doc/design/agent-runtime.md "Tool output"). Kept outside server/src/tools so the job layer and the tools can
 * both build one without a module cycle.
 */
import { MAX_RESULT_BYTES, MAX_RESULT_LINES } from "./output-limits.ts";
import { cutUtf8, replaceInvalidText } from "./text.ts";

/** One text content block as the agent and MCP surfaces carry it. */
export interface ToolTextContent {
	type: "text";
	text: string;
}

/** What a cluster tool handler returns; the adapters turn it into their own result shape. */
export interface ToolResult {
	content: ToolTextContent[];
	isError: boolean;
	/** Agent only: data for the WebUI's tool cards, never shown to the model (doc/design/agent-runtime.md "Tool output"). */
	details?: Record<string, unknown>;
}

/** How a tool's result is rendered, which also decides the error shape. */
export type ToolOutput = "text" | "json";

/** A tool result part: the raw output (omitted when empty) and the note block that explains it. */
export interface TextBlock {
	output?: string;
	note?: string;
}

interface ResultOptions {
	isError?: boolean;
	details?: Record<string, unknown>;
}

function result(content: ToolTextContent[], options: ResultOptions): ToolResult {
	return {
		content,
		isError: options.isError === true,
		...(options.details === undefined ? {} : { details: options.details }),
	};
}

/**
 * A text result. Each block renders its raw output first, then its note, so a task group can carry one
 * pair per node after its leading group note without ever joining two nodes into one block.
 *
 * Text a command wrote is not necessarily text a message can carry: a NUL byte or an unpaired surrogate is
 * replaced here, before the result reaches the model or the durable store (util/text.ts).
 */
export function textResult(blocks: readonly TextBlock[], options: ResultOptions = {}): ToolResult {
	const content: ToolTextContent[] = [];
	for (const block of blocks) {
		if (block.output !== undefined && block.output !== "")
			content.push({ type: "text", text: replaceInvalidText(block.output) });
		if (block.note !== undefined && block.note !== "")
			content.push({ type: "text", text: replaceInvalidText(block.note) });
	}
	return result(content, options);
}

/** A JSON result: one compact block, no indentation (doc/design/agent-runtime.md "Tool output"). */
export function jsonResult(value: unknown, options: ResultOptions = {}): ToolResult {
	return result([{ type: "text", text: JSON.stringify(value) }], options);
}

/**
 * An expected tool error in the shape of the tool's renderer: a text tool writes `[error <code>: <message>]`
 * in its note block, a JSON tool returns `{"error": {"code", "message"}}`.
 */
export function errorResult(
	output: ToolOutput,
	code: string,
	message: string,
	details?: Record<string, unknown>,
): ToolResult {
	if (output === "text") return textResult([{ note: `[error ${code}: ${message}]` }], { isError: true, details });
	return jsonResult({ error: { code, message } }, { isError: true, details });
}

/**
 * The hard bound on one result (util/output-limits.ts, doc/design/agent-runtime.md "Tool output"): text blocks are
 * kept in order until the bound, the block that crosses it is cut, and one marker block says so. `details` are not
 * model-facing and stay whole. Both surfaces run this, so no tool can return more than the bound.
 */
export function boundContent(
	content: readonly ToolTextContent[],
	limits: { maxBytes: number; maxLines: number } = { maxBytes: MAX_RESULT_BYTES, maxLines: MAX_RESULT_LINES },
): ToolTextContent[] {
	const kept: ToolTextContent[] = [];
	let bytes = 0;
	let lines = 0;
	for (const block of content) {
		const blockBytes = Buffer.byteLength(block.text, "utf8");
		const blockLines = countLines(block.text);
		if (bytes + blockBytes <= limits.maxBytes && lines + blockLines <= limits.maxLines) {
			kept.push(block);
			bytes += blockBytes;
			lines += blockLines;
			continue;
		}
		const roomBytes = Math.max(0, limits.maxBytes - bytes);
		const roomLines = Math.max(0, limits.maxLines - lines);
		const cut = cutText(block.text, roomBytes, roomLines);
		if (cut !== "") kept.push({ type: "text", text: cut });
		kept.push({
			type: "text",
			text: `[output truncated at ${Math.floor(limits.maxBytes / 1024)} KiB or ${limits.maxLines} lines]`,
		});
		return kept;
	}
	return kept;
}

/** The number of lines a text occupies, counting a trailing newline as ending the last line. */
function countLines(text: string): number {
	if (text === "") return 0;
	let count = 1;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
	return count;
}

/** The longest prefix of `text` that fits the room, cut at a line and a UTF-8 character boundary. */
function cutText(text: string, roomBytes: number, roomLines: number): string {
	if (roomBytes <= 0 || roomLines <= 0) return "";
	let end = 0;
	let lines = 1;
	while (end < text.length && lines <= roomLines) {
		if (text[end] === "\n") {
			if (lines === roomLines) break;
			lines++;
		}
		end++;
	}
	return cutUtf8(text.slice(0, end), roomBytes);
}
