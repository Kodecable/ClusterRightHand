/** Ephemeral browser-tab storage for a newly created/reissued guest invite URL (never persisted to server). */

const PREFIX = "crh:guest-invite:";

export function saveGuestInviteUrl(terminalId: string, inviteUrl: string): void {
	try {
		sessionStorage.setItem(PREFIX + terminalId, inviteUrl);
	} catch {}
}

export function loadGuestInviteUrl(terminalId: string): string | null {
	try {
		return sessionStorage.getItem(PREFIX + terminalId);
	} catch {
		return null;
	}
}

export function clearGuestInviteUrl(terminalId: string): void {
	try {
		sessionStorage.removeItem(PREFIX + terminalId);
	} catch {}
}
