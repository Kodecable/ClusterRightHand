import type { SystemUpdateCheck } from "@crh/api";
import { describe, expect, test, vi } from "vitest";
import {
	consumePendingSessionDraft,
	setPendingSessionDraft,
	subscribePendingSessionDraft,
} from "@/features/sessions/draft-prefill";
import { buildCrhsUpgradePrompt, resolveCrhsUpgradeRulePreset } from "./crhs-upgrade-prompt";

const CHECK: SystemUpdateCheck = {
	currentVersion: "0.4.0",
	latestVersion: "0.4.1",
	hasUpdate: true,
	status: "ok",
	releaseUrl: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.1",
	publishedAt: "2026-12-20T00:00:00Z",
	checkedAt: "2026-12-20T08:00:00Z",
	cached: false,
	warning: null,
	runtime: {
		arch: "amd64",
		databaseDriver: "sqlite",
		inContainer: false,
	},
};

describe("buildCrhsUpgradePrompt", () => {
	test("formats the English upgrade-planning prompt with runtime context and browser language", () => {
		const prompt = buildCrhsUpgradePrompt(CHECK, "zh-CN");

		expect(prompt).toContain("Plan a crhs upgrade: v0.4.0 -> v0.4.1");
		expect(prompt).toContain("Release URL: https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.1");
		expect(prompt).toContain("linux/amd64, database: sqlite, container: no");
		expect(prompt).toContain("Ask whether I want to back up the database or create a temporary restore point");
		expect(prompt).toContain("Read the release notes for v0.4.1");
		expect(prompt).toContain("verify the release hashes for v0.4.1");
		expect(prompt.endsWith("The user's browser language is zh-CN. Reply in that language.")).toBe(true);
	});

	test("falls back to English when browserLanguage is blank", () => {
		const prompt = buildCrhsUpgradePrompt(CHECK, "   ");
		expect(prompt.endsWith("The user's browser language is en. Reply in that language.")).toBe(true);
	});
});

describe("resolveCrhsUpgradeRulePreset", () => {
	test("keeps ask and auto_review, defaults unset to ask, and downgrades yolo to auto_review", () => {
		expect(resolveCrhsUpgradeRulePreset(undefined)).toBe("ask");
		expect(resolveCrhsUpgradeRulePreset(null)).toBe("ask");
		expect(resolveCrhsUpgradeRulePreset("ask")).toBe("ask");
		expect(resolveCrhsUpgradeRulePreset("auto_review")).toBe("auto_review");
		expect(resolveCrhsUpgradeRulePreset("yolo")).toBe("auto_review");
	});
});

describe("draft-prefill", () => {
	test("delivers directly to a mounted subscriber without leaving residual state", () => {
		const listener = vi.fn();
		const unsubscribe = subscribePendingSessionDraft(listener);
		try {
			setPendingSessionDraft("Plan a crhs upgrade");
			expect(listener).toHaveBeenCalledWith("Plan a crhs upgrade");
			expect(consumePendingSessionDraft()).toBeUndefined();
		} finally {
			unsubscribe();
		}
	});

	test("buffers the draft when no subscriber is mounted and consumes it once", () => {
		setPendingSessionDraft("Plan a crhs upgrade");
		expect(consumePendingSessionDraft()).toBe("Plan a crhs upgrade");
		expect(consumePendingSessionDraft()).toBeUndefined();
	});
});
