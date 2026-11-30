import { NodeFiles } from "@/features/nodes/node-files";

/**
 * One node's files in a dock tab: the node page's own Files view, so the dock and the node page show exactly
 * the same browser (doc/design/webui.md "Session tools"). The path belongs to this tab and dies with it.
 */
export function FilesTab({ nodeId, nodeName }: { nodeId: string; nodeName: string }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-auto p-3" data-testid="session-tools-files">
			<NodeFiles nodeId={nodeId} nodeName={nodeName} />
		</div>
	);
}
