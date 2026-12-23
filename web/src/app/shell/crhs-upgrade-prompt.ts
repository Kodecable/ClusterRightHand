import type { RulePreset, SystemUpdateCheck } from "@crh/api";

/**
 * Resolves the rule preset for a crhs upgrade-planning session from the user's default:
 * keeps `ask` and `auto_review`, and downgrades `yolo` to `auto_review`.
 */
export function resolveCrhsUpgradeRulePreset(defaultRulePreset: RulePreset | null | undefined): RulePreset {
	if (defaultRulePreset === "yolo" || defaultRulePreset === "auto_review") return "auto_review";
	return "ask";
}

/**
 * Builds the English upgrade-planning prompt for a crhs update session, instructing the agent to
 * inspect first, ask the user about backups/restore points, consult the built-in operations guide,
 * and reply in the user's browser language.
 */
export function buildCrhsUpgradePrompt(check: SystemUpdateCheck, browserLanguage: string): string {
	const current = check.currentVersion;
	const target = check.latestVersion ?? "latest";
	const lang = browserLanguage.trim() || "en";
	const contextLines = [
		...(check.releaseUrl ? [`- Release URL: ${check.releaseUrl}`] : []),
		`- Runtime environment: linux/${check.runtime.arch}, database: ${check.runtime.databaseDriver}, container: ${check.runtime.inContainer ? "yes" : "no"}`,
	];

	return [
		`Plan a crhs upgrade: v${current} -> v${target}`,
		"",
		"Context:",
		...contextLines,
		"",
		"Start with read-only inspection and planning only. Do not make any changes or restart services until I explicitly confirm:",
		"1. Identify the host running crhs and its deployment method (bundled /opt/crhs, container, or source). If the host cannot be confirmed or is not managed by CRH, report this to me and provide manual upgrade instructions instead.",
		"2. Ask whether I want to back up the database or create a temporary restore point, and confirm my preferences.",
		`3. Read the release notes for v${target} (highlighting any breaking changes or manual upgrade steps), consult the built-in operations guide's upgrade section, verify the release hashes for v${target}, and propose an upgrade plan (keeping in mind that restarting crhs interrupts this session).`,
		"4. Execute only after my confirmation. Once crhs is back online, verify the new version and service health, and ask whether to upgrade online crha nodes as well.",
		"",
		`The user's browser language is ${lang}. Reply in that language.`,
	].join("\n");
}
