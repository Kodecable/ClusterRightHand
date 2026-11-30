import type { PtyView } from "@crh/api";
import { Trans, useLingui } from "@lingui/react/macro";
import { useId, useState } from "react";
import { FormDialog } from "@/components/dialogs";
import { EntityPicker } from "@/components/entity-picker";
import { ErrorText } from "@/components/error-state";
import { useTerminals } from "@/features/terminals/api";
import { useSessionToolsRequired } from "./context";

/**
 * Picking one of the terminals the caller can already see (doc/design/webui.md "Session tools"): the shared
 * entity picker, so a long list is searchable like every other entity, with the terminals this session is
 * already associated with listed first and marked. Opening one hands the tab over; associating it with the
 * session is the caller's business.
 */
export function OpenTerminalDialog({ onClose, onOpen }: { onClose: () => void; onOpen: (terminal: PtyView) => void }) {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const pickerId = useId();
	const terminals = useTerminals();
	const [selected, setSelected] = useState<string | null>(null);
	// The picker's options carry only the id, so the row the tab and the association need comes from the list
	// query both readers share.
	const chosen = terminals.data?.terminals.find((terminal) => terminal.id === selected);

	return (
		<FormDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={t`Open terminal`}
			submitLabel={t`Open`}
			submitDisabled={chosen === undefined}
			busy={terminals.isFetching}
			error={terminals.isError ? <ErrorText error={terminals.error} /> : undefined}
			onSubmit={() => {
				if (chosen === undefined) return;
				onClose();
				onOpen(chosen);
			}}
			testId="open-terminal-dialog"
		>
			<div className="grid gap-2 px-4 py-2" data-testid="open-terminal-picker">
				<EntityPicker
					kind="terminal"
					label={t`Terminal`}
					id={pickerId}
					value={selected}
					onChange={(id) => setSelected(id)}
					sessionId={tools.sessionId}
					testId="open-terminal-picker"
				/>
				{terminals.data?.terminals.length === 0 ? (
					<p className="text-center text-sm text-muted-foreground" data-testid="open-terminal-empty">
						<Trans>No terminals yet. New terminal opens one.</Trans>
					</p>
				) : null}
			</div>
		</FormDialog>
	);
}
