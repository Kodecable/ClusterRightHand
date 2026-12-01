import { useLingui } from "@lingui/react/macro";
import { Outlet, useLocation, useParams } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { SessionToolsRoom, useSessionTools } from "@/features/session-tools/context";
import { useElementWidth } from "@/hooks/use-element-width";
import { cn } from "@/lib/utils";
import { SessionList } from "./session-list";

/** The dock loads the first time it opens: its file view and terminals must not weigh on first paint. */
const SessionToolsDock = lazy(() => import("@/features/session-tools/dock"));

/**
 * The sessions section's layout: the virtualised, cursor-paged, SSE-patched
 * session list column on the left, the routed page, and the optional session tools dock on the
 * right
 * (doc/design/webui.md "Session interface"). Below `lg` the navigation sidebar, the list and a
 * session do not fit side by side, so a session-shaped page (`/sessions/new` or
 * `/sessions/:id`) takes the main view. The `/sessions` index renders the draft
 * too, but is not session-shaped: on narrow screens the list is the main view and
 * the draft is hidden, while `lg` and up show both side by side. The page's back
 * button returns to `/sessions`, which shows the list on narrow screens.
 *
 * The dock's state lives in the shell, above every routed page, so it survives a switch between sessions and
 * a visit to another page (doc/design/webui.md "Session tools"); this layout only lends the dock its room.
 */
export function SessionsLayout() {
	const params = useParams({ strict: false }) as { sessionId?: string };
	const location = useLocation();
	// The draft page is a session-shaped page too: it takes the second column instead of the list.
	const draft = location.pathname === "/sessions/new";
	const openSession = draft || (params.sessionId !== undefined && params.sessionId !== "");
	// The row measures itself: the dock's split follows the room this layout has, not the window's width.
	const [row, areaWidth] = useElementWidth<HTMLDivElement>();
	return (
		<SessionToolsRoom areaWidth={areaWidth} sessionId={params.sessionId}>
			<div
				ref={row}
				className="flex min-h-0 flex-1"
				data-slot="sessions-layout"
				data-open-session={openSession ? "true" : "false"}
			>
				<SessionListColumn openSession={openSession} sessionId={params.sessionId} />
				<SessionPane openSession={openSession} />
				{/* The tools dock sits on the right: the session list keeps the left, and the splitter there is
				    the dock's left edge, so the divider follows the pointer as the column grows or shrinks. */}
				<SessionToolsSlot />
			</div>
		</SessionToolsRoom>
	);
}

/**
 * The session list column. While the dock is open and the row cannot hold all three columns, the list steps
 * out instead of squeezing the session: `dockMetrics` decides, and the dock's own button brings it back.
 */
function SessionListColumn({ openSession, sessionId }: { openSession: boolean; sessionId?: string }) {
	const { t } = useLingui();
	const tools = useSessionTools();
	const folded = tools !== undefined && !tools.showList;
	const shape = openSession
		? cn("hidden w-72", !folded && "lg:flex")
		: cn("flex w-full", folded ? "lg:hidden" : "lg:w-72");
	return (
		<aside
			data-slot="session-list-slot"
			data-testid="session-list-slot"
			aria-label={t`Session list`}
			className={cn("min-h-0 shrink-0 flex-col overflow-hidden border-r bg-background", shape)}
		>
			<SessionList selectedId={sessionId} />
		</aside>
	);
}

/** Mounts the dock only after its first open, and reserves its width while its chunk loads. */
function SessionToolsSlot() {
	const tools = useSessionTools();
	if (tools === undefined || !tools.everOpened) return null;
	return (
		<Suspense
			fallback={
				tools.open ? (
					<div
						className="hidden shrink-0 border-r bg-background lg:block"
						style={{ width: tools.width }}
						aria-hidden="true"
					/>
				) : null
			}
		>
			<SessionToolsDock />
		</Suspense>
	);
}

/** One reading column for the session page and the draft page alike (doc/design/webui.md "Session page"). */
function SessionPane({ openSession }: { openSession: boolean }) {
	return (
		<div
			data-slot="session-pane"
			className={cn(
				"@container/session min-w-0 flex-1 overflow-hidden [--session-column:52rem]",
				openSession ? "block" : "hidden lg:block",
			)}
		>
			<Outlet />
		</div>
	);
}
