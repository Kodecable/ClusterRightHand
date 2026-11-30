import { useLingui } from "@lingui/react/macro";
import { useEffect } from "react";
import { useShellChrome } from "@/lib/shell-chrome";
import { cn } from "@/lib/utils";
import { useSessionToolsRequired } from "./context";
import { FilesTab } from "./files-tab";
import { SessionToolsLauncher } from "./launcher";
import { DockSplitter } from "./splitter";
import type { SessionToolTab } from "./state";
import { SessionToolsTabs } from "./tabs";
import { TerminalTab } from "./terminal-tab";

/**
 * The session tools dock (doc/design/webui.md "Session tools"): a tabbed column on the right of the session. Opening it folds the system navigation to its icon rail, because the three columns need the
 * room; collapsing it restores whatever the user had chosen.
 *
 * Collapsing hides the column instead of unmounting it, so the open terminal keeps its attachment and its
 * output (the terminal itself runs on the node either way). Only leaving the sessions area unmounts this, and
 * the dock's state dies with the browser tab: it is never stored or shared.
 */
export default function SessionToolsDock() {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const chrome = useShellChrome();

	useEffect(() => {
		chrome.foldNavigation(tools.open);
		return () => chrome.foldNavigation(false);
	}, [chrome, tools.open]);

	const active = tools.tabs.find((tab) => tab.id === tools.activeId);
	return (
		<>
			{tools.open && <DockSplitter />}
			<section
				id="session-tools-dock"
				data-testid="session-tools-dock"
				data-open={tools.open}
				aria-label={t`Session tools`}
				className={cn(
					// The splitter's own line is the boundary, so the column carries no border of its own.
					"min-h-0 shrink-0 flex-col overflow-hidden bg-background",
					"hidden",
					tools.open && "lg:flex",
				)}
				style={{ width: tools.width }}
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
