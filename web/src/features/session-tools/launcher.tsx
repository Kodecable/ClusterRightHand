import { useLingui } from "@lingui/react/macro";
import { FolderTreeIcon, type LucideIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";
import { FormDialog } from "@/components/dialogs";
import { EntityPicker } from "@/components/entity-picker";
import { FieldShell } from "@/components/form";
import { useNodeNames } from "@/features/nodes/api";
import { usePtyEnabled } from "@/features/terminals/api";
import { NewTerminalDialog } from "@/features/terminals/new-terminal-dialog";
import { useSessionToolsRequired } from "./context";
import { OpenTerminalDialog } from "./open-terminal-dialog";
import { filesTab } from "./state";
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

/** The node to browse: the shared node picker, as the new-terminal dialog uses it. */
function NodeFilesDialog({
	onClose,
	onOpen,
}: {
	onClose: () => void;
	onOpen: (nodeId: string, nodeName: string) => void;
}) {
	const { t } = useLingui();
	const [nodeId, setNodeId] = useState("");
	const nodeNames = useNodeNames();
	return (
		<FormDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={t`Node files`}
			submitLabel={t`Open`}
			submitDisabled={nodeId === ""}
			onSubmit={() => {
				if (nodeId === "") return;
				onOpen(nodeId, nodeNames.get(nodeId) ?? nodeId);
			}}
			testId="node-files-dialog"
		>
			<FieldShell id="node-files-node" label={t`Node`}>
				<EntityPicker
					kind="terminalNode"
					id="node-files-node"
					label={t`Node`}
					includeDisabled={false}
					value={nodeId === "" ? null : nodeId}
					onChange={(id) => setNodeId(id ?? "")}
					testId="node-files-node-picker"
				/>
			</FieldShell>
		</FormDialog>
	);
}

/**
 * The dock's new-tab page (doc/design/webui.md "Session tools"): a few borderless, icon-led buttons in the
 * middle of the column. It is a starting point, so the first view replaces this tab. The terminal actions
 * appear only while the subsystem is on, like the navigation entry.
 */
export function SessionToolsLauncher() {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const ptyEnabled = usePtyEnabled().data === true;
	const openTerminalTab = useOpenTerminalTab();
	const [pickingNode, setPickingNode] = useState(false);
	const [creatingTerminal, setCreatingTerminal] = useState(false);
	const [openingTerminal, setOpeningTerminal] = useState(false);
	return (
		<div
			className="flex h-full min-h-0 flex-col items-center justify-center gap-2 p-6"
			data-testid="session-tools-launcher"
		>
			<LauncherButton
				icon={FolderTreeIcon}
				label={t`Node files`}
				testId="session-tools-launcher-files"
				onClick={() => setPickingNode(true)}
			/>
			{ptyEnabled && (
				<>
					<LauncherButton
						icon={TerminalIcon}
						label={t`New terminal`}
						testId="session-tools-launcher-new-terminal"
						onClick={() => setCreatingTerminal(true)}
					/>
					<LauncherButton
						icon={TerminalIcon}
						label={t`Open terminal`}
						testId="session-tools-launcher-open-terminal"
						onClick={() => setOpeningTerminal(true)}
					/>
				</>
			)}
			{pickingNode && (
				<NodeFilesDialog
					onClose={() => setPickingNode(false)}
					onOpen={(nodeId, nodeName) => {
						setPickingNode(false);
						tools.openTab(filesTab(nodeId, nodeName));
					}}
				/>
			)}
			{creatingTerminal && (
				<NewTerminalDialog
					onClose={() => setCreatingTerminal(false)}
					onCreated={(terminal, sized) => {
						setCreatingTerminal(false);
						// A terminal with no size yet takes the column's grid at once; an explicit size is kept.
						openTerminalTab(terminal, { fit: !sized });
					}}
				/>
			)}
			{openingTerminal && (
				<OpenTerminalDialog
					onClose={() => setOpeningTerminal(false)}
					onOpen={(terminal) => {
						setOpeningTerminal(false);
						openTerminalTab(terminal);
					}}
				/>
			)}
		</div>
	);
}
