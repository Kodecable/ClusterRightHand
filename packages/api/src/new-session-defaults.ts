import type { AvailableModel, ModelRef, ResolvedModelRef, ThinkingLevel } from "./models.ts";
import type { UserSettings } from "./user-settings.ts";

export interface ResolvedNewSessionDefaults {
	model: ResolvedModelRef | undefined;
}

const sameModel = (a: ModelRef, b: ModelRef): boolean => a.provider === b.provider && a.modelId === b.modelId;

/**
 * The default thinking level for a model: the middle (higher on even counts) level among those other
 * than `off`, or `off` when only `off` (or nothing) is offered.
 */
export function defaultThinkingLevel(levels: readonly ThinkingLevel[]): ThinkingLevel {
	const nonOff = levels.filter((level) => level !== "off");
	return nonOff[Math.floor(nonOff.length / 2)] ?? "off";
}

/**
 * A new session's defaults (doc/design/webui.md "Message rendering"): the user's default model, then the
 * session model preset, then the first offered model. A default a provider no longer offers falls
 * through. A missing or unsupported level falls back to the chosen model's default level.
 *
 * Shared by the WebUI's new-session page and the chat channels' draft, so the two entry points cannot
 * disagree about the priority or the fallback.
 */
export function resolveNewSessionDefaults(
	available: readonly AvailableModel[],
	settings: UserSettings | null,
	sessionModel: ModelRef | null,
): ResolvedNewSessionDefaults {
	for (const candidate of [settings?.defaultModel, sessionModel]) {
		if (candidate == null) continue;
		const found = available.find((model) => sameModel(model, candidate));
		if (found === undefined) continue;
		const savedLevel = candidate.thinkingLevel;
		const level =
			savedLevel !== undefined && found.thinkingLevels.includes(savedLevel)
				? savedLevel
				: defaultThinkingLevel(found.thinkingLevels);
		return { model: { provider: found.provider, modelId: found.modelId, thinkingLevel: level } };
	}
	const first = available[0];
	return {
		model:
			first === undefined
				? undefined
				: {
						provider: first.provider,
						modelId: first.modelId,
						thinkingLevel: defaultThinkingLevel(first.thinkingLevels),
					},
	};
}
