import type { PtyView } from "@crh/api";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { PanelDialog } from "@/components/dialogs";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { NewTerminalPanel } from "@/features/terminals/new-terminal-panel";
import { OpenTerminalPanel } from "./open-terminal-panel";

/**
 * The dock's terminal dialog (doc/design/webui.md "Session tools"): one frame with two plain tabs over the same
 * panels the terminals page uses — creating one (the shared `NewTerminalPanel`, whose page outcome this dialog
 * replaces with a dock tab) and opening one that already exists. The dialog owns no terminal behavior: each
 * panel keeps its form, validation and footer, and hands the result to the caller.
 */
export function TerminalDialog({
	sessionId,
	onClose,
	onCreated,
	onOpened,
}: {
	sessionId?: string;
	onClose: () => void;
	/** A created terminal; `sized` says the form asked for rows and columns, so the dock must not fit it. */
	onCreated: (terminal: PtyView, sized: boolean) => void;
	onOpened: (terminal: PtyView) => void;
}) {
	const { t } = useLingui();
	const [tab, setTab] = useState<string>("new");
	return (
		<PanelDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={<Trans>Terminal</Trans>}
			testId="terminal-dialog"
		>
			<Tabs value={tab} onValueChange={(next) => setTab(String(next))} className="min-h-0 flex-1 gap-0">
				<TabsList variant="line" aria-label={t`Terminal`} className="shrink-0 justify-start px-4 pt-2">
					<TabsTrigger value="new" data-testid="terminal-dialog-tab-new">
						<Trans>New</Trans>
					</TabsTrigger>
					<TabsTrigger value="open" data-testid="terminal-dialog-tab-open">
						<Trans>Attach</Trans>
					</TabsTrigger>
				</TabsList>
				<TabsContent value="new" className="flex min-h-0 flex-1 flex-col">
					<NewTerminalPanel onClose={onClose} onCreated={onCreated} submitLabel={<Trans>Create</Trans>} />
				</TabsContent>
				<TabsContent value="open" className="flex min-h-0 flex-1 flex-col">
					<OpenTerminalPanel sessionId={sessionId} onClose={onClose} onOpen={onOpened} />
				</TabsContent>
			</Tabs>
		</PanelDialog>
	);
}
