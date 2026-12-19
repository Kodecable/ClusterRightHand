import type { PtyView } from "@crh/api";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { CodeText } from "@/components/code-text";
import { ErrorText } from "@/components/error-state";
import { DateTime } from "@/components/relative-time";
import { Panel, SectionHeader } from "@/components/section";
import { Button } from "@/components/ui/button";
import { useReissueGuestInvite } from "./api";
import { clearGuestInviteUrl, loadGuestInviteUrl, saveGuestInviteUrl } from "./guest-invite-storage";

/** Prominent conflict warning shown across all lifecycle states whenever a consumed invite secret was reused. */
export function GuestClaimConflictAlert({ terminal }: { terminal: PtyView }) {
	const guestPhase = terminal.host.kind === "guest" ? terminal.host.phase : null;
	useEffect(() => {
		if (terminal.host.kind === "guest" && (terminal.state !== "awaiting_guest" || guestPhase !== "invited")) {
			clearGuestInviteUrl(terminal.id);
		}
	}, [terminal.id, terminal.host.kind, terminal.state, guestPhase]);
	if (terminal.host.kind !== "guest" || !terminal.host.claimConflict) return null;
	return (
		<p
			role="alert"
			data-testid="guest-claim-conflict"
			className="rounded-md border border-danger/50 bg-danger/10 px-3 py-2 text-sm text-danger"
		>
			<Trans>
				Warning: this invite secret was reused by another client. Someone else may have claimed the invite; closing this
				terminal is recommended.
			</Trans>
		</p>
	);
}

/** Shared awaiting_guest panel (invite instructions, reissue, or claimed confirmation wait). */
export function GuestInvitePanel({ terminal, onChanged }: { terminal: PtyView; onChanged?: () => void }) {
	const { t } = useLingui();
	const reissue = useReissueGuestInvite();
	const [inviteUrl, setInviteUrl] = useState<string | null>(() => loadGuestInviteUrl(terminal.id));

	const guestPhase = terminal.host.kind === "guest" ? terminal.host.phase : null;
	const inviteExpiresAt = terminal.host.kind === "guest" ? terminal.host.inviteExpiresAt : null;

	useEffect(() => {
		if (
			terminal.state !== "awaiting_guest" ||
			guestPhase !== "invited" ||
			(inviteExpiresAt !== null && Date.parse(inviteExpiresAt) <= Date.now())
		) {
			clearGuestInviteUrl(terminal.id);
			setInviteUrl(null);
			return;
		}
		setInviteUrl(loadGuestInviteUrl(terminal.id));
	}, [terminal.id, terminal.state, guestPhase, inviteExpiresAt]);

	if (terminal.host.kind !== "guest") return null;

	const directCommand = inviteUrl ? `crhu pty '${inviteUrl}'` : null;
	const stdinCommand = inviteUrl ? `printf '%s\\n' '${inviteUrl}' | crhu pty -` : null;

	return (
		<Panel className="grid min-w-0 gap-3 overflow-hidden" data-testid="guest-invite-panel">
			{terminal.host.phase === "invited" ? (
				<>
					<SectionHeader title={<Trans>Waiting for guest to connect</Trans>} />
					<p className="text-xs text-muted-foreground">
						<Trans>
							Invite expires at <DateTime value={terminal.host.inviteExpiresAt} />.
						</Trans>
					</p>
					{directCommand && stdinCommand ? (
						<div className="grid min-w-0 gap-2">
							<CodeText text={directCommand} maxLines={0} label={t`Command`} />
							<p className="text-xs text-muted-foreground">
								<Trans>On multi-user machines, pass the link via stdin to avoid process-list exposure:</Trans>
							</p>
							<CodeText text={stdinCommand} maxLines={0} label={t`Command (stdin)`} />
						</div>
					) : (
						<p className="text-sm text-muted-foreground">
							<Trans>
								The one-time invite link is only kept in the browser tab that created it. Reissue a new link to
								invalidate the previous one.
							</Trans>
						</p>
					)}
					<div className="flex flex-wrap items-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={reissue.isPending}
							data-testid="guest-reissue-invite"
							onClick={() => {
								reissue.mutate(terminal.id, {
									onSuccess: (res) => {
										saveGuestInviteUrl(terminal.id, res.inviteUrl);
										setInviteUrl(res.inviteUrl);
										onChanged?.();
									},
								});
							}}
						>
							<Trans>Reissue invite</Trans>
						</Button>
						<ErrorText error={reissue.error} />
					</div>
				</>
			) : (
				<>
					<SectionHeader title={<Trans>Waiting for local confirmation</Trans>} />
					<p className="min-w-0 break-words text-sm text-muted-foreground">
						<Trans>
							Claimed by {terminal.host.hostname ?? "unknown"} (untrusted). Waiting for the user to confirm in crhu.
						</Trans>
					</p>
					{terminal.host.claimDeadline && (
						<p className="text-xs text-muted-foreground">
							<Trans>
								Confirmation deadline: <DateTime value={terminal.host.claimDeadline} />.
							</Trans>
						</p>
					)}
				</>
			)}
		</Panel>
	);
}
