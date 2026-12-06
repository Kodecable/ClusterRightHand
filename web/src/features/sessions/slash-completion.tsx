import type { AvailableModel, ModelRef, SkillSuggestionsResponse } from "@crh/api";
import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type RefObject, useEffect, useId, useState } from "react";
import { http, queryString } from "@/lib/api/client";
import { availableModel, supportedThinkingLevels, thinkingLevelName } from "@/lib/thinking-level";
import { cn } from "@/lib/utils";
import {
	FRONTEND_SESSION_COMMANDS,
	isUnknownSlashCommand,
	isValidFrontendSlashCommandArg,
	PERMISSION_COMMAND_OPTIONS,
	parseSlashCommandArgQuery,
	slashSuggestions,
} from "./slash-commands";

interface SlashCompletionOptions {
	text: string;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	onComplete: (draft: string) => void;
	onSubmit: () => void;
	skillOwnerId: string | undefined;
	showCommands: boolean;
	showGoal?: boolean;
	/** Show `/model`, `/effort` (and `/permission` when `showPermission` is also true). */
	showConfigCommands?: boolean;
	showPermission?: boolean;
	models?: AvailableModel[];
	currentModel?: ModelRef;
}

interface CompletionOption {
	key: string;
	label: string;
	args?: string;
	description?: string;
	/** Draft inserted into the textarea when completed. */
	draft: string;
	testId: string;
}

const isFrontendCommand = (name: string): boolean => (FRONTEND_SESSION_COMMANDS as readonly string[]).includes(name);
const initialHighlight = { index: 0, byKeyboard: false };

export function useSlashCompletion({
	text,
	textareaRef,
	onComplete,
	onSubmit,
	skillOwnerId,
	showCommands,
	showGoal,
	showConfigCommands = false,
	showPermission = false,
	models = [],
	currentModel,
}: SlashCompletionOptions) {
	const { t, i18n } = useLingui();
	const [highlighted, setHighlighted] = useState(initialHighlight);
	const [dismissed, setDismissed] = useState(false);
	const listboxId = useId();
	const optionId = (index: number) => `${listboxId}-option-${index}`;
	const prefix = /^\/([a-z0-9-]{0,1024})$/.exec(text)?.[1];
	const argQuery = parseSlashCommandArgQuery(text);
	const skills = useQuery({
		queryKey: ["skill-suggestions", skillOwnerId, prefix],
		enabled: skillOwnerId !== undefined && prefix !== undefined,
		queryFn: ({ signal }) => http.get<SkillSuggestionsResponse>(`/me/skills${queryString({ prefix })}`, { signal }),
	});

	let suggestions: CompletionOption[] = [];
	if (argQuery !== undefined && showConfigCommands) {
		const q = argQuery.query.toLowerCase();
		if (argQuery.command === "model") {
			suggestions = models
				.map((m) => {
					const fullId = `${m.provider}/${m.modelId}`;
					return {
						key: `model:${fullId}`,
						label: fullId,
						description: m.name !== m.modelId ? m.name : undefined,
						draft: `/model ${fullId}`,
						testId: `slash-arg-${fullId}`,
					};
				})
				.filter((opt) => opt.label.toLowerCase().includes(q));
		} else if (argQuery.command === "effort") {
			const modelObj = availableModel(models, currentModel);
			const levels = supportedThinkingLevels(models, currentModel);
			suggestions = levels
				.map((level) => {
					const displayName = thinkingLevelName(modelObj, level);
					return {
						key: `effort:${level}`,
						label: displayName,
						draft: `/effort ${displayName}`,
						testId: `slash-arg-${displayName}`,
					};
				})
				.filter((opt) => opt.label.toLowerCase().includes(q));
		} else if (argQuery.command === "permission" && showPermission) {
			suggestions = PERMISSION_COMMAND_OPTIONS.filter((opt) => opt.arg.toLowerCase().includes(q)).map((opt) => ({
				key: `permission:${opt.arg}`,
				label: opt.arg,
				description: opt.label,
				draft: `/permission ${opt.arg}`,
				testId: `slash-arg-${opt.arg}`,
			}));
		}
	} else {
		const commands = slashSuggestions(text).filter((command) => {
			if (isFrontendCommand(command.name)) {
				if (!showConfigCommands) return false;
				if (command.name === "permission" && !showPermission) return false;
				return true;
			}
			if (!showCommands) return false;
			return showGoal || command.name !== "goal";
		});
		const skillItems = (skills.data?.skills ?? []).filter((skill) => !isFrontendCommand(skill.name));
		suggestions = [
			...commands.map((command) => ({
				key: `cmd:${command.name}`,
				label: `/${command.name}`,
				args:
					command.args === undefined
						? undefined
						: typeof command.args === "string"
							? command.args
							: i18n._(command.args),
				description: i18n._(command.description),
				draft: `/${command.name} `,
				testId: `slash-option-${command.name}`,
			})),
			...skillItems.map((skill) => ({
				key: `skill:${skill.name}`,
				label: `/${skill.name}`,
				description: skill.description,
				draft: `/${skill.name} `,
				testId: `slash-option-${skill.name}`,
			})),
		];
	}

	const index = Math.min(highlighted.index, suggestions.length - 1);
	const selected = suggestions[index];
	const open = selected !== undefined && !dismissed;
	const activeId = open ? optionId(index) : undefined;

	useEffect(() => {
		if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
	}, [activeId]);

	const reset = () => {
		setHighlighted(initialHighlight);
		setDismissed(false);
	};

	const complete = (draft: string) => {
		onComplete(draft);
		reset();
		requestAnimationFrame(() => {
			const element = textareaRef.current;
			element?.focus();
			element?.setSelectionRange(draft.length, draft.length);
		});
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
		if (!open) return false;
		switch (event.key) {
			case "ArrowDown":
				setHighlighted({ index: (index + 1) % suggestions.length, byKeyboard: true });
				break;
			case "ArrowUp":
				setHighlighted({ index: (index - 1 + suggestions.length) % suggestions.length, byKeyboard: true });
				break;
			case "Tab":
				complete(selected.draft);
				break;
			case "Escape":
				setDismissed(true);
				break;
			case "Enter": {
				if (event.shiftKey) return false;
				const submitTypedArgument =
					argQuery !== undefined &&
					!highlighted.byKeyboard &&
					isValidFrontendSlashCommandArg(argQuery.command, argQuery.query, models, currentModel);
				if (submitTypedArgument || text === selected.draft.trim()) {
					onSubmit();
				} else {
					complete(selected.draft);
				}
				break;
			}
			default:
				return false;
		}
		event.preventDefault();
		return true;
	};

	const menu = open && (
		<div
			id={listboxId}
			role="listbox"
			aria-label={t`Slash commands`}
			data-testid="slash-command-list"
			className="absolute bottom-full left-0 z-20 mb-1 max-h-[min(20rem,50vh)] w-full max-w-md overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
		>
			{suggestions.map((suggestion, optionIndex) => (
				<div
					key={suggestion.key}
					id={optionId(optionIndex)}
					role="option"
					aria-selected={optionIndex === index}
					tabIndex={-1}
					data-testid={suggestion.testId}
					className={cn(
						"cursor-pointer rounded-md px-2 py-1.5 text-sm",
						optionIndex === index && "bg-accent text-accent-foreground",
					)}
					onMouseEnter={() => setHighlighted({ index: optionIndex, byKeyboard: false })}
					onMouseDown={(event) => {
						event.preventDefault();
						complete(suggestion.draft);
					}}
				>
					<div className="flex flex-wrap items-baseline gap-x-1.5">
						<span className="font-mono">{suggestion.label}</span>
						{suggestion.args !== undefined && <span className="text-xs text-muted-foreground">{suggestion.args}</span>}
					</div>
					{suggestion.description !== undefined && (
						<p className="line-clamp-2 text-xs text-muted-foreground">{suggestion.description}</p>
					)}
				</div>
			))}
		</div>
	);

	return {
		inputProps: {
			role: "combobox",
			"aria-autocomplete": "list",
			"aria-controls": open ? listboxId : undefined,
			"aria-expanded": open,
			"aria-activedescendant": activeId,
		} as const,
		menu,
		onKeyDown,
		reset,
		unknownCommand:
			prefix === undefined && argQuery === undefined && suggestions.length === 0 && isUnknownSlashCommand(text),
	};
}
