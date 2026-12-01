/**
 * The one hard bound on a tool result (doc/design/agent-runtime.md "Tool output"): every result is cut at
 * 128 KiB or 2560 lines, whichever comes first, and one marker block says so. The bound is shared by both
 * surfaces, so a tool cannot return more whatever it builds.
 */
import { describe, expect, it } from "vitest";
import { MAX_RESULT_BYTES, MAX_RESULT_LINES } from "../src/util/output-limits.ts";
import { boundContent, type ToolTextContent } from "../src/util/tool-result.ts";

function text(value: string): ToolTextContent {
	return { type: "text", text: value };
}

describe("the tool result bound", () => {
	it("keeps a small result as it is", () => {
		const content = [text("one"), text("two")];
		expect(boundContent(content)).toEqual(content);
	});

	it("cuts at the byte bound, on characters, and marks the cut once", () => {
		// Four-byte characters: a byte cut must not leave half a character behind.
		const block = "😀".repeat(MAX_RESULT_BYTES);
		const cut = boundContent([text(block)]);
		expect(cut).toHaveLength(2);
		const kept = cut[0]?.text ?? "";
		expect(Buffer.byteLength(kept, "utf8")).toBeLessThanOrEqual(MAX_RESULT_BYTES);
		expect(kept.endsWith("\uFFFD")).toBe(false);
		expect(kept.length % 2).toBe(0);
		expect(cut[1]?.text).toBe(`[output truncated at ${MAX_RESULT_BYTES / 1024} KiB or ${MAX_RESULT_LINES} lines]`);
	});

	it("keeps whole blocks until the line bound", () => {
		const line = `${"x".repeat(10)}\n`;
		const many = line.repeat(MAX_RESULT_LINES + 100);
		const cut = boundContent([text(many)]);
		expect(cut).toHaveLength(2);
		expect((cut[0]?.text ?? "").split("\n").length).toBeLessThanOrEqual(MAX_RESULT_LINES + 1);
		expect(cut[1]?.text).toContain("[output truncated");
	});

	it("fills the remaining room with the block that crosses the bound", () => {
		const first = text("a".repeat(1000));
		const second = text("b".repeat(MAX_RESULT_BYTES));
		const cut = boundContent([first, second]);
		expect(cut[0]).toEqual(first);
		expect(cut).toHaveLength(3);
		expect(Buffer.byteLength(cut[1]?.text ?? "", "utf8")).toBe(MAX_RESULT_BYTES - 1000);
		expect(cut[2]?.text).toContain("[output truncated");
	});
});
