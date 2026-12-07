import {
	type AvailableModel,
	BUILTIN_SESSION_COMMANDS,
	type ModelRef,
	type RulePreset,
	type ThinkingLevel,
} from "@crh/api";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { availableModel, thinkingLevelName } from "@/lib/thinking-level";

export const FRONTEND_SESSION_COMMANDS = ["model", "effort", "permission"] as const;
export type FrontendCommandName = (typeof FRONTEND_SESSION_COMMANDS)[number];
export type SlashCommandName = (typeof BUILTIN_SESSION_COMMANDS)[number] | FrontendCommandName;

const ALL_COMMAND_NAMES: readonly SlashCommandName[] = [...BUILTIN_SESSION_COMMANDS, ...FRONTEND_SESSION_COMMANDS];

/**
 * A command the session composer recognizes. The registry is the one place a
 * command's name, argument hint and translated description live, so the
 * completion popup and `parseSlashCommand` can never disagree about them.
 */
export interface SlashCommand {
	name: SlashCommandName;
	/** The argument hint shown after the name; a plain string stays untranslated. */
	args?: MessageDescriptor | string;
	description: MessageDescriptor;
}

const commandHints: Record<SlashCommandName, Omit<SlashCommand, "name">> = {
	compact: {
		args: msg`[instructions]`,
		description: msg`Summarize older context to free up the context window. Optional instructions guide the summary.`,
	},
	goal: {
		args: msg`[objective | pause]`,
		description: msg`Set, view, or pause the session goal.`,
	},
	model: {
		args: "<provider/modelId>",
		description: msg`Switch the model; it applies from the next turn.`,
	},
	effort: {
		args: "<level>",
		description: msg`Change the thinking level; it applies from the next turn.`,
	},
	permission: {
		args: "ask | auto | yolo",
		description: msg`Change the session rule preset.`,
	},
};

export const SLASH_COMMANDS: readonly SlashCommand[] = ALL_COMMAND_NAMES.map((name) => ({
	name,
	...commandHints[name],
}));

export const PERMISSION_COMMAND_OPTIONS: readonly { arg: string; preset: RulePreset; label: string }[] = [
	{ arg: "ask", preset: "ask", label: "Ask" },
	{ arg: "auto", preset: "auto_review", label: "Auto Review" },
	{ arg: "yolo", preset: "yolo", label: "Yolo" },
];

/** Exact match first, then case-insensitive match. */
function matchCasePriority<T>(items: readonly T[], query: string, keyOf: (item: T) => string): T | undefined {
	if (query === "") return undefined;
	const exact = items.find((item) => keyOf(item) === query);
	if (exact !== undefined) return exact;
	const lower = query.toLowerCase();
	return items.find((item) => keyOf(item).toLowerCase() === lower);
}

/** Match `/model <provider/modelId>` against full `provider/modelId` (never display name). */
export function resolveModelCommandArg(models: readonly AvailableModel[], arg: string): AvailableModel | undefined {
	return matchCasePriority(models, arg.trim(), (model) => `${model.provider}/${model.modelId}`);
}

/**
 * Match `/effort <level>`: display name first (exact, then case-insensitive), then pi-ai's built-in
 * level id (exact, then case-insensitive), restricted to the model's supported levels.
 */
export function resolveEffortCommandArg(
	model: AvailableModel | undefined,
	supportedLevels: readonly ThinkingLevel[],
	arg: string,
): ThinkingLevel | undefined {
	const trimmed = arg.trim();
	return (
		matchCasePriority(supportedLevels, trimmed, (level) => thinkingLevelName(model, level)) ??
		matchCasePriority(supportedLevels, trimmed, (level) => level)
	);
}

/** Match `/permission <ask|auto|yolo>` (exact, then case-insensitive). */
export function resolvePermissionCommandArg(arg: string): RulePreset | undefined {
	return matchCasePriority(PERMISSION_COMMAND_OPTIONS, arg.trim(), (option) => option.arg)?.preset;
}

function resolveCurrentModelEffort(
	models: readonly AvailableModel[],
	currentModel: ModelRef | undefined,
	args: string,
): ThinkingLevel | undefined {
	const model = availableModel(models, currentModel);
	return resolveEffortCommandArg(model, model?.thinkingLevels ?? ["off"], args);
}

/** Active argument-completion context when the user has typed `/<cmd> <query>`. */
export function parseSlashCommandArgQuery(text: string): { command: FrontendCommandName; query: string } | undefined {
	const match = /^\/(model|effort|permission)\s+([\s\S]*)$/.exec(text);
	if (match === null) return undefined;
	const command = match[1] as FrontendCommandName;
	return { command, query: (match[2] ?? "").trimStart() };
}

export function isFrontendSlashCommand(name: SlashCommandName): name is FrontendCommandName {
	return (FRONTEND_SESSION_COMMANDS as readonly string[]).includes(name);
}

/** Whether `args` already resolves to a valid target for `/model`, `/effort`, or `/permission`. */
export function isValidFrontendSlashCommandArg(
	name: FrontendCommandName,
	args: string,
	models: readonly AvailableModel[],
	currentModel: ModelRef | undefined,
): boolean {
	if (name === "model") return resolveModelCommandArg(models, args) !== undefined;
	if (name === "effort") return resolveCurrentModelEffort(models, currentModel, args) !== undefined;
	return resolvePermissionCommandArg(args) !== undefined;
}

export interface FrontendSlashCommandContext {
	name: FrontendCommandName;
	args: string;
	canConfigure: boolean;
	canChangePermission: boolean;
	models: readonly AvailableModel[];
	currentModel: ModelRef | undefined;
	onModelChange: (model: ModelRef) => void | Promise<void>;
	onThinkingLevelChange: (level: ThinkingLevel) => void | Promise<void>;
	onRulePresetChange: (preset: RulePreset) => void | Promise<void>;
	i18n: I18n;
}

export type FrontendSlashCommandResult = { ok: true } | { ok: false; message: string };

/**
 * Execute a pure-frontend config command (`/model`, `/effort`, `/permission`) without sending a chat message.
 */
export async function executeFrontendSlashCommand(
	ctx: FrontendSlashCommandContext,
): Promise<FrontendSlashCommandResult> {
	const { name, args, canConfigure, canChangePermission, models, currentModel, i18n } = ctx;
	if (!canConfigure) {
		return { ok: false, message: i18n._(msg`You do not have permission to configure this session.`) };
	}
	if (name === "model") {
		const matched = resolveModelCommandArg(models, args);
		if (matched === undefined) {
			return {
				ok: false,
				message: i18n._(msg`Unknown model. Use the full provider/modelId.`),
			};
		}
		await ctx.onModelChange({ provider: matched.provider, modelId: matched.modelId });
		return { ok: true };
	}
	if (name === "effort") {
		const level = resolveCurrentModelEffort(models, currentModel, args);
		if (level === undefined) {
			return {
				ok: false,
				message: i18n._(msg`Unsupported effort level for the current model.`),
			};
		}
		await ctx.onThinkingLevelChange(level);
		return { ok: true };
	}
	if (!canChangePermission) {
		return { ok: false, message: i18n._(msg`Only a configurable root session can change its permission preset.`) };
	}
	const preset = resolvePermissionCommandArg(args);
	if (preset === undefined) {
		return {
			ok: false,
			message: i18n._(msg`Unknown permission preset. Use ask, auto, or yolo.`),
		};
	}
	await ctx.onRulePresetChange(preset);
	return { ok: true };
}

/**
 * The command and trimmed arguments of an exact `/<name> [args]` draft, or
 * undefined for anything else. Only the exact name counts: `/compactor` is a
 * normal message rather than a fuzzy match for `/compact`.
 */
export function parseSlashCommand(text: string): { command: SlashCommand; args: string } | undefined {
	const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (match === null) return undefined;
	const name = match[1];
	if (name === undefined) return undefined;
	const command = SLASH_COMMANDS.find((candidate) => candidate.name === name);
	if (command === undefined) return undefined;
	return { command, args: (match[2] ?? "").trim() };
}

/**
 * The objective a `/goal <objective>` draft sets. A bare `/goal` opens the goal panel and `/goal pause`
 * pauses the goal, so neither is an objective; the rest of the text is the objective the server reads from
 * the placed message (doc/design/agent-runtime.md "Session goals").
 */
export function goalObjectiveArg(parsed: { command: SlashCommand; args: string } | undefined): string | undefined {
	if (parsed?.command.name !== "goal") return undefined;
	return parsed.args === "" || parsed.args === "pause" ? undefined : parsed.args;
}

/**
 * Whether a draft is a lone `/token` that names no registered command: it is
 * still a normal message, and the composer says so while the user can still
 * fix it.
 */
export function isUnknownSlashCommand(text: string): boolean {
	return parseSlashCommand(text) === undefined && /^\/\S+$/.test(text);
}

/**
 * The commands to suggest for a draft that is still one `/token` (no
 * whitespace yet): `/` lists every command, `/co` narrows to `/compact`, and
 * `/<unknown>` lists nothing. Whitespace anywhere, a leading space included,
 * means the user is past completion.
 */
export function slashSuggestions(text: string): SlashCommand[] {
	const match = /^\/(\S*)$/.exec(text);
	if (match === null) return [];
	const prefix = match[1] ?? "";
	return SLASH_COMMANDS.filter((command) => command.name.startsWith(prefix));
}
