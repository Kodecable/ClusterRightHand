import type { PtyView } from "@crh/api";
import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { toast } from "sonner";
import { useSession } from "@/features/sessions/api";
import { useAssociateSession } from "@/features/terminals/api";
import { useAuth } from "@/lib/session";
import { terminalHeading } from "@/lib/terminal-format";
import { useSessionToolsRequired } from "./context";
import { terminalTab } from "./state";

/**
 * Opens a terminal as a dock tab (doc/design/webui.md "Session tools"), and — on a real session — associates
 * it with that session so the agent can use it (doc/design/pty.md "Access"). The association is the server's
 * `PUT /api/ptys/:id/sessions/:sessionId`; it is only attempted when the session and the terminal both belong
 * to the signed-in user, which is exactly the condition the server enforces, so a shared session or another
 * user's terminal never produces a rejected request. A failed association does not block the tab: the user is
 * told once and the terminal opens anyway.
 */
export function useOpenTerminalTab(): (terminal: PtyView, options?: { fit?: boolean }) => void {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const openTab = tools.openTab;
	const sessionId = tools.sessionId;
	const user = useAuth().user;
	const session = useSession(sessionId);
	const associate = useAssociateSession();
	const ownerId = session.data?.ownerUserId;

	return useCallback(
		(terminal: PtyView, options: { fit?: boolean } = {}) => {
			openTab(
				terminalTab(
					terminal.id,
					terminalHeading(terminal.title, terminal.argv, terminal.nodeName ?? terminal.nodeId),
					options,
				),
			);
			if (sessionId === undefined || user === null || ownerId !== user.id || terminal.userId !== user.id) return;
			associate.mutate(
				{ id: terminal.id, sessionId },
				{ onError: () => toast.error(t`The terminal could not be linked to this session.`) },
			);
		},
		[openTab, sessionId, ownerId, user, associate, t],
	);
}
