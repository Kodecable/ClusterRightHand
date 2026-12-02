import type { PtyView } from "@crh/api";
import { Trans, useLingui } from "@lingui/react/macro";
import { useId, useState } from "react";
import { EntityPicker } from "@/components/entity-picker";
import { ErrorText } from "@/components/error-state";
import { Button } from "@/components/ui/button";
import { DialogFooter, DialogScrollArea } from "@/components/ui/dialog";
import { useTerminals } from "@/features/terminals/api";

/**
 * Opening one of the terminals the caller can already see (doc/design/webui.md "Session tools"): the shared
 * entity picker, so a long list is searchable like every other entity, with the terminals this session is
 * already associated with listed first and marked. The panel is the dialog's body and owns its footer; opening
 * one hands the terminal to the host, which decides between a dock tab and the terminal's page.
 */
export function OpenTerminalPanel({
	sessionId,
	onClose,
	onOpen,
}: {
	sessionId?: string;
	onClose: () => void;
	onOpen: (terminal: PtyView) => void;
}) {
	const { t } = useLingui();
	const pickerId = useId();
	const terminals = useTerminals();
	const [selected, setSelected] = useState<string | null>(null);
	// The picker's options carry only the id, so the row the tab and the association need comes from the list
	// query both readers share.
	const chosen = terminals.data?.terminals.find((terminal) => terminal.id === selected);
	const busy = terminals.isFetching;
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-testid="open-terminal-panel">
			<DialogScrollArea className="mx-0 my-0 grid flex-1 content-start gap-2 px-4 py-4">
				<div className="grid gap-2" data-testid="open-terminal-picker">
					<EntityPicker
						kind="terminal"
						label={t`Terminal`}
						id={pickerId}
						value={selected}
						onChange={(id) => setSelected(id)}
						sessionId={sessionId}
						testId="open-terminal-picker"
					/>
					{terminals.data?.terminals.length === 0 ? (
						<p className="text-center text-sm text-muted-foreground" data-testid="open-terminal-empty">
							<Trans>No terminals yet. The New tab opens one.</Trans>
						</p>
					) : null}
				</div>
			</DialogScrollArea>
			{terminals.isError ? (
				<p role="alert" className="shrink-0 px-4 pb-3 text-sm text-danger">
					<ErrorText error={terminals.error} />
				</p>
			) : null}
			<DialogFooter className="mx-0 mb-0 rounded-none">
				<Button type="button" variant="outline" onClick={onClose} disabled={busy}>
					<Trans>Cancel</Trans>
				</Button>
				<Button
					type="button"
					disabled={chosen === undefined || busy}
					onClick={() => {
						if (chosen === undefined) return;
						onClose();
						onOpen(chosen);
					}}
				>
					<Trans>Open</Trans>
				</Button>
			</DialogFooter>
		</div>
	);
}
