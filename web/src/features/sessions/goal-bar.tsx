import type { SessionGoal } from "@crh/api";
import { Trans, useLingui } from "@lingui/react/macro";
import { Pause, Target } from "lucide-react";
import { ErrorText } from "@/components/error-state";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useSessionGoalCommand } from "./api";

export function GoalSide({
	sessionId,
	goal,
	isOwner,
	isMobile,
	open,
	onOpenChange,
}: {
	sessionId: string;
	goal: SessionGoal | null;
	isOwner: boolean;
	isMobile: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useLingui();
	const pause = useSessionGoalCommand(sessionId);
	const label =
		goal === null
			? t`No goal`
			: goal.state === "complete"
				? t`Goal complete`
				: goal.reasonCode === "user_paused" && goal.state === "blocked"
					? t`Goal paused`
					: goal.state === "blocked"
						? t`Goal blocked`
						: goal.armed
							? t`Goal in progress`
							: t`Goal waiting for a message`;
	const reason = goal?.reasonCode === "user_paused" ? t`Paused by the user.` : goal?.reason;
	const trigger = (onClick?: () => void) => (
		<Button
			type="button"
			variant="ghost"
			size="xs"
			className="h-7 min-w-0 flex-1 justify-end gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-normal text-muted-foreground hover:bg-accent/50"
			data-testid="goal-bar"
			aria-label={label}
			aria-expanded={open}
			title={label}
			onClick={onClick}
		>
			<Target className="size-3.5 shrink-0" aria-hidden="true" />
			<span className="min-w-0 truncate">{label}</span>
		</Button>
	);
	const details =
		goal === null ? (
			<p className="text-sm text-muted-foreground">
				<Trans>No session goal. Use /goal followed by your objective.</Trans>
			</p>
		) : (
			<div className="min-w-0 space-y-2 text-sm" data-testid="goal-details">
				<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
					<span>{label}</span>
					<span className="tabular-nums">
						<Trans>Round {goal.rounds}</Trans>
					</span>
				</div>
				<p className="truncate">{goal.objective}</p>
				{reason && goal.state !== "working" && (
					<p className="line-clamp-3 whitespace-pre-wrap wrap-anywhere text-muted-foreground">{reason}</p>
				)}
				{goal.state === "working" && (
					<p className="line-clamp-3 text-xs text-muted-foreground">
						<Trans>Up to {goal.roundLimit} automatic rounds between user messages.</Trans>
					</p>
				)}
				{(goal.state === "blocked" || (goal.state === "working" && !goal.armed)) && isOwner && (
					<p className="line-clamp-3 text-xs text-muted-foreground">
						<Trans>Send a new message to continue this goal.</Trans>
					</p>
				)}
				{isOwner && goal.state === "working" && goal.armed && (
					<Button
						type="button"
						variant="outline"
						size="xs"
						disabled={pause.isPending}
						onClick={() => pause.mutate({ action: "pause", goalId: goal.id })}
					>
						<Pause aria-hidden="true" />
						<Trans>Pause goal</Trans>
					</Button>
				)}
				{pause.error && <ErrorText error={pause.error} />}
			</div>
		);
	if (isMobile) {
		return (
			<>
				{trigger(() => onOpenChange(true))}
				<Sheet open={open} onOpenChange={onOpenChange}>
					<SheetContent side="bottom" className="max-h-[70vh]" data-testid="goal-sheet">
						<SheetTitle className="sr-only">
							<Trans>Goal</Trans>
						</SheetTitle>
						<div className="min-h-12 overflow-y-auto py-3 pl-3 pr-12">{details}</div>
					</SheetContent>
				</Sheet>
			</>
		);
	}
	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<PopoverTrigger render={trigger()} />
			<PopoverContent
				side="top"
				align="end"
				className="max-h-80 w-96 max-w-[calc(100vw-2rem)] overflow-x-hidden overflow-y-auto p-3"
				data-testid="goal-popover"
			>
				{details}
			</PopoverContent>
		</Popover>
	);
}
