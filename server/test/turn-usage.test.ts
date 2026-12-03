import type { EntryRecord as PiEntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
	isFinalAssistantEntry,
	isTurnStart,
	MAX_TURN_USAGE_ENTRIES,
	turnUsageOfEntries,
} from "../src/agent/turn-usage.ts";

interface Reported {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

function reported(input: number, output: number, cacheRead = 0, cacheWrite = 0): Reported {
	return { input, output, cacheRead, cacheWrite };
}

function assistant(
	usage: Reported | undefined,
	provider = "opencode-go",
	model = "deepseek-v4.1-flash",
	content: Record<string, unknown>[] = [{ type: "text", text: "ok" }],
	stopReason = "stop",
): PiEntryRecord {
	return {
		id: 1,
		conversationId: 1,
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content,
				provider,
				model,
				usage:
					usage === undefined
						? undefined
						: {
								...usage,
								totalTokens: 0,
								cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
							},
				stopReason,
				timestamp: 0,
			},
		],
	} as unknown as PiEntryRecord;
}

describe("turnUsageOfEntries", () => {
	it("sums every call of the turn and the models that made them", () => {
		const usage = turnUsageOfEntries([
			assistant(reported(100, 10)),
			assistant(reported(50, 5, 40, 2)),
			assistant(reported(7, 1, 0, 0), "other", "m2"),
		]);
		expect(usage?.usage).toMatchObject({
			input: 157,
			output: 16,
			cacheRead: 40,
			cacheWrite: 2,
			totalTokens: 157 + 40 + 2 + 16,
		});
		expect(usage?.usage.cost).toEqual({ input: 3, output: 6, cacheRead: 9, cacheWrite: 12, total: 30 });
		expect(usage?.models).toEqual([
			{ provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
			{ provider: "other", modelId: "m2" },
		]);
	});

	it("refuses a turn longer than the cap", () => {
		const at = Array.from({ length: MAX_TURN_USAGE_ENTRIES }, () => assistant(reported(1, 1)));
		const over = [...at, assistant(reported(1, 1))];
		expect(turnUsageOfEntries(at)).toBeDefined();
		expect(turnUsageOfEntries(over)).toBeUndefined();
	});

	it("returns nothing when no call reported usage", () => {
		expect(turnUsageOfEntries([assistant(undefined), assistant(undefined)])).toBeUndefined();
	});
});

describe("turn boundaries", () => {
	it("starts a turn at a user input or a notice", () => {
		expect(isTurnStart({ kind: "pi.user" })).toBe(true);
		expect(isTurnStart({ kind: "crh.user_input" })).toBe(true);
		expect(isTurnStart({ kind: "crh.notice" })).toBe(true);
		expect(isTurnStart({ kind: "pi.assistant" })).toBe(false);
	});

	it("recognizes a final reply only when it ended without tool calls", () => {
		expect(isFinalAssistantEntry(assistant(reported(1, 1)))).toBe(true);
		expect(
			isFinalAssistantEntry(
				assistant(reported(1, 1), "opencode-go", "deepseek-v4.1-flash", [
					{ type: "toolCall", id: "c1", name: "exec", arguments: {} },
				]),
			),
		).toBe(false);
		expect(
			isFinalAssistantEntry(assistant(reported(1, 1), "opencode-go", "deepseek-v4.1-flash", undefined, "toolUse")),
		).toBe(false);
	});
});
