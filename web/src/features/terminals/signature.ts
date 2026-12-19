import type { ApprovalRequest, PtyView } from "@crh/api";
import { terminalCommand } from "@/lib/terminal-format";

/**
 * The compact signature request of a privileged terminal (doc/design/access-control.md "Approvals"): the
 * server states the wait with `authorizationPhase`, and every surface that shows it — the terminal's page
 * and the session tools dock — renders this same request through the shared signature panel.
 */
export function terminalSignatureRequest(view: PtyView, loginShell: string): ApprovalRequest | undefined {
	if (view.authorizationPhase !== "preparing" && view.authorizationPhase !== "waiting") return undefined;
	const nodeName = view.host.kind === "node" ? view.host.nodeName : null;
	return {
		kind: "task",
		id: view.id,
		phase: "awaiting_signature",
		source: { type: "user", userId: view.userId, username: view.username ?? "" },
		action: { type: "exec", command: terminalCommand(view.argv, loginShell) },
		...(nodeName === null ? {} : { nodes: [nodeName] }),
		privileged: view.privileged,
		alwaysAllow: [],
	};
}
