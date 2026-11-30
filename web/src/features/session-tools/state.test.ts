import { describe, expect, test } from "vitest";
import {
	DOCK_DEFAULT_WIDTH,
	DOCK_MAX_WIDTH,
	DOCK_MIN_WIDTH,
	dockMetrics,
	filesTab,
	initialSessionTools,
	type SessionToolsState,
	sessionToolsReducer,
	terminalTab,
} from "./state";

const run = (state: SessionToolsState, ...actions: Parameters<typeof sessionToolsReducer>[1][]) =>
	actions.reduce(sessionToolsReducer, state);

/** A state with the dock open and these tabs, as if the user had opened them in order. */
function opened(...actions: Parameters<typeof sessionToolsReducer>[1][]): SessionToolsState {
	return run(initialSessionTools, { type: "toggle" }, ...actions);
}

describe("session tools state", () => {
	test("opening shows the launcher page, which is not a tab", () => {
		const state = run(initialSessionTools, { type: "toggle" });
		expect(state).toMatchObject({ open: true, everOpened: true, activeId: undefined, tabs: [] });
	});

	test("collapsing keeps the tabs and reopening returns to the active one", () => {
		const files = filesTab("node-1", "worker-01");
		const state = run(opened(), { type: "addTab", tab: files }, { type: "toggle" });
		expect(state.open).toBe(false);
		expect(state.tabs).toEqual([files]);
		const reopened = run(state, { type: "toggle" });
		expect(reopened.open).toBe(true);
		expect(reopened.activeId).toBe(files.id);
	});

	test("a view takes the column over from the launcher", () => {
		const state = opened({ type: "addTab", tab: filesTab("node-1", "worker-01") });
		expect(state.tabs.map((tab) => tab.kind)).toEqual(["files"]);
		expect(state.activeId).toBe("files:node-1");
	});

	test("opening the same view again activates the tab already there", () => {
		const first = filesTab("node-1", "worker-01");
		const state = opened(
			{ type: "addTab", tab: first },
			{ type: "addTab", tab: terminalTab("pty-1", "shell") },
			{ type: "addTab", tab: first },
		);
		expect(state.tabs).toHaveLength(2);
		expect(state.activeId).toBe(first.id);
	});

	test("two terminals on one pty are one tab; two ptys are two", () => {
		const state = opened(
			{ type: "addTab", tab: terminalTab("pty-1", "shell") },
			{ type: "addTab", tab: terminalTab("pty-2", "build") },
			{ type: "addTab", tab: terminalTab("pty-1", "shell again") },
		);
		expect(state.tabs.map((tab) => tab.id)).toEqual(["terminal:pty-1", "terminal:pty-2"]);
		// The label of the tab that stayed is the one it opened with.
		expect(state.tabs[0]).toMatchObject({ label: "shell" });
	});

	test("a terminal tab follows its program's title; a files tab never does", () => {
		const files = filesTab("node-1", "worker-01");
		const state = opened(
			{ type: "addTab", tab: files },
			{ type: "addTab", tab: terminalTab("pty-1", "worker-01") },
			{ type: "relabel", id: "terminal:pty-1", label: "crha@worker-01: /tmp" },
			{ type: "relabel", id: files.id, label: "ignored" },
			{ type: "relabel", id: "terminal:pty-1", label: "" },
		);
		expect(state.tabs.find((tab) => tab.id === "terminal:pty-1")).toMatchObject({ label: "crha@worker-01: /tmp" });
		// A files tab carries no label of its own; its node's name is the label.
		expect(state.tabs.find((tab) => tab.id === files.id)).toEqual(files);
	});

	test("closing the active tab takes its left neighbour, else its right", () => {
		const files = filesTab("node-1", "worker-01");
		const shell = terminalTab("pty-1", "shell");
		const build = terminalTab("pty-2", "build");
		const state = opened(
			{ type: "addTab", tab: files },
			{ type: "addTab", tab: shell },
			{ type: "addTab", tab: build },
			{ type: "closeTab", id: build.id },
		);
		expect(state.activeId).toBe(shell.id);
		const next = run(state, { type: "closeTab", id: shell.id });
		expect(next.activeId).toBe(files.id);
		// Closing a tab that is not active leaves the active one alone.
		const background = run(next, { type: "addTab", tab: build }, { type: "closeTab", id: files.id });
		expect(background.activeId).toBe(build.id);
	});

	test("closing the last tab shows the launcher instead of an empty column", () => {
		const state = opened(
			{ type: "addTab", tab: filesTab("node-1", "worker-01") },
			{ type: "closeTab", id: "files:node-1" },
		);
		expect(state.tabs).toEqual([]);
		expect(state.activeId).toBeUndefined();
	});

	test("the new-tab button shows the launcher without adding a tab", () => {
		const state = opened({ type: "addTab", tab: filesTab("node-1", "worker-01") }, { type: "launcher" });
		expect(state.tabs.map((tab) => tab.id)).toEqual(["files:node-1"]);
		expect(state.activeId).toBeUndefined();
	});

	test("a resize remembers the width the user asked for", () => {
		const state = run(initialSessionTools, { type: "resize", width: 500 }, { type: "resetWidth" });
		expect(state.preferredWidth).toBe(DOCK_DEFAULT_WIDTH);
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
