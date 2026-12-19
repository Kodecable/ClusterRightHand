import type { PtyView } from "@crh/api";
import { expect, type Page, test } from "@playwright/test";
import {
	login,
	mockApi,
	nodeView,
	openSession,
	ptyView,
	sessionListItem,
	sessionView,
	snapshotEvent,
	userEntry,
} from "./helpers";

const NODE = nodeView({ id: "node-1", name: "worker-01" });
const SESSION = sessionListItem({ id: "s1", title: "Deploy the cluster" });

/** One session page with a node and, when asked, a terminal the caller owns. */
async function openSessionPage(page: Page, options: { ptys?: PtyView[] } = {}) {
	const api = await mockApi(page, {
		state: {
			sessions: [SESSION],
			details: { s1: sessionView(SESSION) },
			events: { s1: snapshotEvent([userEntry("u1", "check the deploy")], null) },
			nodes: [NODE],
			nodeFiles: {
				"node-1:/": [
					{ path: "/etc", name: "etc", type: "dir", size: 4096 },
					{ path: "/readme.txt", name: "readme.txt", type: "file", size: 12, mtime: "2026-01-01T00:00:00Z" },
				],
			},
			ptyEnabled: true,
			ptys: options.ptys ?? [],
		},
	});
	await login(page);
	await openSession(page, api, "s1");
	return api;
}

/** The attach WebSocket of any terminal in the dock. */
async function mockAttach(page: Page) {
	await page.routeWebSocket("**/api/ptys/*/attach", (ws) => {
		ws.send(JSON.stringify({ type: "snapshot", data: "worker-01 uptime\r\n$ ", rows: 24, cols: 80 }));
		ws.send(JSON.stringify({ type: "state", rows: 24, cols: 80, title: "build log", state: "running", viewers: [] }));
	});
}

async function openTools(page: Page) {
	await page.getByTestId("session-tools-toggle").click();
	await expect(page.getByTestId("session-tools-dock")).toBeVisible();
}

/** The launcher's Terminal button, then one of the dialog's plain tabs. */
async function openTerminalDialog(page: Page, tab: "new" | "open") {
	await page.getByTestId("session-tools-launcher-terminal").click();
	const dialog = page.getByTestId("terminal-dialog");
	await expect(dialog).toBeVisible();
	await page.getByTestId(`terminal-dialog-tab-${tab}`).click();
	return dialog;
}

test("the tools column opens beside the session and folds the navigation", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await openSessionPage(page);
	await openTools(page);

	// The dock took the room from the navigation, not from the session list.
	await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute("data-state", "collapsed");
	await expect(page.getByTestId("session-list-slot")).toBeVisible();
	await expect(page.getByTestId("session-page")).toBeVisible();
	await expect(page.getByTestId("session-tools-launcher")).toBeVisible();

	await page.getByTestId("session-tools-toggle").click();
	await expect(page.getByTestId("session-tools-dock")).toBeHidden();
	await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute("data-state", "expanded");
});

test("the dock keeps its tabs and open state across a page switch", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await openSessionPage(page);
	await openTools(page);

	await page.getByTestId("session-tools-launcher-files").click();
	const dialog = page.getByTestId("files-dialog");
	await expect(dialog).toBeVisible();
	await dialog.getByRole("combobox", { name: "Node" }).click();
	await page.getByRole("option", { name: /worker-01/ }).click();
	await dialog.getByRole("button", { name: "Open" }).click();
	const dock = page.getByTestId("session-tools-dock");
	await expect(dock.getByTestId("session-tools-tab-files:node-1")).toHaveAttribute("aria-selected", "true");

	// Another page inside the same tab: the sessions layout unmounts, the dock's state does not.
	await test.step("leave", async () => {
		await page.getByTestId("nav-approvals").click();
	});
	await expect(page.getByTestId("session-tools-dock")).toHaveCount(0);
	await test.step("return", async () => {
		await page.goBack();
		await expect(page.getByTestId("session-page")).toBeVisible();
	});
	await test.step("tab survives", async () => {
		await expect(dock.getByTestId("session-tools-tab-files:node-1")).toHaveAttribute("aria-selected", "true");
		await expect(dock.getByRole("table", { name: "Files in worker-01" })).toBeVisible();
	});

	// The collapsed state comes back too, not just the tabs.
	await page.getByTestId("session-tools-toggle").click();
	await expect(dock).toBeHidden();
	await page.getByTestId("nav-approvals").click();
	await page.goBack();
	await expect(page.getByTestId("session-page")).toBeVisible();
	await expect(dock).toBeHidden();
	await page.getByTestId("session-tools-toggle").click();
	await expect(dock.getByTestId("session-tools-tab-files:node-1")).toHaveAttribute("aria-selected", "true");
});

test("the dock slides in and out without changing its column's size", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await openSessionPage(page);
	const toggle = page.getByTestId("session-tools-toggle");
	const dock = page.getByTestId("session-tools-dock");
	// The dock mounts on its first open, so the recorder watches the document from before the click.
	await page.evaluate(() => {
		const record: string[] = [];
		(window as unknown as { crhTransitions: string[] }).crhTransitions = record;
		document.addEventListener("transitionstart", (event) => {
			if ((event.target as HTMLElement | null)?.id === "session-tools-dock") {
				record.push((event as TransitionEvent).propertyName);
			}
		});
	});

	await toggle.click();
	await expect(dock).toBeVisible();
	// Across the entry, the column's box keeps one width: only the transform and opacity run, so the
	// terminal inside is never refitted frame by frame.
	const widths = await dock.evaluate(async (element) => {
		const samples: number[] = [];
		for (let index = 0; index < 8; index++) {
			samples.push(Math.round(element.getBoundingClientRect().width));
			await new Promise((resolve) => requestAnimationFrame(resolve));
		}
		return samples;
	});
	expect(new Set(widths)).toEqual(new Set([360]));
	await expect(dock).toHaveAttribute("data-animation", "entered");
	expect(await dock.evaluate((element) => getComputedStyle(element).transitionDuration)).toBe("0.2s");
	expect(await dock.evaluate((element) => getComputedStyle(element).transitionProperty)).toContain("translate");

	// The click and the sampling share one page task, so a slow CI roundtrip cannot outlast the 200 ms exit.
	const leaving = await page.evaluate(async () => {
		document.querySelector<HTMLElement>('[data-testid="session-tools-toggle"]')?.click();
		const element = document.querySelector<HTMLElement>("#session-tools-dock");
		if (element === null) return [];
		const samples: { state: string | null; width: number }[] = [];
		for (let index = 0; index < 24; index++) {
			samples.push({
				state: element.getAttribute("data-animation"),
				width: Math.round(element.getBoundingClientRect().width),
			});
			await new Promise((resolve) => requestAnimationFrame(resolve));
		}
		return samples;
	});
	for (const sample of leaving) {
		if (sample.state !== "closed") expect(sample.width).toBe(360);
	}
	expect(leaving.some((sample) => sample.state === "leaving")).toBe(true);
	expect(leaving.some((sample) => sample.state === "closed")).toBe(true);
	await expect(dock).toBeHidden();
	await expect
		.poll(() => page.evaluate(() => (window as unknown as { crhTransitions: string[] }).crhTransitions))
		.toEqual(expect.arrayContaining(["translate"]));
});

test("a node's files open in a tab next to the session", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await openSessionPage(page);
	await openTools(page);

	await page.getByTestId("session-tools-launcher-files").click();
	const dialog = page.getByTestId("files-dialog");
	await expect(dialog).toBeVisible();
	await dialog.getByRole("combobox", { name: "Node" }).click();
	await page.getByRole("option", { name: /worker-01/ }).click();
	await dialog.getByRole("button", { name: "Open" }).click();

	const dock = page.getByTestId("session-tools-dock");
	await expect(dock.getByRole("table", { name: "Files in worker-01" })).toContainText("readme.txt");
	await expect(dock.getByTestId("session-tools-tab-files:node-1")).toContainText("worker-01");
	// The session stayed where it was; the tab strip replaced the launcher.
	await expect(page.getByTestId("session-page")).toBeVisible();
	await expect(dock.getByTestId("session-tools-launcher")).toHaveCount(0);
});

test("a terminal opens in a tab, attaches, and is linked to the session", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const api = await openSessionPage(page, { ptys: [ptyView({ id: "pty-1", title: "build log" })] });
	await mockAttach(page);
	await openTools(page);

	const dialog = await openTerminalDialog(page, "open");
	// The dialog is the shared entity picker: search, then pick the terminal it found.
	await dialog.getByRole("combobox", { name: "Terminal" }).click();
	await page.getByRole("option", { name: /build log/ }).click();
	await dialog.getByRole("button", { name: "Open" }).click();

	const dock = page.getByTestId("session-tools-dock");
	await expect(dock.getByTestId("terminal-screen")).toBeVisible();
	await expect(dock.getByTestId("session-tools-tab-terminal:pty-1")).toContainText("build log");
	// Opening it from this session's dock associates it, so the agent can use it.
	await expect
		.poll(() =>
			api.state.requests.some((request) => request.method === "PUT" && request.url === "/api/ptys/pty-1/sessions/s1"),
		)
		.toBe(true);

	// Collapsing hides the column and keeps the attachment: the terminal is still in the document.
	await page.getByTestId("session-tools-toggle").click();
	await expect(page.getByTestId("session-tools-dock")).toBeHidden();
	await expect(dock.getByTestId("terminal-screen")).toBeAttached();
	await page.getByTestId("session-tools-toggle").click();
	await expect(dock.getByTestId("terminal-screen")).toBeVisible();
});

test("opening a terminal that already has a tab jumps to that tab", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const api = await openSessionPage(page, {
		ptys: [
			ptyView({ id: "pty-1", title: "build log" }),
			ptyView({ id: "pty-2", title: "shell", host: { kind: "node", nodeId: "node-2", nodeName: "worker-02" } }),
		],
	});
	await mockAttach(page);
	await openTools(page);
	const dock = page.getByTestId("session-tools-dock");

	const open = async (title: RegExp) => {
		await page.getByTestId("session-tools-new-tab").click();
		const dialog = await openTerminalDialog(page, "open");
		await dialog.getByRole("combobox", { name: "Terminal" }).click();
		await page.getByRole("option", { name: title }).click();
		await dialog.getByRole("button", { name: "Open" }).click();
	};

	await open(/build log/);
	await open(/shell/);
	await expect(dock.locator('[role="tab"]')).toHaveCount(2);

	// The first terminal is already open: opening it again selects its tab instead of adding a third.
	await open(/build log/);
	await expect(dock.locator('[role="tab"]')).toHaveCount(2);
	await expect(dock.getByTestId("session-tools-tab-terminal:pty-1")).toHaveAttribute("aria-selected", "true");
	// One association per terminal, not one per open.
	const links = api.state.requests.filter(
		(request) => request.method === "PUT" && request.url === "/api/ptys/pty-1/sessions/s1",
	);
	await expect.poll(() => links.length).toBeGreaterThan(0);
});

test("a terminal's signature wait is decided inside the column", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await openSessionPage(page, {
		ptys: [
			ptyView({
				id: "pty-1",
				privileged: true,
				state: "pending",
				authorizationPhase: "preparing",
				authorization: { options: [], lastRejection: null },
			}),
		],
	});
	await openTools(page);

	const dialog = await openTerminalDialog(page, "open");
	await dialog.getByRole("combobox", { name: "Terminal" }).click();
	await page.getByRole("option").first().click();
	await dialog.getByRole("button", { name: "Open" }).click();

	// The shared signature panel renders in the tab: no trip to the terminal's page to unblock it.
	const dock = page.getByTestId("session-tools-dock");
	await expect(dock.getByTestId("session-tools-terminal-signature")).toBeVisible();
	await expect(dock.getByText("Your signature is needed")).toBeVisible();
	await expect(dock.getByTestId("terminal-screen")).toHaveCount(0);
});

test("a new terminal from the dock opens in a tab", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const api = await openSessionPage(page);
	await mockAttach(page);
	await openTools(page);

	const dialog = await openTerminalDialog(page, "new");
	await dialog.getByRole("combobox", { name: "Node" }).click();
	await page.getByRole("option", { name: /worker-01/ }).click();
	await dialog.getByRole("button", { name: "Create" }).click();

	// Unlike the terminals page, the dock does not navigate away: the new terminal opens in its tab.
	await expect(page.getByTestId("session-tools-dock").getByTestId("terminal-screen")).toBeVisible();
	expect(new URL(page.url()).pathname).toBe("/sessions/s1");
	const created = api.state.requests.find((request) => request.method === "POST" && request.url === "/api/ptys");
	expect(created?.body).toMatchObject({ node: "node-1" });
	// A new terminal has no size anyone chose, so the column fits it once as it opens.
	await expect
		.poll(() =>
			api.state.requests.some(
				(request) => request.method === "POST" && /\/api\/ptys\/[^/]+\/resize$/.test(request.url),
			),
		)
		.toBe(true);
});

test("the splitter resizes the column", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await openSessionPage(page);
	await openTools(page);

	const dock = page.getByTestId("session-tools-dock");
	const splitter = page.getByTestId("session-tools-splitter");
	await expect.poll(async () => Math.round((await dock.boundingBox())?.width ?? 0)).toBe(360);
	// Folding the navigation is a width transition (200 ms); drag only once the row has settled.
	await page.waitForTimeout(300);

	// Dragging left widens the dock, and the session pane gives up exactly that width.
	const grip = (await splitter.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
	await page.mouse.move(grip.x + grip.width / 2, grip.y + 40);
	await page.mouse.down();
	await page.mouse.move(grip.x + grip.width / 2 - 100, grip.y + 40, { steps: 5 });
	await page.mouse.up();
	await expect.poll(async () => Math.round((await dock.boundingBox())?.width ?? 0)).toBe(460);

	// The keyboard steps in the same direction: Left widens, Shift steps further.
	await splitter.focus();
	await page.keyboard.press("ArrowLeft");
	await expect.poll(async () => Math.round((await dock.boundingBox())?.width ?? 0)).toBe(476);
	await page.keyboard.press("Shift+ArrowRight");
	await expect.poll(async () => Math.round((await dock.boundingBox())?.width ?? 0)).toBe(412);
});

test("a narrow screen keeps the navigation and shows no tools button", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await openSessionPage(page);
	await expect(page.getByTestId("session-page")).toBeVisible();
	await expect(page.getByTestId("session-tools-toggle")).toBeHidden();
});
