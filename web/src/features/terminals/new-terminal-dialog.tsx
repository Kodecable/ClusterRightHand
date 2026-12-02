import { Trans } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { PanelDialog } from "@/components/dialogs";
import { NewTerminalPanel } from "./new-terminal-panel";

/**
 * The terminals page's "New terminal" dialog (doc/design/webui.md "Terminals page"): the shared creation panel
 * in its own frame, and the page's own outcome — the new terminal's page, where its attach happens once. The
 * session tools column shows the same panel in its Terminal dialog instead, so the form exists once.
 */
export function NewTerminalDialog({ onClose }: { onClose: () => void }) {
	const navigate = useNavigate();
	return (
		<PanelDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={<Trans>New terminal</Trans>}
			testId="new-terminal-dialog"
		>
			<NewTerminalPanel
				onClose={onClose}
				onCreated={(terminal) => void navigate({ to: "/terminals/$id", params: { id: terminal.id } })}
			/>
		</PanelDialog>
	);
}
