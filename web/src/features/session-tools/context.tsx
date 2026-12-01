import { createContext, type Dispatch, type ReactNode, useContext, useMemo, useReducer } from "react";
import {
	dockMetrics,
	initialSessionTools,
	type SessionToolsAction,
	type SessionToolsState,
	type SessionToolTab,
	sessionToolsReducer,
} from "./state";

/**
 * The dock's state for the browser tab (doc/design/webui.md "Session tools"). The shell owns it, above the
 * routed pages, so a switch to another page and back keeps the open tabs and whether the column is open; it
 * lives exactly as long as the tab's memory does — no storage, no URL, no server state — so a reload starts
 * over. A component rendered without it (a page test, a story) gets `undefined` and stays inert.
 */
export interface SessionToolsValue {
	/** The session on screen, or undefined outside a session page (and on the draft). */
	readonly sessionId: string | undefined;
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

interface SessionToolsStore {
	readonly state: SessionToolsState;
	readonly dispatch: Dispatch<SessionToolsAction>;
}

/** The room the sessions layout lends the dock: the row's measured width and the session on screen. */
interface SessionToolsRoomValue {
	readonly areaWidth: number;
	readonly sessionId: string | undefined;
}

const SessionToolsContext = createContext<SessionToolsStore | undefined>(undefined);
const SessionToolsRoomContext = createContext<SessionToolsRoomValue | undefined>(undefined);

/** The dock's open state, tabs and width, owned by the shell so they outlive a page switch. */
export function SessionToolsProvider({ children }: { children: ReactNode }) {
	const [state, dispatch] = useReducer(sessionToolsReducer, initialSessionTools);
	const store = useMemo(() => ({ state, dispatch }), [state]);
	return <SessionToolsContext.Provider value={store}>{children}</SessionToolsContext.Provider>;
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
	const room = useMemo(() => ({ areaWidth, sessionId }), [areaWidth, sessionId]);
	return <SessionToolsRoomContext.Provider value={room}>{children}</SessionToolsRoomContext.Provider>;
}

/** The dock's state, or undefined where the shell does not provide it. */
export function useSessionTools(): SessionToolsValue | undefined {
	const store = useContext(SessionToolsContext);
	const room = useContext(SessionToolsRoomContext);
	return useMemo(() => {
		if (store === undefined) return undefined;
		const { state, dispatch } = store;
		// Outside the sessions layout there is no row to measure: the preferred width is the answer, and the
		// session list fits (nothing renders the dock there anyway).
		const metrics = dockMetrics(room?.areaWidth ?? 0, state.preferredWidth, state.open);
		return {
			sessionId: room?.sessionId,
			open: state.open,
			everOpened: state.everOpened,
			tabs: state.tabs,
			activeId: state.activeId,
			width: metrics.width,
			maxWidth: metrics.maxWidth,
			showList: metrics.showList,
			toggle: () => dispatch({ type: "toggle" }),
			showLauncher: () => dispatch({ type: "launcher" }),
			openTab: (tab) => dispatch({ type: "addTab", tab }),
			activate: (id) => dispatch({ type: "activate", id }),
			relabel: (id, label) => dispatch({ type: "relabel", id, label }),
			closeTab: (id) => dispatch({ type: "closeTab", id }),
			resize: (width) => dispatch({ type: "resize", width }),
			resetWidth: () => dispatch({ type: "resetWidth" }),
		};
	}, [store, room]);
}

/** The dock's own components: they only exist inside the provider and the sessions layout. */
export function useSessionToolsRequired(): SessionToolsValue {
	const value = useSessionTools();
	if (value === undefined) throw new Error("the session tools dock rendered outside the sessions layout");
	return value;
}
