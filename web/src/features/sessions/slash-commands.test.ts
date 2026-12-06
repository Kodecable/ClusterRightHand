import type { AvailableModel } from "@crh/api";
import { describe, expect, test } from "vitest";
import {
	parseSlashCommand,
	parseSlashCommandArgQuery,
	resolveEffortCommandArg,
	resolveModelCommandArg,
	resolvePermissionCommandArg,
	SLASH_COMMANDS,
	slashSuggestions,
} from "./slash-commands";

describe("parseSlashCommand", () => {
	test("parses a command without arguments", () => {
		const parsed = parseSlashCommand("/compact");
		expect(parsed?.command.name).toBe("compact");
		expect(parsed?.args).toBe("");
	});

	test("parses and trims the arguments on the same line", () => {
		const parsed = parseSlashCommand("/compact keep node names");
		expect(parsed?.command.name).toBe("compact");
		expect(parsed?.args).toBe("keep node names");
	});

	test("keeps line breaks between arguments", () => {
		expect(parseSlashCommand("/compact keep\nnode names")?.args).toBe("keep\nnode names");
	});

	test("trims the whole draft before parsing", () => {
		expect(parseSlashCommand("  /compact   keep x  ")?.args).toBe("keep x");
	});

	test("an exact name is required", () => {
		expect(parseSlashCommand("/compactor")).toBeUndefined();
		expect(parseSlashCommand("/compacted keep x")).toBeUndefined();
		expect(parseSlashCommand("/compact/foo")).toBeUndefined();
	});

	test("a plain message is not a command", () => {
		expect(parseSlashCommand("")).toBeUndefined();
		expect(parseSlashCommand("compact")).toBeUndefined();
		expect(parseSlashCommand("/")).toBeUndefined();
		expect(parseSlashCommand("/ compact")).toBeUndefined();
	});
});

describe("slashSuggestions", () => {
	test("a lone slash lists every command", () => {
		expect(slashSuggestions("/").map((command) => command.name)).toEqual(SLASH_COMMANDS.map((command) => command.name));
	});

	test("narrows by the typed prefix", () => {
		expect(slashSuggestions("/co").map((command) => command.name)).toEqual(["compact"]);
		expect(slashSuggestions("/compact").map((command) => command.name)).toEqual(["compact"]);
	});

	test("an unknown token has no suggestions", () => {
		expect(slashSuggestions("/x")).toEqual([]);
		expect(slashSuggestions("/compactor")).toEqual([]);
	});

	test("whitespace ends completion", () => {
		expect(slashSuggestions("/compact ")).toEqual([]);
		expect(slashSuggestions("/compact keep x")).toEqual([]);
		expect(slashSuggestions(" /")).toEqual([]);
		expect(slashSuggestions("")).toEqual([]);
	});
});

describe("frontend config slash commands", () => {
	const models: AvailableModel[] = [
		{
			provider: "OpenRouter",
			providerName: "OpenRouter",
			modelId: "anthropic/claude-3.5-sonnet",
			name: "Claude 3.5 Sonnet",
			contextWindow: 200000,
			thinkingLevels: ["off", "low", "high"],
			thinkingLabels: { off: "Off", low: "Fast", high: "Deep" },
			input: ["text"],
		},
		{
			provider: "openrouter",
			providerName: "OpenRouter Lower",
			modelId: "anthropic/claude-3.5-sonnet",
			name: "Claude 3.5 Lower",
			contextWindow: 200000,
			thinkingLevels: ["off", "high"],
			input: ["text"],
		},
	];

	test("resolveModelCommandArg matches full provider/modelId with exact-case priority, never display name", () => {
		expect(resolveModelCommandArg(models, "OpenRouter/anthropic/claude-3.5-sonnet")?.provider).toBe("OpenRouter");
		expect(resolveModelCommandArg(models, "openrouter/anthropic/claude-3.5-sonnet")?.provider).toBe("openrouter");
		expect(resolveModelCommandArg(models, "OPENROUTER/ANTHROPIC/CLAUDE-3.5-SONNET")?.provider).toBe("OpenRouter");
		expect(resolveModelCommandArg(models, "Claude 3.5 Sonnet")).toBeUndefined();
	});

	test("resolveEffortCommandArg prefers display name (exact then case-insensitive), then pi level", () => {
		const m = models[0];
		expect(m).toBeDefined();
		if (m === undefined) return;
		expect(resolveEffortCommandArg(m, m.thinkingLevels, "Deep")).toBe("high");
		expect(resolveEffortCommandArg(m, m.thinkingLevels, "deep")).toBe("high");
		expect(resolveEffortCommandArg(m, m.thinkingLevels, "high")).toBe("high");
		expect(resolveEffortCommandArg(m, m.thinkingLevels, "HIGH")).toBe("high");
		expect(resolveEffortCommandArg(m, m.thinkingLevels, "medium")).toBeUndefined();
	});

	test("resolvePermissionCommandArg maps ask, auto, yolo with exact-case priority", () => {
		expect(resolvePermissionCommandArg("ask")).toBe("ask");
		expect(resolvePermissionCommandArg("auto")).toBe("auto_review");
		expect(resolvePermissionCommandArg("YOLO")).toBe("yolo");
		expect(resolvePermissionCommandArg("auto_review")).toBeUndefined();
	});

	test("parseSlashCommandArgQuery extracts active frontend command argument query", () => {
		expect(parseSlashCommandArgQuery("/model ")).toEqual({ command: "model", query: "" });
		expect(parseSlashCommandArgQuery("/effort de")).toEqual({ command: "effort", query: "de" });
		expect(parseSlashCommandArgQuery("/permission y")).toEqual({ command: "permission", query: "y" });
		expect(parseSlashCommandArgQuery("/compact x")).toBeUndefined();
	});
});
