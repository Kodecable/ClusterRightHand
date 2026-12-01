/**
 * The session tools dock (doc/design/webui.md "Session tools"): a column beside the session that holds tabs,
 * each one a terminal or a node's files. The model is plain data so the layout math and the tab rules can be
 * tested without a browser.
 *
 * Nothing here is persisted. The dock is one instance for the whole browser tab — its tabs and open state
 * survive a switch to another session and a visit to another page — and it dies with the tab: no storage, no
 * URL, no server state, so a reload starts over.
 */

/**
 * How long the dock's enter and leave take: the navigation sidebar folds over the same time
 * (`components/ui/sidebar.tsx`, `duration-200 ease-linear`), so the two move together.
 */
export const DOCK_ANIMATION_MS = 200;
/** The narrowest the dock may get; narrower tabs cannot show a shell or a file name. */
export const DOCK_MIN_WIDTH = 320;
/** The widest it may get on a huge screen. */
export const DOCK_MAX_WIDTH = 720;
/** What a new browser tab starts at. */
export const DOCK_DEFAULT_WIDTH = 360;
/** The session keeps at least this much room; below it the session list gives way instead. */
export const SESSION_MIN_WIDTH = 420;
/** `w-72`: the width of the session list column beside the dock. */
export const SESSION_LIST_WIDTH = 288;

/**
 * One tab of the dock: a node's files or one terminal. The launcher is not a tab — it is what the column
 * shows when nothing is selected, so the strip never carries a tab that is not a view.
 */
export type SessionToolTab =
	| { readonly id: string; readonly kind: "files"; readonly nodeId: string; readonly nodeName: string }
	| {
			readonly id: string;
			readonly kind: "terminal";
			readonly ptyId: string;
			readonly label: string;
			/** Fit the terminal to the column once, as a new one opens: nobody else has chosen its size yet. */
			readonly fit?: true;
	  };

export interface SessionToolsState {
	readonly open: boolean;
	/** Once open, the dock stays mounted while collapsed so its terminals keep running. */
	readonly everOpened: boolean;
	/** The width the user chose; `dockMetrics` clamps it to the room the row has. */
	readonly preferredWidth: number;
	readonly tabs: readonly SessionToolTab[];
	/** The tab on screen; undefined shows the launcher page (the dock's new-tab view). */
	readonly activeId: string | undefined;
}

export const initialSessionTools: SessionToolsState = {
	open: false,
	everOpened: false,
	preferredWidth: DOCK_DEFAULT_WIDTH,
	tabs: [],
	activeId: undefined,
};

export type SessionToolsAction =
	| { type: "toggle" }
	/** Shows the launcher page without adding a tab for it. */
	| { type: "launcher" }
	/** Adds a files or terminal tab and activates it. */
	| { type: "addTab"; tab: SessionToolTab }
	| { type: "activate"; id: string }
	/** The terminal's program changed its title: the tab follows it, as the terminals list's title column does. */
	| { type: "relabel"; id: string; label: string }
	| { type: "closeTab"; id: string }
	| { type: "resize"; width: number }
	| { type: "resetWidth" };

/** A tab for one node's files; the tab's id is the view it stands for. */
export function filesTab(nodeId: string, nodeName: string): SessionToolTab {
	return { id: `files:${nodeId}`, kind: "files", nodeId, nodeName };
}

/**
 * A tab for one terminal; `label` is what the strip shows, taken when the tab opens. `fit` marks a terminal
 * this dock has just created: it takes the column's grid once on its first attach.
 */
export function terminalTab(ptyId: string, label: string, options: { fit?: boolean } = {}): SessionToolTab {
	return { id: `terminal:${ptyId}`, kind: "terminal", ptyId, label, ...(options.fit === true ? { fit: true } : {}) };
}

/** Two files tabs on one node, or two tabs on one terminal, are the same view. */
function sameView(a: SessionToolTab, b: SessionToolTab): boolean {
	if (a.kind === "files" && b.kind === "files") return a.nodeId === b.nodeId;
	if (a.kind === "terminal" && b.kind === "terminal") return a.ptyId === b.ptyId;
	return false;
}

/** The tab that takes over when the active one closes: its left neighbour, else its right, else nothing. */
function neighbourAfterClose(tabs: readonly SessionToolTab[], id: string): string | undefined {
	const index = tabs.findIndex((tab) => tab.id === id);
	if (index === -1) return tabs[0]?.id;
	return (tabs[index - 1] ?? tabs[index + 1])?.id;
}

function openDock(state: SessionToolsState): SessionToolsState {
	if (state.open) return state;
	return { ...state, open: true, everOpened: true, activeId: state.activeId ?? state.tabs[0]?.id };
}

export function sessionToolsReducer(state: SessionToolsState, action: SessionToolsAction): SessionToolsState {
	switch (action.type) {
		case "toggle":
			return state.open ? { ...state, open: false } : openDock(state);
		case "launcher": {
			const opened = openDock(state);
			return { ...opened, activeId: undefined };
		}
		case "addTab": {
			const opened = openDock(state);
			// The same view twice is one tab: activate the one already open instead of remounting its content.
			const duplicate = opened.tabs.find((candidate) => sameView(candidate, action.tab));
			if (duplicate !== undefined) return { ...opened, activeId: duplicate.id };
			return { ...opened, tabs: [...opened.tabs, action.tab], activeId: action.tab.id };
		}
		case "activate":
			return state.tabs.some((tab) => tab.id === action.id) ? { ...state, activeId: action.id } : state;
		case "relabel": {
			const tab = state.tabs.find((candidate) => candidate.id === action.id);
			if (tab === undefined || tab.kind !== "terminal" || tab.label === action.label || action.label === "")
				return state;
			return {
				...state,
				tabs: state.tabs.map((candidate) => (candidate.id === action.id ? { ...tab, label: action.label } : candidate)),
			};
		}
		case "closeTab": {
			if (!state.tabs.some((tab) => tab.id === action.id)) return state;
			const active = state.activeId === action.id;
			const tabs = state.tabs.filter((tab) => tab.id !== action.id);
			// The last tab closed leaves the launcher page, not a blank column.
			if (tabs.length === 0) return { ...state, tabs, activeId: undefined };
			return { ...state, tabs, activeId: active ? neighbourAfterClose(state.tabs, action.id) : state.activeId };
		}
		case "resize":
			return { ...state, preferredWidth: action.width };
		case "resetWidth":
			return { ...state, preferredWidth: DOCK_DEFAULT_WIDTH };
		default:
			return state;
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

export interface DockMetrics {
	/** Whether the session list column still fits beside the dock. */
	readonly showList: boolean;
	/** The dock's width after clamping to the room the row has. */
	readonly width: number;
	readonly maxWidth: number;
}

/**
 * The width split between the dock and the session. The dock asks for the user's width; the session keeps
 * `SESSION_MIN_WIDTH`; when the three columns no longer fit, the session list steps out for as long as the
 * dock is open instead of squeezing the session to nothing.
 */
export function dockMetrics(areaWidth: number, preferredWidth: number, open: boolean): DockMetrics {
	const preferred = clamp(preferredWidth, DOCK_MIN_WIDTH, DOCK_MAX_WIDTH);
	if (areaWidth <= 0) return { showList: true, width: preferred, maxWidth: DOCK_MAX_WIDTH };
	const withList = areaWidth - SESSION_LIST_WIDTH - DOCK_MIN_WIDTH;
	const showList = !open || withList >= SESSION_MIN_WIDTH;
	const room = areaWidth - (showList ? SESSION_LIST_WIDTH : 0) - SESSION_MIN_WIDTH;
	const maxWidth = Math.max(DOCK_MIN_WIDTH, Math.min(DOCK_MAX_WIDTH, room));
	return { showList, width: Math.min(preferred, maxWidth), maxWidth };
}
