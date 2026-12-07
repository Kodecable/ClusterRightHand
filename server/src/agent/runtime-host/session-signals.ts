import type { SessionEvent } from "../runtime-core.ts";

/** Session changes backed by CRH's database, outside the Durable conversation view. */
export class SessionSignals {
	readonly #listeners = new Map<string, Set<(event: SessionEvent) => void>>();

	/** Adds a listener for the session's stream; the returned function removes it. */
	subscribe(sessionId: string, listener: (event: SessionEvent) => void): () => void {
		const listeners = this.#listeners.get(sessionId) ?? new Set<(event: SessionEvent) => void>();
		this.#listeners.set(sessionId, listeners);
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0 && this.#listeners.get(sessionId) === listeners) this.#listeners.delete(sessionId);
		};
	}

	/** Delivers a state change whose reconnect snapshot comes from persistent storage. */
	broadcast(sessionId: string, event: SessionEvent): void {
		for (const listener of this.#listeners.get(sessionId) ?? []) listener(event);
	}
}
