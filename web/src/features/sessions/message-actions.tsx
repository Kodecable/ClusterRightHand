import type { TurnUsage } from "@crh/api";
import { useLingui } from "@lingui/react/macro";
import { DatabaseIcon } from "lucide-react";
import { ShortDateTime } from "@/components/relative-time";
import { formatTokens } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/**
 * The small action row under a user message or a final answer (doc/design/webui.md "Message view"):
 * icon buttons such as Copy and, for the owner on an ended turn, Fork, and the message's time. The row
 * is always shown, in muted colours, so the actions are found without hovering.
 */
export function MessageActions({ children, className }: { children?: React.ReactNode; className?: string }) {
	return (
		<div
			data-testid="message-actions"
			className={cn("flex items-center gap-0.5 pt-0.5 text-muted-foreground", className)}
		>
			{children}
		</div>
	);
}

/**
 * When a message was sent (a user message) or finished (a final answer), in the action row, in the short
 * absolute form of a message stream (doc/design/webui.md "Status, time and task results"). Nothing is
 * shown for a message without a time.
 */
export function MessageTime({ at, className }: { at: number | undefined; className?: string }) {
	if (at === undefined || !Number.isFinite(at)) return null;
	return <ShortDateTime value={at} data-testid="message-time" className={cn("px-1 text-[11px]", className)} />;
}

/** A final answer finishes when its assistant message ends: its start plus how long it took. */
export function replyFinishedAt(item: { at?: number; durationMs?: number }): number | undefined {
	if (item.at === undefined) return undefined;
	return item.durationMs === undefined ? item.at : item.at + item.durationMs;
}

/**
 * A turn's summed tokens beside its reply actions, with the models and the input/cache/output breakdown in
 * the tooltip (doc/design/webui.md "Message rendering"). The server omits the usage when it is unknown, the
 * session is a subagent, or the turn is too long; the badge is then absent.
 */
export function TurnUsageBadge({ turnUsage }: { turnUsage: TurnUsage | undefined }) {
	const { t } = useLingui();
	const { locale } = useLocale();
	if (turnUsage === undefined) return null;
	const { usage, models } = turnUsage;
	const total = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
	if (total <= 0) return null;
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	const ratio = prompt > 0 ? Math.round((usage.cacheRead / prompt) * 100) : null;
	const title = [
		...models.map((model) => `${model.provider} / ${model.modelId}`),
		`${t`Input`}: ${formatTokens(usage.input, locale)}`,
		ratio === null
			? `${t`Cache`}: ${formatTokens(usage.cacheRead, locale)}`
			: `${t`Cache`}: ${formatTokens(usage.cacheRead, locale)} (${ratio}%)`,
		...(usage.cacheWrite > 0 ? [`${t`Cache write`}: ${formatTokens(usage.cacheWrite, locale)}`] : []),
		`${t`Output`}: ${formatTokens(usage.output, locale)}`,
	].join("\n");
	return (
		<span
			data-testid="turn-usage"
			role="img"
			title={title}
			aria-label={title}
			className="inline-flex shrink-0 items-center gap-1 px-1 text-[11px] whitespace-nowrap"
		>
			<DatabaseIcon className="size-3.5" aria-hidden="true" />
			{formatTokens(total, locale)}
		</span>
	);
}
