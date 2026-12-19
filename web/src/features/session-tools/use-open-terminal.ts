import type { PtyView } from "@crh/api";
import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { toast } from "sonner";
import { useSession } from "@/features/sessions/api";
import { type AssociationInput, useAssociateSession } from "@/features/terminals/api";
import { ApiError } from "@/lib/api/client";
import { useAuth } from "@/lib/session";
import { terminalHeading, terminalHostLabel } from "@/lib/terminal-format";
import { useSessionToolsRequired } from "./context";
import { terminalTab } from "./state";

/** Number of retries after an initial transient association failure. */
export const ASSOCIATE_RETRY_MAX = 5;
/** Delay between association retry attempts. */
export const ASSOCIATE_RETRY_DELAY_MS = 5_000;

/** Network errors, timeouts, rate limits, and 5xx responses are worth retrying; deterministic 4xx errors are not. */
export function isTransientAssociationError(err: unknown): boolean {
	if (!(err instanceof ApiError)) return true;
	return err.status >= 500 || err.status === 408 || err.status === 429;
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs a terminal-session association outside the launcher's mount lifecycle so switching immediately to the
 * new tab does not cancel retries. Retries transient failures up to {@link ASSOCIATE_RETRY_MAX} times every
 * {@link ASSOCIATE_RETRY_DELAY_MS} ms, then invokes `onFailed` once retries are exhausted (or at once on a
 * deterministic 4xx error).
 */
export async function associateWithRetry(
	associate: (input: AssociationInput) => Promise<unknown>,
	input: AssociationInput,
	onFailed: () => void,
	options: { maxRetries?: number; delayMs?: number } = {},
): Promise<boolean> {
	const maxRetries = options.maxRetries ?? ASSOCIATE_RETRY_MAX;
	const delayMs = options.delayMs ?? ASSOCIATE_RETRY_DELAY_MS;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			await associate(input);
			return true;
		} catch (err) {
			if (!isTransientAssociationError(err) || attempt >= maxRetries) {
				onFailed();
				return false;
			}
			await wait(delayMs);
		}
	}
	return false;
}

/**
 * Opens a terminal as a dock tab (doc/design/webui.md "Session tools"), and associates it with the current
 * session (`PUT /api/ptys/:id/sessions/:sessionId`) when both belong to the signed-in user and it is not
 * already linked. Transient failures retry up to 5 times every 5 seconds in the background; if retries are
 * exhausted (or the server returns a non-transient 4xx), an error toast is shown without closing the tab.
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
					terminalHeading(terminal.title, terminal.argv, terminalHostLabel(terminal.host)),
					options,
				),
			);
			if (user === null || ownerId !== user.id || terminal.userId !== user.id) return;
			if (terminal.creatingSessionId === sessionId || terminal.sessionIds.includes(sessionId)) return;
			const errorMessage = t`The terminal could not be linked to this session.`;
			void associateWithRetry(
				(input) => associate.mutateAsync(input),
				{ id: terminal.id, sessionId },
				() => toast.error(errorMessage),
			);
		},
		[openTab, sessionId, ownerId, user, associate, t],
	);
}
