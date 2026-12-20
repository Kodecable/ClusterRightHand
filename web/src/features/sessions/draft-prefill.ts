/**
 * One-shot draft text handed to `NewSessionPage` when another surface (such as the crhs upgrade
 * popover without a configured default model) opens a prefilled draft session.
 *
 * When a `NewSessionPage` is already mounted (e.g. the user is already on `/sessions/new` or
 * `/sessions`), `setPendingSessionDraft` delivers directly to the active listener without leaving
 * stale text behind in module state.
 */
type DraftListener = (text: string) => void;

let pendingDraft: string | undefined;
const listeners = new Set<DraftListener>();

export function setPendingSessionDraft(text: string): void {
	if (listeners.size > 0) {
		pendingDraft = undefined;
		for (const listener of listeners) {
			listener(text);
		}
		return;
	}
	pendingDraft = text;
}

export function consumePendingSessionDraft(): string | undefined {
	const next = pendingDraft;
	pendingDraft = undefined;
	return next;
}

export function subscribePendingSessionDraft(listener: DraftListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
