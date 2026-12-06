import type { AvailableModel, ThinkingLevel } from "@crh/api";
import { useLingui } from "@lingui/react/macro";
import { LightbulbIcon } from "lucide-react";
import { INLINE_CONTROL_CLASS } from "@/components/inline-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { thinkingLevelName } from "@/lib/thinking-level";
import { cn } from "@/lib/utils";

export interface ThinkingLevelSelectProps {
	/** The current model, for its custom display names; built-in models show the raw level ids. */
	model: AvailableModel | undefined;
	/** Only the current model's supported levels. */
	levels: ThinkingLevel[];
	value: ThinkingLevel;
	onChange: (level: ThinkingLevel) => void;
	label?: string;
	disabled?: boolean;
	id?: string;
	title?: string;
	dataTestId?: string;
	/** `inline` drops the form-field chrome for a composer footer trigger. */
	variant?: "default" | "inline";
}

/**
 * The thinking level picker shown next to a model (doc/design/webui.md "Composer"): only
 * the levels the current model supports, with the caller hiding it when that is
 * only `off`.
 */
export function ThinkingLevelSelect({
	model,
	levels,
	value,
	onChange,
	label,
	disabled,
	id,
	title,
	dataTestId,
	variant = "default",
}: ThinkingLevelSelectProps) {
	const { t } = useLingui();
	const inline = variant === "inline";
	return (
		<Select
			value={value}
			onValueChange={(next) => {
				if (typeof next === "string" && next !== value && levels.includes(next as ThinkingLevel)) {
					onChange(next as ThinkingLevel);
				}
			}}
			disabled={disabled}
		>
			<SelectTrigger
				id={id}
				aria-label={label ?? t`Thinking level`}
				title={title}
				size={inline ? "xs" : "default"}
				showIcon={!inline}
				data-testid={dataTestId}
				className={cn("w-full", inline && INLINE_CONTROL_CLASS)}
			>
				<SelectValue>
					{(current: string | null) => {
						const level = (current as ThinkingLevel | null) ?? "off";
						const text = thinkingLevelName(model, level);
						return inline ? (
							<span className="inline-flex min-w-0 items-center gap-1">
								<LightbulbIcon className="size-3.5 shrink-0" aria-hidden="true" />
								<span className="min-w-0 truncate">{text}</span>
							</span>
						) : (
							text
						);
					}}
				</SelectValue>
			</SelectTrigger>
			<SelectContent side={inline ? "top" : undefined} align={inline ? "start" : undefined}>
				{levels.map((level) => (
					<SelectItem key={level} value={level}>
						{thinkingLevelName(model, level)}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
