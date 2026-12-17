import { createContext, type Dispatch, type ReactNode, useContext, useEffect, useMemo, useReducer } from "react";
import {
	dockMetrics,
	initialSessionTools,
	type SessionToolsAction,
	type SessionToolsState,
	type SessionToolTab,
	sessionDockOf,
	sessionToolsReducer,
} from "./state";

/**
 * The dock's per-session state for the browser tab (doc/design/webui.md "Session tools"). The shell owns
 * the bounded LRU store above the routed pages, so switching sessions or visiting another page and returning
 * keeps each session's open tabs and collapsed state; it lives only in browser tab memory — no storage, no
 * URL, no server state — so a reload starts over. Outside a concrete session page (including the new-session
 * draft and standalone tests without the provider) `useSessionTools()` returns `undefined`.
 */
export interface SessionToolsValue {
	/** The concrete session this dock instance belongs to. */
	readonly sessionId: string;
	readonly open: boolean;
	readonly everOpened: boolean;
	readonly tabs: readonly SessionToolTab[];
	readonly activeId: string | undefined;
	/** The dock's width, already clamped to the room the row has. */
	readonly width: number;
	readonly maxWidth: number;
	/** Whether the session list column still fits beside the dock. */
	readonly showList: boolean;
	toggle(): void;
	showLauncher(): void;
	openTab(tab: SessionToolTab): void;
	activate(id: string): void;
	relabel(id: string, label: string): void;
	closeTab(id: string): void;
	resize(width: number): void;
	resetWidth(): void;
}

/** The room the sessions layout lends the dock: the row's measured width and the session on screen. */
interface SessionToolsRoomValue {
	readonly areaWidth: number;
	readonly sessionId: string | undefined;
}

const SessionToolsStateContext = createContext<SessionToolsState | undefined>(undefined);
const SessionToolsDispatchContext = createContext<Dispatch<SessionToolsAction> | undefined>(undefined);
const SessionToolsRoomContext = createContext<SessionToolsRoomValue | undefined>(undefined);

/** The dock's per-session state store and shared width, owned by the shell so they outlive page switches. */
export function SessionToolsProvider({ children }: { children: ReactNode }) {
	const [state, dispatch] = useReducer(sessionToolsReducer, initialSessionTools);
	return (
		<SessionToolsDispatchContext.Provider value={dispatch}>
			<SessionToolsStateContext.Provider value={state}>{children}</SessionToolsStateContext.Provider>
		</SessionToolsDispatchContext.Provider>
	);
}

/** Publishes the room the dock sits in; `SessionsLayout` wraps its row with it. */
export function SessionToolsRoom({
	areaWidth,
	sessionId,
	children,
}: {
	areaWidth: number;
	sessionId?: string;
	children: ReactNode;
}) {
	const dispatch = useContext(SessionToolsDispatchContext);
	// Refresh LRU recency when revisiting a session that already has a dock instance.
	useEffect(() => {
		if (dispatch !== undefined && sessionId !== undefined && sessionId !== "") {
			dispatch({ type: "touch", sessionId });
		}
	}, [dispatch, sessionId]);
	const room = useMemo(() => ({ areaWidth, sessionId }), [areaWidth, sessionId]);
	return <SessionToolsRoomContext.Provider value={room}>{children}</SessionToolsRoomContext.Provider>;
}

/** The active session's dock state, or undefined outside a concrete session page / provider. */
export function useSessionTools(): SessionToolsValue | undefined {
	const state = useContext(SessionToolsStateContext);
	const dispatch = useContext(SessionToolsDispatchContext);
	const room = useContext(SessionToolsRoomContext);
	return useMemo(() => {
		const sessionId = room?.sessionId;
		if (state === undefined || dispatch === undefined || sessionId === undefined || sessionId === "") {
			return undefined;
		}
		const dock = sessionDockOf(state, sessionId);
		const metrics = dockMetrics(room?.areaWidth ?? 0, state.preferredWidth, dock.open);
		return {
			sessionId,
			open: dock.open,
			everOpened: dock.everOpened,
			tabs: dock.tabs,
			activeId: dock.activeId,
			width: metrics.width,
			maxWidth: metrics.maxWidth,
			showList: metrics.showList,
			toggle: () => dispatch({ type: "toggle", sessionId }),
			showLauncher: () => dispatch({ type: "launcher", sessionId }),
			openTab: (tab) => dispatch({ type: "addTab", sessionId, tab }),
			activate: (id) => dispatch({ type: "activate", sessionId, id }),
			relabel: (id, label) => dispatch({ type: "relabel", sessionId, id, label }),
			closeTab: (id) => dispatch({ type: "closeTab", sessionId, id }),
			resize: (width) => dispatch({ type: "resize", width }),
			resetWidth: () => dispatch({ type: "resetWidth" }),
		};
	}, [state, dispatch, room]);
}

/** The dock's own components: they only exist inside the provider and a concrete session page. */
export function useSessionToolsRequired(): SessionToolsValue {
	const value = useSessionTools();
	if (value === undefined) throw new Error("the session tools dock rendered outside a session page");
	return value;
}
