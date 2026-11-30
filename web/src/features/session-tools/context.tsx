import { createContext, type ReactNode, useContext, useMemo, useReducer } from "react";
import { DOCK_MIN_WIDTH, dockMetrics, initialSessionTools, type SessionToolTab, sessionToolsReducer } from "./state";

/**
 * The dock's state for the whole sessions area (doc/design/webui.md "Session tools"). One provider sits in
 * `SessionsLayout`, so switching sessions keeps the open tabs, and leaving the sessions area throws them away.
 * A component rendered outside that layout (a page test, a story) gets `undefined` and stays inert.
 */
export interface SessionToolsValue {
	/** The session on screen, or undefined on the draft: tabs opened here may associate with it. */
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

const SessionToolsContext = createContext<SessionToolsValue | undefined>(undefined);

export function SessionToolsProvider({
	areaWidth,
	sessionId,
	children,
}: {
	areaWidth: number;
	sessionId?: string;
	children: ReactNode;
}) {
	const [state, dispatch] = useReducer(sessionToolsReducer, initialSessionTools);
	const metrics = dockMetrics(areaWidth, state.preferredWidth, state.open);
	const value = useMemo<SessionToolsValue>(
		() => ({
			sessionId,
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
			resize: (width) =>
				dispatch({ type: "resize", width: Math.min(Math.max(width, DOCK_MIN_WIDTH), metrics.maxWidth) }),
			resetWidth: () => dispatch({ type: "resetWidth" }),
		}),
		[state, metrics, sessionId],
	);
	return <SessionToolsContext.Provider value={value}>{children}</SessionToolsContext.Provider>;
}

/** The dock's state, or undefined where the sessions layout is not rendered. */
export function useSessionTools(): SessionToolsValue | undefined {
	return useContext(SessionToolsContext);
}

/** The dock's own components: they only exist inside the provider. */
export function useSessionToolsRequired(): SessionToolsValue {
	const value = useContext(SessionToolsContext);
	if (value === undefined) throw new Error("the session tools dock rendered outside SessionsLayout");
	return value;
}
