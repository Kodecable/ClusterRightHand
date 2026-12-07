import type { User, WebSessionLifetime } from "@crh/api";
import { useEffect, useSyncExternalStore } from "react";
import { ApiError, http, setUnauthorizedHandler } from "@/lib/api/client";

export type AuthStatus = "unknown" | "authenticated" | "anonymous";

/** The proof of work a login may carry; the captcha feature solves it. */
export interface LoginCaptcha {
	token: string;
	solutions: number[];
}

export interface AuthState {
	status: AuthStatus;
	user: User | null;
	session?: WebSessionLifetime;
}

const ANONYMOUS: AuthState = { status: "anonymous", user: null };

/**
 * The signed-in user, outside React: the router guard runs in `beforeLoad`,
 * where hooks are not available, and the API client's 401 handler needs a way
 * to clear the session. Components subscribe with `useAuth()`.
 */
export class AuthStore {
	private current: AuthState = { status: "unknown", user: null };
	private readonly listeners = new Set<() => void>();

	get state(): AuthState {
		return this.current;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};

	getSnapshot = (): AuthState => this.current;

	private set(next: AuthState): void {
		this.current = next;
		for (const listener of this.listeners) listener();
	}

	/** Restore the session at boot; a missing/expired session is not an error. */
	async load(): Promise<AuthState> {
		try {
			const { user, session } = await http.get<{ user: User; session?: WebSessionLifetime }>("/me");
			this.set({ status: "authenticated", user, session });
		} catch {
			this.set(ANONYMOUS);
		}
		return this.current;
	}

	async login(username: string, password: string, cap?: LoginCaptcha): Promise<User> {
		const body = cap === undefined ? { username, password } : { username, password, cap };
		const { user, session } = await http.post<{ user: User; session: WebSessionLifetime }>("/auth/login", body, {
			skipUnauthorized: true,
		});
		this.set({ status: "authenticated", user, session });
		return user;
	}

	/**
	 * The server's copy of the signed-in user after a profile change. The store
	 * is loaded once at boot, so the user menu and the self-change guards read
	 * this updated copy instead of the row from that first load.
	 */
	updateUser(user: User): void {
		if (this.current.user?.id !== user.id) return;
		this.set({ ...this.current, user });
	}

	async renew(session: WebSessionLifetime, signal: AbortSignal): Promise<void> {
		if (signal.aborted || this.current.session !== session) return;
		try {
			const renewed = await http.post<WebSessionLifetime>("/auth/renew", undefined, { signal, skipUnauthorized: true });
			if (!signal.aborted && this.current.session === session && renewed.expiresAt !== session.expiresAt) {
				this.set({ ...this.current, session: renewed });
			}
		} catch (error) {
			if (!signal.aborted && this.current.session === session && error instanceof ApiError && error.status === 401) {
				this.clear();
			}
		}
	}

	async logout(): Promise<void> {
		try {
			await http.post<{ ok: true }>("/auth/logout");
		} finally {
			this.set(ANONYMOUS);
		}
	}

	/** Called by the API client on a 401: the session is gone. */
	clear = (): void => {
		this.set(ANONYMOUS);
	};
}

export const authStore = new AuthStore();

setUnauthorizedHandler(authStore.clear);

export function useAuth(): AuthState {
	return useSyncExternalStore(authStore.subscribe, authStore.getSnapshot, authStore.getSnapshot);
}

/** Keep the session current while the WebUI is visible, including after a tab wakes up. */
export function useSessionRenewal(): void {
	const { session } = useAuth();
	useEffect(() => {
		if (!session) return;
		const renewAfter = Date.parse(session.renewAfter);
		const controller = new AbortController();
		let timer: number | undefined;
		let retryAfter = 0;
		let renewing = false;

		function schedule(): void {
			window.clearTimeout(timer);
			if (controller.signal.aborted || document.hidden || renewing) return;
			const delay = Math.max(0, Math.max(renewAfter, retryAfter) - Date.now());
			timer = window.setTimeout(renew, delay);
		}

		function renew(): void {
			if (controller.signal.aborted || document.hidden || renewing || !session) return;
			renewing = true;
			void authStore.renew(session, controller.signal).finally(() => {
				renewing = false;
				retryAfter = Date.now() + 60_000;
				schedule();
			});
		}

		schedule();
		document.addEventListener("visibilitychange", schedule);
		window.addEventListener("focus", schedule);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", schedule);
			window.removeEventListener("focus", schedule);
		};
	}, [session]);
}
