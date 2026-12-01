import { useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { useShellChrome } from "@/lib/shell-chrome";
import { cn } from "@/lib/utils";
import { useSessionToolsRequired } from "./context";
import { FilesTab } from "./files-tab";
import { SessionToolsLauncher } from "./launcher";
import { DockSplitter } from "./splitter";
import { DOCK_ANIMATION_MS, type SessionToolTab } from "./state";
import { SessionToolsTabs } from "./tabs";
import { TerminalTab } from "./terminal-tab";

/**
 * The session tools dock (doc/design/webui.md "Session tools"): a tabbed column on the right of the session. Opening it folds the system navigation to its icon rail, because the three columns need the
 * room; collapsing it restores whatever the user had chosen.
 *
 * Collapsing hides the column instead of unmounting it, so the open terminal keeps its attachment and its
 * output (the terminal itself runs on the node either way). Leaving the sessions area unmounts this, but its
 * state lives in the shell for the whole browser tab, so coming back shows the same tabs and the same open or
 * collapsed state. Nothing is stored or shared.
 *
 * The entry and exit slide the column's content over the navigation's own fold time. The column's box never
 * animates: a width transition would refit the terminal on every frame, so the box takes its final width (or
 * keeps it until the exit ends), and only its position and opacity move (doc/design/webui.md "Session tools").
 */
export default function SessionToolsDock() {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const chrome = useShellChrome();
	const open = tools.open;

	// `shown` keeps the column in the layout during the exit; `entered` is where the content has slid to. A
	// column mounted already open starts settled, so returning to the sessions page does not replay the entry.
	const [shown, setShown] = useState(open);
	const [entered, setEntered] = useState(open);
	useEffect(() => {
		if (open) {
			setShown(true);
			// One painted frame at the closed position, then the transition runs.
			const frame = requestAnimationFrame(() => setEntered(true));
			return () => cancelAnimationFrame(frame);
		}
		setEntered(false);
		const timer = setTimeout(() => setShown(false), DOCK_ANIMATION_MS);
		return () => clearTimeout(timer);
	}, [open]);

	useEffect(() => {
		chrome.foldNavigation(open);
		return () => chrome.foldNavigation(false);
	}, [chrome, open]);

	const active = tools.tabs.find((tab) => tab.id === tools.activeId);
	return (
		<>
			{open && <DockSplitter />}
			<section
				id="session-tools-dock"
				data-testid="session-tools-dock"
				data-open={open}
				data-animation={open ? (entered ? "entered" : "entering") : shown ? "leaving" : "closed"}
				aria-label={t`Session tools`}
				className={cn(
					// The splitter's own line is the boundary, so the column carries no border of its own.
					"min-h-0 shrink-0 flex-col overflow-hidden bg-background",
					// Tailwind v4's `translate-x-*` writes the `translate` property, not `transform`.
					"transition-[translate,opacity] ease-linear motion-reduce:transition-none",
					entered ? "translate-x-0 opacity-100" : "translate-x-full opacity-0",
					shown ? "lg:flex" : "hidden",
				)}
				style={{ width: tools.width, transitionDuration: `${DOCK_ANIMATION_MS}ms` }}
			>
				<SessionToolsTabs />
				<div
					id="session-tools-panel"
					role="tabpanel"
					aria-labelledby={active === undefined ? undefined : `session-tools-tab-${active.id}`}
					className="flex min-h-0 flex-1 flex-col overflow-hidden"
				>
					<TabBody tab={active} relabel={tools.relabel} />
				</div>
			</section>
		</>
	);
}

function TabBody({ tab, relabel }: { tab: SessionToolTab | undefined; relabel: (id: string, label: string) => void }) {
	// No tab on screen is the launcher page, not an empty column.
	if (tab === undefined) return <SessionToolsLauncher />;
	if (tab.kind === "files") return <FilesTab key={tab.id} nodeId={tab.nodeId} nodeName={tab.nodeName} />;
	return (
		<TerminalTab
			key={tab.id}
			ptyId={tab.ptyId}
			autoFit={tab.fit === true}
			onLabel={(label) => relabel(tab.id, label)}
		/>
	);
}
