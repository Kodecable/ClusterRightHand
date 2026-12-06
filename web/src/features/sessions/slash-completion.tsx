import type { SkillSuggestionsResponse } from "@crh/api";
import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type RefObject, useEffect, useId, useState } from "react";
import { http, queryString } from "@/lib/api/client";
import { cn } from "@/lib/utils";
import { isUnknownSlashCommand, slashSuggestions } from "./slash-commands";

interface SlashCompletionOptions {
	text: string;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	onComplete: (draft: string) => void;
	onSubmit: () => void;
	skillOwnerId: string | undefined;
	showCommands: boolean;
	showGoal?: boolean;
}

export function useSlashCompletion({
	text,
	textareaRef,
	onComplete,
	onSubmit,
	skillOwnerId,
	showCommands,
	showGoal,
}: SlashCompletionOptions) {
	const { t, i18n } = useLingui();
	const [highlighted, setHighlighted] = useState(0);
	const [dismissed, setDismissed] = useState(false);
	const listboxId = useId();
	const optionId = (index: number) => `${listboxId}-option-${index}`;
	const prefix = /^\/([a-z0-9-]{0,1024})$/.exec(text)?.[1];
	const skills = useQuery({
		queryKey: ["skill-suggestions", skillOwnerId, prefix],
		enabled: skillOwnerId !== undefined && prefix !== undefined,
		queryFn: ({ signal }) => http.get<SkillSuggestionsResponse>(`/me/skills${queryString({ prefix })}`, { signal }),
	});
	const commands = showCommands ? slashSuggestions(text).filter((command) => showGoal || command.name !== "goal") : [];
	const suggestions = [...commands, ...(skills.data?.skills ?? [])];
	const index = Math.min(highlighted, suggestions.length - 1);
	const selected = suggestions[index];
	const open = selected !== undefined && !dismissed;
	const activeId = open ? optionId(index) : undefined;

	useEffect(() => {
		if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
	}, [activeId]);

	const reset = () => {
		setHighlighted(0);
		setDismissed(false);
	};

	const complete = (name: string) => {
		const draft = `/${name} `;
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
				setHighlighted((index + 1) % suggestions.length);
				break;
			case "ArrowUp":
				setHighlighted((index - 1 + suggestions.length) % suggestions.length);
				break;
			case "Tab":
				complete(selected.name);
				break;
			case "Escape":
				setDismissed(true);
				break;
			case "Enter":
				if (event.shiftKey) return false;
				if (text === `/${selected.name}`) onSubmit();
				else complete(selected.name);
				break;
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
					key={suggestion.name}
					id={optionId(optionIndex)}
					role="option"
					aria-selected={optionIndex === index}
					tabIndex={-1}
					data-testid={`slash-option-${suggestion.name}`}
					className={cn(
						"cursor-pointer rounded-md px-2 py-1.5 text-sm",
						optionIndex === index && "bg-accent text-accent-foreground",
					)}
					onMouseEnter={() => setHighlighted(optionIndex)}
					onMouseDown={(event) => {
						event.preventDefault();
						complete(suggestion.name);
					}}
				>
					<div className="flex flex-wrap items-baseline gap-x-1.5">
						<span className="font-mono">/{suggestion.name}</span>
						{"args" in suggestion && suggestion.args !== undefined && (
							<span className="text-xs text-muted-foreground">
								{typeof suggestion.args === "string" ? suggestion.args : i18n._(suggestion.args)}
							</span>
						)}
					</div>
					<p className="line-clamp-2 text-xs text-muted-foreground">
						{typeof suggestion.description === "string" ? suggestion.description : i18n._(suggestion.description)}
					</p>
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
		unknownCommand: prefix === undefined && suggestions.length === 0 && isUnknownSlashCommand(text),
	};
}
