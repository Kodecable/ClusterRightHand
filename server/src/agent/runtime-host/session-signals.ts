import type { SessionEvent } from "../runtime-core.ts";

/**
 * Events the runtime puts on a session's stream that a durable commit cannot carry, because the run is being
 * stopped rather than advanced. Today there is one: the `task_failed` a parked task's stop reports, so the
 * WebUI's banner tells the owner why the run ended (doc/design/agent-runtime.md "Session state").
 *
 * The most recent signals are kept in memory so a client whose durable watch closed can receive the
 * reason after reconnecting. New input clears the previous run's signal.
 */
export class SessionSignals {
	readonly #recent = new Map<string, SessionEvent>();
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

	latest(sessionId: string): SessionEvent | undefined {
		return this.#recent.get(sessionId);
	}

	clear(sessionId: string): void {
		this.#recent.delete(sessionId);
	}

	/** Delivers a state change whose reconnect snapshot comes from persistent storage. */
	broadcast(sessionId: string, event: SessionEvent): void {
		for (const listener of this.#listeners.get(sessionId) ?? []) listener(event);
	}

	/** Sends the event to live streams and keeps a bounded history for reconnects. */
	publish(sessionId: string, event: SessionEvent): void {
		this.#recent.delete(sessionId);
		this.#recent.set(sessionId, event);
		if (this.#recent.size > 128) {
			const oldest = this.#recent.keys().next().value;
			if (oldest !== undefined) this.#recent.delete(oldest);
		}
		this.broadcast(sessionId, event);
	}
}
