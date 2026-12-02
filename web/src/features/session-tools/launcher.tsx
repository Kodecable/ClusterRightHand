import { useLingui } from "@lingui/react/macro";
import { FolderTreeIcon, type LucideIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";
import { usePtyEnabled } from "@/features/terminals/api";
import { useSessionToolsRequired } from "./context";
import { FilesDialog } from "./files-dialog";
import { filesTab } from "./state";
import { TerminalDialog } from "./terminal-dialog";
import { useOpenTerminalTab } from "./use-open-terminal";

/** One borderless, centred action of the launcher page. */
function LauncherButton({
	icon: Icon,
	label,
	testId,
	onClick,
}: {
	icon: LucideIcon;
	label: string;
	testId: string;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			className="flex w-44 flex-col items-center gap-2 rounded-lg px-4 py-3 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
			data-testid={testId}
			onClick={onClick}
		>
			<Icon className="size-6" aria-hidden="true" />
			<span>{label}</span>
		</button>
	);
}

/**
 * The dock's new-tab page (doc/design/webui.md "Session tools"): a couple of borderless, icon-led buttons in the
 * middle of the column. It is a starting point, so the first view replaces this tab. Files picks a node; Terminal
 * opens one dialog whose New and Open tabs create or reopen a terminal. The terminal button appears only while the
 * subsystem is on, like the navigation entry.
 */
export function SessionToolsLauncher() {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const ptyEnabled = usePtyEnabled().data === true;
	const openTerminalTab = useOpenTerminalTab();
	const [pickingFiles, setPickingFiles] = useState(false);
	const [choosingTerminal, setChoosingTerminal] = useState(false);
	return (
		<div
			className="flex h-full min-h-0 flex-col items-center justify-center gap-2 p-6"
			data-testid="session-tools-launcher"
		>
			<LauncherButton
				icon={FolderTreeIcon}
				label={t`Files`}
				testId="session-tools-launcher-files"
				onClick={() => setPickingFiles(true)}
			/>
			{ptyEnabled && (
				<LauncherButton
					icon={TerminalIcon}
					label={t`Terminal`}
					testId="session-tools-launcher-terminal"
					onClick={() => setChoosingTerminal(true)}
				/>
			)}
			{pickingFiles && (
				<FilesDialog
					onClose={() => setPickingFiles(false)}
					onOpen={(nodeId, nodeName) => {
						setPickingFiles(false);
						tools.openTab(filesTab(nodeId, nodeName));
					}}
				/>
			)}
			{choosingTerminal && (
				<TerminalDialog
					sessionId={tools.sessionId}
					onClose={() => setChoosingTerminal(false)}
					onCreated={(terminal, sized) => {
						setChoosingTerminal(false);
						// A terminal with no size yet takes the column's grid at once; an explicit size is kept.
						openTerminalTab(terminal, { fit: !sized });
					}}
					onOpened={(terminal) => {
						setChoosingTerminal(false);
						openTerminalTab(terminal);
					}}
				/>
			)}
		</div>
	);
}
