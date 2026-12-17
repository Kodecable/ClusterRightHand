import { describe, expect, test } from "vitest";
import {
	DOCK_DEFAULT_WIDTH,
	DOCK_MAX_WIDTH,
	DOCK_MIN_WIDTH,
	dockMetrics,
	filesTab,
	initialSessionTools,
	MAX_SESSION_TOOLS_INSTANCES,
	type SessionToolsState,
	sessionDockOf,
	sessionToolsReducer,
	terminalTab,
} from "./state";

const S1 = "session-1";
const S2 = "session-2";

const run = (state: SessionToolsState, ...actions: Parameters<typeof sessionToolsReducer>[1][]) =>
	actions.reduce(sessionToolsReducer, state);

/** A state with the dock open on `sessionId` and these actions applied in order. */
function opened(sessionId = S1, ...actions: Parameters<typeof sessionToolsReducer>[1][]): SessionToolsState {
	return run(initialSessionTools, { type: "toggle", sessionId }, ...actions);
}

describe("session tools state", () => {
	test("opening shows the launcher page, which is not a tab", () => {
		const state = run(initialSessionTools, { type: "toggle", sessionId: S1 });
		expect(sessionDockOf(state, S1)).toMatchObject({ open: true, everOpened: true, activeId: undefined, tabs: [] });
	});

	test("collapsing keeps the tabs and reopening returns to the active one", () => {
		const files = filesTab("node-1", "worker-01");
		const state = run(opened(S1), { type: "addTab", sessionId: S1, tab: files }, { type: "toggle", sessionId: S1 });
		expect(sessionDockOf(state, S1).open).toBe(false);
		expect(sessionDockOf(state, S1).tabs).toEqual([files]);
		const reopened = run(state, { type: "toggle", sessionId: S1 });
		expect(sessionDockOf(reopened, S1).open).toBe(true);
		expect(sessionDockOf(reopened, S1).activeId).toBe(files.id);
	});

	test("a view takes the column over from the launcher", () => {
		const state = opened(S1, { type: "addTab", sessionId: S1, tab: filesTab("node-1", "worker-01") });
		expect(sessionDockOf(state, S1).tabs.map((tab) => tab.kind)).toEqual(["files"]);
		expect(sessionDockOf(state, S1).activeId).toBe("files:node-1");
	});

	test("opening the same view again activates the tab already there", () => {
		const first = filesTab("node-1", "worker-01");
		const state = opened(
			S1,
			{ type: "addTab", sessionId: S1, tab: first },
			{ type: "addTab", sessionId: S1, tab: terminalTab("pty-1", "shell") },
			{ type: "addTab", sessionId: S1, tab: first },
		);
		expect(sessionDockOf(state, S1).tabs).toHaveLength(2);
		expect(sessionDockOf(state, S1).activeId).toBe(first.id);
	});

	test("two terminals on one pty are one tab; two ptys are two", () => {
		const state = opened(
			S1,
			{ type: "addTab", sessionId: S1, tab: terminalTab("pty-1", "shell") },
			{ type: "addTab", sessionId: S1, tab: terminalTab("pty-2", "build") },
			{ type: "addTab", sessionId: S1, tab: terminalTab("pty-1", "shell again") },
		);
		expect(sessionDockOf(state, S1).tabs.map((tab) => tab.id)).toEqual(["terminal:pty-1", "terminal:pty-2"]);
		// The label of the tab that stayed is the one it opened with.
		expect(sessionDockOf(state, S1).tabs[0]).toMatchObject({ label: "shell" });
	});

	test("a terminal tab follows its program's title; a files tab never does", () => {
		const files = filesTab("node-1", "worker-01");
		const state = opened(
			S1,
			{ type: "addTab", sessionId: S1, tab: files },
			{ type: "addTab", sessionId: S1, tab: terminalTab("pty-1", "worker-01") },
			{ type: "relabel", sessionId: S1, id: "terminal:pty-1", label: "crha@worker-01: /tmp" },
			{ type: "relabel", sessionId: S1, id: files.id, label: "ignored" },
			{ type: "relabel", sessionId: S1, id: "terminal:pty-1", label: "" },
		);
		const dock = sessionDockOf(state, S1);
		expect(dock.tabs.find((tab) => tab.id === "terminal:pty-1")).toMatchObject({ label: "crha@worker-01: /tmp" });
		// A files tab carries no label of its own; its node's name is the label.
		expect(dock.tabs.find((tab) => tab.id === files.id)).toEqual(files);
	});

	test("closing the active tab takes its left neighbour, else its right", () => {
		const files = filesTab("node-1", "worker-01");
		const shell = terminalTab("pty-1", "shell");
		const build = terminalTab("pty-2", "build");
		const state = opened(
			S1,
			{ type: "addTab", sessionId: S1, tab: files },
			{ type: "addTab", sessionId: S1, tab: shell },
			{ type: "addTab", sessionId: S1, tab: build },
			{ type: "closeTab", sessionId: S1, id: build.id },
		);
		expect(sessionDockOf(state, S1).activeId).toBe(shell.id);
		const next = run(state, { type: "closeTab", sessionId: S1, id: shell.id });
		expect(sessionDockOf(next, S1).activeId).toBe(files.id);
		// Closing a tab that is not active leaves the active one alone.
		const background = run(
			next,
			{ type: "addTab", sessionId: S1, tab: build },
			{ type: "closeTab", sessionId: S1, id: files.id },
		);
		expect(sessionDockOf(background, S1).activeId).toBe(build.id);
	});

	test("closing the last tab shows the launcher instead of an empty column", () => {
		const state = opened(
			S1,
			{ type: "addTab", sessionId: S1, tab: filesTab("node-1", "worker-01") },
			{ type: "closeTab", sessionId: S1, id: "files:node-1" },
		);
		expect(sessionDockOf(state, S1).tabs).toEqual([]);
		expect(sessionDockOf(state, S1).activeId).toBeUndefined();
	});

	test("the new-tab button shows the launcher without adding a tab", () => {
		const state = opened(
			S1,
			{ type: "addTab", sessionId: S1, tab: filesTab("node-1", "worker-01") },
			{ type: "launcher", sessionId: S1 },
		);
		expect(sessionDockOf(state, S1).tabs.map((tab) => tab.id)).toEqual(["files:node-1"]);
		expect(sessionDockOf(state, S1).activeId).toBeUndefined();
	});

	test("each session keeps its own dock state while sharing preferredWidth", () => {
		const state = run(
			initialSessionTools,
			{ type: "addTab", sessionId: S1, tab: filesTab("node-1", "worker-01") },
			{ type: "resize", width: 500 },
			{ type: "addTab", sessionId: S2, tab: terminalTab("pty-2", "shell") },
		);
		expect(sessionDockOf(state, S1).tabs.map((t) => t.id)).toEqual(["files:node-1"]);
		expect(sessionDockOf(state, S2).tabs.map((t) => t.id)).toEqual(["terminal:pty-2"]);
		expect(state.preferredWidth).toBe(500);
		const reset = run(state, { type: "resetWidth" });
		expect(reset.preferredWidth).toBe(DOCK_DEFAULT_WIDTH);
	});

	test("keeps at most 16 session instances and evicts the least recently used", () => {
		let state = initialSessionTools;
		for (let i = 1; i <= MAX_SESSION_TOOLS_INSTANCES; i++) {
			state = run(state, { type: "addTab", sessionId: `s-${i}`, tab: filesTab(`node-${i}`, `n-${i}`) });
		}
		expect(state.order).toHaveLength(MAX_SESSION_TOOLS_INSTANCES);

		// Touching s-1 moves it to most-recently-used; touching an unknown session does not allocate a slot.
		state = run(state, { type: "touch", sessionId: "s-1" }, { type: "touch", sessionId: "never-opened" });
		expect(state.order).toHaveLength(MAX_SESSION_TOOLS_INSTANCES);
		expect(state.order[state.order.length - 1]).toBe("s-1");
		expect(state.sessions["never-opened"]).toBeUndefined();

		// Adding a 17th session evicts s-2 (the oldest untouched instance), while s-1 survives.
		state = run(state, { type: "toggle", sessionId: "s-17" });
		expect(state.order).toHaveLength(MAX_SESSION_TOOLS_INSTANCES);
		expect(state.sessions["s-2"]).toBeUndefined();
		expect(state.sessions["s-1"]?.tabs).toHaveLength(1);
		expect(state.sessions["s-17"]?.open).toBe(true);
	});

	test("treats Object.prototype property names safely as session ids", () => {
		expect(sessionDockOf(initialSessionTools, "toString")).toEqual({
			open: false,
			everOpened: false,
			tabs: [],
			activeId: undefined,
		});
		const touched = run(initialSessionTools, { type: "touch", sessionId: "constructor" });
		expect(touched).toBe(initialSessionTools);
		const toggled = run(initialSessionTools, { type: "toggle", sessionId: "toString" });
		expect(sessionDockOf(toggled, "toString").open).toBe(true);
	});
});

describe("dock metrics", () => {
	test("lets both side columns stand while the row has room", () => {
		// 1392 px of row: list 288 + dock 360 + session 744.
		expect(dockMetrics(1392, DOCK_DEFAULT_WIDTH, true)).toEqual({
			showList: true,
			width: DOCK_DEFAULT_WIDTH,
			maxWidth: 684,
		});
	});

	test("folds the session list away when the three columns no longer fit", () => {
		// 1024 px: 288 + 320 leaves the session less than its minimum.
		const metrics = dockMetrics(1024, DOCK_DEFAULT_WIDTH, true);
		expect(metrics.showList).toBe(false);
		expect(metrics.width).toBe(DOCK_DEFAULT_WIDTH);
		expect(metrics.maxWidth).toBe(1024 - 420);
	});

	test("keeps the session's minimum and clamps the dock to the room", () => {
		const metrics = dockMetrics(1000, 720, true);
		expect(metrics.width).toBe(1000 - 420);
	});

	test("clamps the preferred width to the dock's own bounds", () => {
		expect(dockMetrics(1920, 100, true).width).toBe(DOCK_MIN_WIDTH);
		expect(dockMetrics(1920, 5000, true).width).toBe(DOCK_MAX_WIDTH);
	});

	test("an unmeasured row leaves the widths alone", () => {
		expect(dockMetrics(0, DOCK_DEFAULT_WIDTH, true)).toEqual({
			showList: true,
			width: DOCK_DEFAULT_WIDTH,
			maxWidth: DOCK_MAX_WIDTH,
		});
	});

	test("the list only folds while the dock is open", () => {
		expect(dockMetrics(1024, DOCK_DEFAULT_WIDTH, false).showList).toBe(true);
	});
});
