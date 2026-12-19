import { Trans, useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { MaximizeIcon, SquareArrowOutUpRightIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApprovalPanel } from "@/components/decision/approval-panel";
import { ErrorState, ErrorText } from "@/components/error-state";
import { PageSkeleton } from "@/components/skeletons";
import { StatusText } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { PtySignatureWait } from "@/features/authorizations/signature-wait";
import { useDecideTerminalApproval, useResizeTerminal, useTerminal } from "@/features/terminals/api";
import { GuestClaimConflictAlert, GuestInvitePanel } from "@/features/terminals/guest-invite-panel";
import { terminalSignatureRequest } from "@/features/terminals/signature";
import { TerminalView, type TerminalViewHandle } from "@/features/terminals/terminal-view";
import { isNotFound } from "@/lib/api/client";
import { useAuth } from "@/lib/session";
import {
	terminalCommand,
	terminalHeading,
	terminalHostLabel,
	terminalStateLabel,
	terminalStateTone,
} from "@/lib/terminal-format";

/**
 * One terminal in a dock tab (doc/design/webui.md "Session tools"): the same viewer as `/terminals/:id`, with
 * just the actions a narrow column needs. The grid belongs to the terminal, not the viewer, so **Fit to the
 * panel** is an explicit resize — every viewer adopts it — rather than an automatic fit; it takes the grid
 * this column's area holds (its own shape, not the 80:24 one) so the text stays at the default size.
 *
 * Waits blocking this terminal itself from opening are decided here: while the terminal is `opening`, its
 * own `pty.create` rule approval or opening signature wait renders the same shared panel as the terminal's
 * page, so opening the terminal in the column never sends the person to another page to unblock it. Any
 * other approval (such as `pty.io` tool calls once the terminal is running) belongs to the session's
 * decision dock or `/terminals/:id`, never a second panel in this tab. The page link keeps the viewer list
 * and the associations.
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
	const decide = useDecideTerminalApproval();
	const currentUser = useAuth().user;
	const viewer = useRef<TerminalViewHandle>(null);
	const [live, setLive] = useState<{ state?: string; title?: string; rows?: number; cols?: number }>({});
	const view = terminal.data;
	const opening = view?.state === "pending";
	const rawApproval = view?.approvalRequest ?? undefined;
	// Only waits blocking this terminal itself from opening belong in the dock tab: its own `pty.create`
	// or `guest.pty.create` approval or opening signature wait. Later `pty.io` tool-call approvals are
	// decided in the session's decision dock instead of rendering a second panel over the terminal screen.
	const approval =
		opening &&
		rawApproval !== undefined &&
		rawApproval.kind === "pty" &&
		rawApproval.id === ptyId &&
		(rawApproval.action.type === "pty.create" || rawApproval.action.type === "guest.pty.create")
			? rawApproval
			: undefined;
	// The signature wait is the same request the terminal's page builds, so both read alike.
	const signatureRequest = opening && view !== undefined ? terminalSignatureRequest(view, t`Login shell`) : undefined;
	// Only the terminal's user decides its rule approval; anyone the server lets sign sees the signature wait.
	const mayDecide = approval !== undefined && (currentUser === null || currentUser.id === view?.userId);
	const showApproval = approval !== undefined && mayDecide;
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
					{terminalHostLabel(view.host)}
					{size ? ` · ${size.cols} × ${size.rows}` : ""}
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
			<GuestClaimConflictAlert terminal={view} />
			{opening ? (
				signatureRequest !== undefined ? (
					<div className="min-h-0 flex-1 overflow-y-auto" data-testid="session-tools-terminal-signature">
						<PtySignatureWait
							terminalId={ptyId}
							request={signatureRequest}
							variant="inline"
							onChanged={() => void terminal.refetch()}
						/>
					</div>
				) : showApproval ? (
					<div className="min-h-0 flex-1 overflow-y-auto" data-testid="session-tools-terminal-approval">
						<ApprovalPanel
							request={approval}
							variant="inline"
							busy={decide.isPending}
							error={decide.error}
							onDecide={(body) => decide.mutate({ id: ptyId, body }, { onSuccess: () => void terminal.refetch() })}
						/>
					</div>
				) : (
					<p className="text-sm text-muted-foreground" data-testid="session-tools-terminal-opening">
						<Trans>Waiting for the terminal to open…</Trans>
					</p>
				)
			) : view.state === "awaiting_guest" ? (
				<div className="min-h-0 flex-1 overflow-y-auto">
					<GuestInvitePanel terminal={view} onChanged={() => void terminal.refetch()} />
				</div>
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
