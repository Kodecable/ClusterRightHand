import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { FormDialog } from "@/components/dialogs";
import { EntityPicker } from "@/components/entity-picker";
import { FieldShell } from "@/components/form";
import { useNodeNames } from "@/features/nodes/api";

/**
 * The dock's files dialog (doc/design/webui.md "Session tools"): pick the node whose files the new tab shows.
 * The files view itself is the node page's browser, so this only chooses the node.
 */
export function FilesDialog({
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
			title={t`Files`}
			submitLabel={t`Open`}
			submitDisabled={nodeId === ""}
			onSubmit={() => {
				if (nodeId === "") return;
				onOpen(nodeId, nodeNames.get(nodeId) ?? nodeId);
			}}
			testId="files-dialog"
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
