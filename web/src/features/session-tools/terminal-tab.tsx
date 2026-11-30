import { Trans, useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { MaximizeIcon, SquareArrowOutUpRightIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ErrorState, ErrorText } from "@/components/error-state";
import { PageSkeleton } from "@/components/skeletons";
import { StatusText } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { useResizeTerminal, useTerminal } from "@/features/terminals/api";
import { TerminalView, type TerminalViewHandle } from "@/features/terminals/terminal-view";
import { isNotFound } from "@/lib/api/client";
import { terminalCommand, terminalHeading, terminalStateLabel, terminalStateTone } from "@/lib/terminal-format";

/**
 * One terminal in a dock tab (doc/design/webui.md "Session tools"): the same viewer as `/terminals/:id`, with
 * just the actions a narrow column needs. The grid belongs to the terminal, not the viewer, so **Fit to the
 * panel** is an explicit resize — every viewer adopts it — rather than an automatic fit; it takes the grid
 * this column's area holds (its own shape, not the 80:24 one) so the text stays at the default size. The
 * link opens the full page for the approval, signature and viewer details that do not belong in a column.
 */
export function TerminalTab({
	ptyId,
	autoFit = false,
	onLabel,
}: {
	ptyId: string;
	/** Fit the grid to the column once, when this tab first sees the terminal running. */
	autoFit?: boolean;
	onLabel?: (label: string) => void;
}) {
	const { t, i18n } = useLingui();
	const terminal = useTerminal(ptyId);
	const resize = useResizeTerminal();
	const viewer = useRef<TerminalViewHandle>(null);
	const [live, setLive] = useState<{ state?: string; title?: string; rows?: number; cols?: number }>({});
	const view = terminal.data;
	// A state frame carries the program's title before the next poll does, so it wins when present.
	const heading = view === undefined ? "" : terminalHeading(live.title ?? view.title, view.argv, t`Terminal`);
	const running = (live.state ?? view?.state) === "running";
	// The viewer's state frames carry the size before the next poll does.
	const size = live.rows !== undefined && live.cols !== undefined ? { rows: live.rows, cols: live.cols } : view?.size;

	// The tab follows the program's title, as the terminals list's title column does.
	useEffect(() => {
		if (heading !== "") onLabel?.(heading);
	}, [heading, onLabel]);

	// Fit to the panel gives the terminal the grid this column's own area holds: its shape, not 80:24.
	const fitToPanel = () => {
		const dimensions = viewer.current?.fillViewer();
		if (dimensions === undefined) return;
		resize.mutate({ id: ptyId, size: dimensions });
	};

	// A terminal this dock just created has no size anyone chose, so it takes the column's grid on its first
	// running frame instead of being opened as an 80-column grid shrunk to fit. Once is enough: a later fit is
	// the viewer's own decision, and the flag never fits a terminal that was already somebody's.
	const fitted = useRef(false);
	const fitOnce = (state: string | undefined) => {
		if (!autoFit || fitted.current || state !== "running") return;
		fitted.current = true;
		// Let the first frame apply its grid before measuring it.
		requestAnimationFrame(() => fitToPanel());
	};

	if (terminal.isPending) {
		return (
			<div className="min-h-0 flex-1 overflow-auto p-3">
				<PageSkeleton rows={2} />
			</div>
		);
	}
	if (terminal.error !== null && terminal.error !== undefined) {
		if (isNotFound(terminal.error)) {
			return (
				<p className="p-4 text-sm text-muted-foreground" data-testid="session-tools-terminal-gone">
					<Trans>This terminal is gone.</Trans>
				</p>
			);
		}
		return (
			<div className="p-3">
				<ErrorState error={terminal.error} retry={() => void terminal.refetch()} />
			</div>
		);
	}
	if (view === undefined) return null;

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-2 p-2" data-testid="session-tools-terminal">
			<div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
				{/* The tab already carries the program's title, so this line says which node and grid it is. */}
				<span
					className="min-w-0 flex-1 truncate"
					title={view.argv.length === 0 ? heading : terminalCommand(view.argv, t`Login shell`)}
					data-testid="session-tools-terminal-heading"
				>
					{view.nodeName ?? view.nodeId} · {size?.cols ?? view.size.cols} × {size?.rows ?? view.size.rows}
				</span>
				<StatusText tone={terminalStateTone(live.state ?? view.state)}>
					{terminalStateLabel(i18n, live.state ?? view.state)}
				</StatusText>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					disabled={!running || resize.isPending}
					aria-label={t`Fit to the panel`}
					title={t`Fit to the panel`}
					data-testid="session-tools-terminal-fit"
					onClick={fitToPanel}
				>
					<MaximizeIcon />
				</Button>
				<Button
					variant="ghost"
					size="icon-xs"
					render={<Link to="/terminals/$id" params={{ id: ptyId }} />}
					aria-label={t`Open on its own page`}
					title={t`Open on its own page`}
					data-testid="session-tools-terminal-page"
				>
					<SquareArrowOutUpRightIcon />
				</Button>
			</div>
			<ErrorText error={resize.error} />
			{view.state === "opening" ? (
				<p className="text-sm text-muted-foreground" data-testid="session-tools-terminal-opening">
					<Trans>
						Waiting for the terminal to open. Approvals and signatures are handled{" "}
						<Link to="/terminals/$id" params={{ id: ptyId }} className="underline">
							on its page
						</Link>
						.
					</Trans>
				</p>
			) : (
				<TerminalView
					ref={viewer}
					terminal={view}
					mode="panel"
					onState={(next) => {
						setLive((previous) => ({
							...previous,
							state: next.state,
							title: next.title,
							rows: next.rows,
							cols: next.cols,
						}));
						fitOnce(next.state);
					}}
				/>
			)}
		</div>
	);
}
