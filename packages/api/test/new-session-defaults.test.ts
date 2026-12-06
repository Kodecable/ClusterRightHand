import { describe, expect, it } from "vitest";
import type { AvailableModel, ModelRef, ThinkingLevel } from "../src/models.ts";
import { defaultThinkingLevel, resolveNewSessionDefaults } from "../src/new-session-defaults.ts";
import type { UserSettings } from "../src/user-settings.ts";

const model = (provider: string, modelId: string, thinkingLevels: ThinkingLevel[]): AvailableModel => ({
	provider,
	providerName: provider,
	modelId,
	name: modelId,
	contextWindow: 1000,
	thinkingLevels,
	input: ["text"],
});

const settings = (defaultModel: ModelRef | null): UserSettings => ({
	locale: null,
	defaultModel,
	defaultRulePreset: null,
	showProgress: true,
	defaultChannelAccountId: null,
});

describe("resolveNewSessionDefaults", () => {
	const offered = [model("p", "one", ["off", "low"]), model("p", "two", ["off", "high"])];

	it("uses the user's default model and its supported thinking level", () => {
		expect(
			resolveNewSessionDefaults(offered, settings({ provider: "p", modelId: "two", thinkingLevel: "high" }), null),
		).toEqual({
			model: { provider: "p", modelId: "two", thinkingLevel: "high" },
		});
	});

	it("falls back to the session preset when the default is no longer offered", () => {
		expect(
			resolveNewSessionDefaults(offered, settings({ provider: "gone", modelId: "nope" }), {
				provider: "p",
				modelId: "one",
				thinkingLevel: "low",
			}),
		).toEqual({ model: { provider: "p", modelId: "one", thinkingLevel: "low" } });
	});

	it("falls back to the first offered model when neither default is offered", () => {
		expect(
			resolveNewSessionDefaults(offered, settings({ provider: "gone", modelId: "nope" }), {
				provider: "gone",
				modelId: "also-nope",
			}),
		).toEqual({ model: { provider: "p", modelId: "one", thinkingLevel: "low" } });
	});

	it("falls back to the model's default thinking level when the chosen model does not support the saved one", () => {
		expect(
			resolveNewSessionDefaults(offered, settings({ provider: "p", modelId: "one", thinkingLevel: "high" }), null),
		).toEqual({ model: { provider: "p", modelId: "one", thinkingLevel: "low" } });
	});

	it("distinguishes an explicit off from an omitted level on a user's default model", () => {
		const model = { provider: "p", modelId: "two" };
		expect(resolveNewSessionDefaults(offered, settings({ ...model, thinkingLevel: "off" }), null).model).toEqual({
			...model,
			thinkingLevel: "off",
		});
		expect(resolveNewSessionDefaults(offered, settings(model), null).model).toEqual({
			...model,
			thinkingLevel: "high",
		});
	});

	it("uses the model's default thinking level when falling back to the system sessionModel preset", () => {
		expect(resolveNewSessionDefaults(offered, settings(null), { provider: "p", modelId: "two" })).toEqual({
			model: { provider: "p", modelId: "two", thinkingLevel: "high" },
		});
	});

	it("has no model when none is offered", () => {
		expect(resolveNewSessionDefaults([], settings(null), null)).toEqual({
			model: undefined,
		});
	});
});

describe("defaultThinkingLevel", () => {
	it("returns off when only off or nothing is offered", () => {
		expect(defaultThinkingLevel([])).toBe("off");
		expect(defaultThinkingLevel(["off"])).toBe("off");
	});

	it("returns the middle level among non-off levels, preferring the higher one on even counts", () => {
		expect(defaultThinkingLevel(["off", "high"])).toBe("high");
		expect(defaultThinkingLevel(["off", "low", "high"])).toBe("high");
		expect(defaultThinkingLevel(["off", "low", "medium", "high"])).toBe("medium");
		expect(defaultThinkingLevel(["off", "minimal", "low", "medium", "high"])).toBe("medium");
	});
});
