import { useLingui } from "@lingui/react/macro";
import { PaperclipIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PendingInput } from "./session-events";

/**
 * One message the owner sent during a run, shown where the transcript will place it
 * (doc/design/agent-runtime.md "Message delivery"). It leaves this row when `entry_appended` carries the entry the
 * message is placed as; the action places it now by ending the run.
 */
export function PendingRow({
	item,
	canInsert,
	inserting,
	onInsert,
}: {
	item: PendingInput;
	/** False while the decision dock holds the composer: a waiting decision keeps the run where it is. */
	canInsert: boolean;
	inserting: boolean;
	onInsert?: (submissionId: string) => void;
}) {
	const { t } = useLingui();
	return (
		<div className="flex flex-col items-end gap-1 py-1" data-testid="pending-message">
			<div className="max-w-[85%] rounded-2xl border border-dashed border-border bg-muted/50 px-3 py-2 text-sm break-words whitespace-pre-wrap text-foreground">
				{item.text}
				{item.attachmentCount > 0 && (
					<span className="mt-1 flex items-center justify-end gap-1 text-xs text-muted-foreground">
						<PaperclipIcon className="size-3" aria-hidden="true" />
						{item.attachmentCount}
					</span>
				)}
			</div>
			<div className="flex items-center gap-2 text-xs text-muted-foreground">
				<span>{t`Waiting to send after this step`}</span>
				{canInsert && onInsert !== undefined && (
					<Button
						type="button"
						variant="outline"
						size="xs"
						disabled={inserting}
						data-testid="insert-now"
						onClick={() => onInsert(item.submissionId)}
					>
						{t`Send now`}
					</Button>
				)}
			</div>
		</div>
	);
}
