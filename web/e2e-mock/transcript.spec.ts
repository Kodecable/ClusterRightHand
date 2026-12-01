import { expect, type Page, test } from "@playwright/test";
import type { EntryRecord } from "../src/features/sessions/session-events";
import {
	type ApiMock,
	assistantEntry,
	login,
	makeTranscript,
	mockApi,
	openSession,
	sessionListItem,
	snapshotEvent,
	toolEntries,
	userEntry,
} from "./helpers";

const SCROLLER = '[data-testid="transcript-scroller"]';

async function distance(page: Page): Promise<number> {
	return page.evaluate((selector) => {
		const element = document.querySelector<HTMLElement>(selector);
		if (!element) return Number.POSITIVE_INFINITY;
		return element.scrollHeight - element.scrollTop - element.clientHeight;
	}, SCROLLER);
}

async function waitForBottom(page: Page): Promise<void> {
	await expect.poll(() => distance(page), { timeout: 20_000, intervals: [50, 100, 200] }).toBeLessThanOrEqual(2);
	await expect.poll(() => page.locator(SCROLLER).getAttribute("data-at-bottom"), { timeout: 5_000 }).toBe("true");
}

interface Anchor {
	id: string;
	top: number;
}

async function firstVisibleAnchor(page: Page): Promise<Anchor | null> {
	return page.evaluate((selector) => {
		const element = document.querySelector<HTMLElement>(selector);
		if (!element) return null;
		const top = element.getBoundingClientRect().top;
		for (const row of element.querySelectorAll<HTMLElement>('[data-testid="message"]')) {
			if (row.getBoundingClientRect().bottom <= top + 1) continue;
			const id = row.getAttribute("data-message-id");
			return id === null ? null : { id, top: row.getBoundingClientRect().top };
		}
		return null;
	}, SCROLLER);
}

async function messageTop(page: Page, id: string): Promise<number | null> {
	return page.evaluate(
		({ selector, messageId }) => {
			const element = document.querySelector<HTMLElement>(selector);
			const row = element?.querySelector<HTMLElement>(
				`[data-testid="message"][data-message-id="${CSS.escape(messageId)}"]`,
			);
			return row ? row.getBoundingClientRect().top : null;
		},
		{ selector: SCROLLER, messageId: id },
	);
}

async function emitDelta(api: ApiMock, sessionId: string, delta: string, index = 0): Promise<void> {
	await api.emit(`/api/sessions/${sessionId}/events`, "events", [
		{ type: "message_update", changes: [{ type: "text_delta", contentIndex: index, delta }] },
	]);
}

function transcriptFixture() {
	const entries = makeTranscript(60);
	// A tool card in the middle, so the resize test can find one on screen.
	entries.splice(30, 0, ...toolEntries("tool-1", "uname -a", '{"state":"exited","exit_code":0}'));
	return entries;
}

async function openChat(page: Page, api: ApiMock, sessionId = "s1"): Promise<void> {
	await openSession(page, api, sessionId);
	await expect(page.locator(SCROLLER)).toBeVisible();
	await waitForBottom(page);
}

function sessionState() {
	const sessions = [
		sessionListItem({ id: "s1", title: "Investigate auth-gateway", updatedAt: "2026-01-02T00:00:00.000Z" }),
		sessionListItem({ id: "s2", title: "Audit ingress-nginx", updatedAt: "2026-01-01T00:00:00.000Z" }),
	];
	const events = { s1: snapshotEvent(transcriptFixture(), "h1"), s2: snapshotEvent(makeTranscript(5, "x"), null) };
	return { sessions, events };
}

test("1. opening a session lands at the bottom with the newest message visible", async ({ page }) => {
	const fixture = sessionState();
	const api = await mockApi(page, { state: fixture });
	await login(page);
	await openChat(page, api);

	expect(await page.locator(SCROLLER).getAttribute("data-at-bottom")).toBe("true");
	expect(await distance(page)).toBeLessThanOrEqual(2);
	const last = await page.evaluate((selector) => {
		const element = document.querySelector<HTMLElement>(selector);
		const rows = element?.querySelectorAll<HTMLElement>('[data-testid="message"]') ?? [];
		const row = rows[rows.length - 1];
		if (!element || !row) return null;
		const container = element.getBoundingClientRect();
		const rect = row.getBoundingClientRect();
		return {
			id: row.getAttribute("data-message-id"),
			visible: rect.top < container.bottom && rect.bottom > container.top,
		};
	}, SCROLLER);
	expect(last).not.toBeNull();
	expect(last?.visible).toBe(true);
	expect(last?.id).toContain("e");
});

test("2. loading older history keeps the reading anchor within 2 px", async ({ page }) => {
	const fixture = sessionState();
	const api = await mockApi(page, {
		state: {
			...fixture,
			olderEntries: { s1: { entries: makeTranscript(20, "o"), historyCursor: null } },
		},
	});
	await login(page);
	await openChat(page, api);
	const before = await page.locator(SCROLLER).getAttribute("data-loaded-count");

	await page.locator(SCROLLER).hover();
	for (let index = 0; index < 30; index++) {
		const top = await page.evaluate(
			(selector) => document.querySelector<HTMLElement>(selector)?.scrollTop ?? 0,
			SCROLLER,
		);
		if (top < 1_200) break;
		await page.mouse.wheel(0, -2_500);
		await page.waitForTimeout(40);
	}
	const requestPromise = page.waitForRequest((request) => request.url().includes("/entries?"));
	await page.evaluate((selector) => {
		const element = document.querySelector<HTMLElement>(selector);
		if (element) element.scrollTop = 0;
	}, SCROLLER);
	await requestPromise;

	await expect
		.poll(() => page.locator(SCROLLER).getAttribute("data-loaded-count"), { timeout: 10_000 })
		.not.toBe(before);
	await page.waitForTimeout(600);

	const recorded = await page.evaluate((selector) => {
		const element = document.querySelector<HTMLElement>(selector);
		return { id: element?.dataset.prependAnchorId, top: Number(element?.dataset.prependAnchorTop) };
	}, SCROLLER);
	expect(recorded.id).toBeTruthy();
	const after = await messageTop(page, recorded.id as string);
	expect(after).not.toBeNull();
	expect(Math.abs((after as number) - recorded.top)).toBeLessThanOrEqual(2);
});

test("3. streaming at the bottom stays pinned", async ({ page }) => {
	const fixture = sessionState();
	const api = await mockApi(page, { state: fixture });
	await login(page);
	await openChat(page, api);

	await api.emit("/api/sessions/s1/events", "events", [
		{ type: "message_start", message: { role: "assistant", content: [] } },
		{ type: "message_update", changes: [{ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }] },
	]);
	for (let index = 0; index < 8; index++) {
		await emitDelta(
			api,
			"s1",
			`Chunk ${index}. ${"The stream keeps growing while the reader is at the bottom. ".repeat(4)}\n\n`,
		);
		await page.waitForTimeout(120);
	}
	const samples: number[] = [];
	for (let index = 0; index < 4; index++) {
		samples.push(await distance(page));
		await page.waitForTimeout(120);
	}
	for (const sample of samples) expect(sample).toBeLessThanOrEqual(2);
	expect(await page.locator(SCROLLER).getAttribute("data-at-bottom")).toBe("true");

	// A committed message after the stream is pinned too.
	await api.emit("/api/sessions/s1/events", "events", [
		{ type: "message_end", entry: assistantEntry("e-new", "A final message after the stream") },
	]);
	await expect.poll(() => page.locator(SCROLLER).getAttribute("data-loaded-count")).toBe("62");
	await page.waitForTimeout(300);
	expect(await distance(page)).toBeLessThanOrEqual(2);
});

test("4. scrolling up freezes the view and jump-to-latest resumes following", async ({ page }) => {
	const fixture = sessionState();
	const api = await mockApi(page, { state: fixture });
	await login(page);
	await openChat(page, api);

	// A wheel gesture is what stops following; keep wheeling until the view is
	// clearly away from the end (a single wheel's distance varies under load).
	await page.locator(SCROLLER).hover();
	for (let attempt = 0; attempt < 20 && (await distance(page)) <= 400; attempt++) {
		await page.mouse.wheel(0, -1_500);
		await page.waitForTimeout(100);
	}
	expect(await distance(page)).toBeGreaterThan(400);
	await expect(page.getByTestId("jump-to-latest")).toBeVisible();

	const anchor = await firstVisibleAnchor(page);
	expect(anchor).not.toBeNull();
	await api.emit("/api/sessions/s1/events", "events", [
		{ type: "message_start", message: { role: "assistant", content: [] } },
		{ type: "message_update", changes: [{ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }] },
	]);
	for (let index = 0; index < 6; index++) {
		await emitDelta(api, "s1", `More streamed text ${index}.\n\n`);
		await page.waitForTimeout(120);
	}
	const after = await messageTop(page, (anchor as Anchor).id);
	expect(after).not.toBeNull();
	expect(Math.abs((after as number) - (anchor as Anchor).top)).toBeLessThanOrEqual(2);

	await page.getByTestId("jump-to-latest").click();
	await waitForBottom(page);
	await expect(page.getByTestId("jump-to-latest")).toBeHidden();

	await emitDelta(api, "s1", "Following again after the jump.\n\n");
	await page.waitForTimeout(400);
	expect(await distance(page)).toBeLessThanOrEqual(2);
});

test.describe("a narrow touch layout", () => {
	test.use({ viewport: { width: 390, height: 700 }, hasTouch: true });

	test("4a. a finger drag stops the follow-to-end while the answer streams", async ({ page }) => {
		const fixture = sessionState();
		const api = await mockApi(page, { state: fixture });
		await login(page);
		await openChat(page, api);

		await api.emit("/api/sessions/s1/events", "events", [
			{ type: "message_start", message: { role: "assistant", content: [] } },
			{
				type: "message_update",
				changes: [{ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }],
			},
		]);
		// A delta right before the gesture keeps our own pin recent: the old time-based guard ignored the
		// reader's scroll for 150 ms after every pin, which under a stream is every frame.
		await emitDelta(api, "s1", "A paragraph while the reader is at the bottom.\n\n");

		// The finger drags down the screen, so the content scrolls up: on a phone this is the wheel-up,
		// and there is no wheel event to cancel the follow-to-end with.
		await page.locator(SCROLLER).evaluate((element) => {
			const touch = (y: number) => new Touch({ identifier: 1, target: element, clientX: 20, clientY: y });
			element.dispatchEvent(
				new TouchEvent("touchstart", { bubbles: true, touches: [touch(100)], changedTouches: [touch(100)] }),
			);
			element.dispatchEvent(
				new TouchEvent("touchmove", { bubbles: true, touches: [touch(240)], changedTouches: [touch(240)] }),
			);
			element.dispatchEvent(new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [touch(240)] }));
			// What the browser's own touch scrolling would do to the view.
			element.scrollTop = Math.max(0, element.scrollTop - 400);
		});
		await expect(page.locator(SCROLLER)).toHaveAttribute("data-at-bottom", "false");
		await expect(page.getByTestId("jump-to-latest")).toBeVisible();

		// The stream keeps growing after the gesture, and the view must stay where the reader left it.
		for (let index = 0; index < 4; index++) {
			await emitDelta(api, "s1", `More streamed text ${index}.\n\n`);
			await page.waitForTimeout(120);
		}
		expect(await distance(page)).toBeGreaterThan(80);
		await expect(page.getByTestId("jump-to-latest")).toBeVisible();
	});
});

test("4b. dragging the scrollbar stops following while a turn streams", async ({ page }) => {
	const fixture = sessionState();
	const api = await mockApi(page, { state: fixture });
	await login(page);
	await openChat(page, api);

	// A stream pins the view to the end on every frame while the reader is at the bottom.
	await api.emit("/api/sessions/s1/events", "events", [
		{ type: "message_start", message: { role: "assistant", content: [] } },
		{ type: "message_update", changes: [{ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }] },
	]);
	await emitDelta(api, "s1", "Pinning while the turn streams.\n\n");

	// The reader presses the scroller's own scrollbar and drags it: no wheel, key or touch event reports it.
	await page.locator(SCROLLER).evaluate((element) => {
		const rect = element.getBoundingClientRect();
		element.dispatchEvent(
			new PointerEvent("pointerdown", {
				bubbles: true,
				clientX: rect.left + element.clientWidth + 6,
				clientY: rect.top + 60,
			}),
		);
		element.scrollTop = Math.max(0, element.scrollTop - 400);
	});
	await expect(page.locator(SCROLLER)).toHaveAttribute("data-at-bottom", "false");

	for (let index = 0; index < 4; index++) {
		await emitDelta(api, "s1", `Still streaming ${index}.\n\n`);
		await page.waitForTimeout(120);
	}
	expect(await distance(page)).toBeGreaterThan(80);
});

test("5. opening a tool dialog does not move the content above it", async ({ page }) => {
	const fixture = sessionState();
	const api = await mockApi(page, { state: fixture });
	await login(page);
	await openChat(page, api);
	await page.locator(SCROLLER).hover();

	let tool: { id: string; box: { x: number; y: number; width: number; height: number } } | null = null;
	for (let attempt = 0; attempt < 80 && tool === null; attempt++) {
		tool = await page.evaluate((selector) => {
			const element = document.querySelector<HTMLElement>(selector);
			if (!element) return null;
			const container = element.getBoundingClientRect();
			for (const row of element.querySelectorAll<HTMLElement>('[data-testid="message"][data-kind="tool"]')) {
				const toggle = row.querySelector<HTMLElement>('[data-testid="tool-toggle"]');
				if (!toggle) continue;
				const rect = toggle.getBoundingClientRect();
				if (rect.top > container.top + 10 && rect.bottom < container.bottom - 10) {
					return {
						id: row.getAttribute("data-message-id") as string,
						box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
					};
				}
			}
			return null;
		}, SCROLLER);
		if (tool === null) {
			await page.mouse.wheel(0, -350);
			await page.waitForTimeout(100);
		}
	}
	expect(tool, "expected a tool card inside the viewport").not.toBeNull();

	await page.waitForTimeout(300);
	const anchor = await firstVisibleAnchor(page);
	expect(anchor).not.toBeNull();
	// Raw mouse click: a locator click would scroll the button into view first.
	const clicked = tool as { id: string; box: { x: number; y: number; width: number; height: number } };
	await page.mouse.click(clicked.box.x + clicked.box.width / 2, clicked.box.y + clicked.box.height / 2);
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await expect(dialog.getByTestId("tool-output")).toBeVisible();
	await page.waitForTimeout(300);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await page.waitForTimeout(300);

	const after = await messageTop(page, (anchor as Anchor).id);
	expect(after).not.toBeNull();
	expect(Math.abs((after as number) - (anchor as Anchor).top)).toBeLessThanOrEqual(2);
});

test("6. switching sessions resets the scroll position", async ({ page }) => {
	const fixture = sessionState();
	const api = await mockApi(page, { state: fixture });
	await login(page);
	await openChat(page, api);
	const firstId = await page.locator(SCROLLER).getAttribute("data-first-id");

	await page.locator('[data-session-id="s2"]').click();
	await api.waitForStream("/api/sessions/s2/events");
	await api.emit("/api/sessions/s2/events", "events", fixture.events.s2);
	await waitForBottom(page);
	expect(await page.locator(SCROLLER).getAttribute("data-loaded-count")).toBe("5");
	expect(await page.locator(SCROLLER).getAttribute("data-first-id")).not.toBe(firstId);

	await page.locator('[data-session-id="s1"]').click();
	await api.waitForStream("/api/sessions/s1/events");
	await api.emit("/api/sessions/s1/events", "events", fixture.events.s1);
	await waitForBottom(page);
	expect(await distance(page)).toBeLessThanOrEqual(2);
});

test("7. Markdown in the transcript makes no remote request", async ({ page }) => {
	const malicious = [
		'<img src="https://evil.example/tracking.png" onerror="window.__crhPwned=1">',
		"![remote](https://evil.example/image.png)",
		"[bad](javascript:window.__crhPwned=2)",
		"<script>window.__crhPwned=3</script>",
		"Normal **text** with `code`.",
	].join("\n\n");
	const fixture = sessionState();
	const api = await mockApi(page, {
		state: {
			...fixture,
			events: {
				s1: snapshotEvent([userEntry("m1", "show me"), assistantEntry("m2", malicious)], null),
				s2: fixture.events.s2,
			},
		},
	});
	// A route-level counter is the strongest assertion: an image or any other
	// remote URL would have to pass through here before the browser fetches it.
	let remoteRequests = 0;
	await page.route("**/*", (route) => {
		const url = route.request().url();
		if (url.startsWith("http://localhost:4173") || url === "about:blank") return route.fallback();
		remoteRequests += 1;
		return route.abort();
	});
	await login(page);
	await openChat(page, api);
	await expect(page.getByTestId("safe-markdown").first()).toBeVisible();
	await page.waitForTimeout(800);

	expect(remoteRequests).toBe(0);
	expect(await page.evaluate(() => (window as unknown as { __crhPwned?: number }).__crhPwned)).toBeUndefined();
	expect(await page.locator('[data-testid="safe-markdown"] img').count()).toBe(0);
});

test("8. a completed turn folds its process under the ended line", async ({ page }) => {
	const user = userEntry("f1", "fold me");
	if (user.model?.[0]?.role === "user") user.model[0].timestamp = 1_000;
	const process = assistantEntry("f2", "");
	if (process.model?.[0]?.role === "assistant") {
		process.model[0].content = [{ type: "thinking", thinking: "internal reasoning" }];
		process.model[0].timestamp = 1_100;
		process.model[0].durationMs = 400;
	}
	const final = assistantEntry("f3", "The answer");
	if (final.model?.[0]?.role === "assistant") {
		final.model[0].timestamp = 2_000;
		final.model[0].durationMs = 2_000;
	}

	const fixture = sessionState();
	const api = await mockApi(page, {
		state: {
			...fixture,
			events: {
				s1: snapshotEvent([user, process, final], null),
				s2: fixture.events.s2,
			},
		},
	});
	await login(page);
	await openChat(page, api);

	const summary = page.getByTestId("turn-summary");
	await expect(summary).toContainText("Ended in 3s");
	await expect(page.locator(SCROLLER).locator('[data-kind="thinking"]')).toHaveCount(0);
	await expect(page.getByText("The answer")).toBeVisible();

	await summary.getByRole("button").click();
	await expect(summary.getByRole("button")).toHaveAttribute("aria-expanded", "true");
	await expect(page.locator(SCROLLER).locator('[data-kind="thinking"]')).toHaveCount(1);
	await expect(page.getByText("internal reasoning")).toBeVisible();

	await summary.getByRole("button").click();
	await expect(page.locator(SCROLLER).locator('[data-kind="thinking"]')).toHaveCount(0);
});

test("9. the process stays unfolded while the final answer streams and folds when its message ends", async ({
	page,
}) => {
	const fixture = sessionState();
	const user = userEntry("live-u", "run");
	if (user.model?.[0]?.role === "user") user.model[0].timestamp = Date.now() - 3_000;
	const thought = assistantEntry("live-t", "");
	if (thought.model?.[0]?.role === "assistant") {
		thought.model[0].content = [{ type: "thinking", thinking: "internal reasoning" }];
		thought.model[0].timestamp = Date.now() - 2_000;
		thought.model[0].durationMs = 500;
	}
	const api = await mockApi(page, {
		state: {
			...fixture,
			events: { s1: snapshotEvent([user, thought], null), s2: fixture.events.s2 },
		},
	});
	await login(page);
	await openChat(page, api);

	await api.emit("/api/sessions/s1/events", "events", [
		{ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } },
		{
			type: "message_update",
			changes: [
				{ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } },
				{ type: "text_delta", contentIndex: 0, delta: "Final answer while streaming" },
			],
		},
	]);

	// While the text streams it is not a final answer yet: the turn stays open, with no ended line.
	await expect(page.getByText("Final answer while streaming")).toBeVisible();
	await expect(page.getByTestId("turn-summary")).toHaveCount(0);
	await expect(page.locator(SCROLLER).locator('[data-kind="thinking"]')).toHaveCount(1);

	// The assistant message ended without a tool call, so the text is the final answer and the turn folds.
	const answer = assistantEntry("live-a", "Final answer while streaming");
	if (answer.model?.[0]?.role === "assistant") {
		answer.model[0].timestamp = Date.now() - 1_000;
		answer.model[0].durationMs = 1_000;
		answer.model[0].stopReason = "stop";
	}
	await api.emit("/api/sessions/s1/events", "events", [{ type: "message_end", entry: answer }]);

	const summary = page.getByTestId("turn-summary");
	await expect(summary).toContainText("Ended in");
	await expect(page.locator(SCROLLER).locator('[data-kind="thinking"]')).toHaveCount(0);
	await expect(page.getByText("Final answer while streaming")).toBeVisible();
});

function errorEntry(id: string, message: string): EntryRecord {
	return {
		id,
		kind: "pi.assistant",
		model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: message }],
	};
}

test("10. a running turn ending in errors shows the retry attempt until a message streams", async ({ page }) => {
	const api = await mockApi(page, {
		state: {
			sessions: [sessionListItem({ id: "s1", title: "Retrying deploy", state: "running" })],
			events: {
				s1: snapshotEvent(
					[userEntry("u1", "deploy"), errorEntry("e1", "terminated"), errorEntry("e2", "terminated")],
					null,
				),
			},
		},
	});
	await login(page);
	await openChat(page, api);

	await expect(page.getByTestId("retrying")).toContainText("Retrying (attempt 3)…");
	await expect(page.getByRole("alert")).toHaveCount(2);

	await api.emit("/api/sessions/s1/events", "events", [
		{ type: "message_start", message: { role: "assistant", content: [] } },
		{ type: "message_update", changes: [{ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }] },
	]);
	await expect(page.getByTestId("retrying")).toHaveCount(0);
	// The error rows themselves stay unchanged.
	await expect(page.getByRole("alert")).toHaveCount(2);
});

test("11. a stopped session keeps its red error row without a retry line", async ({ page }) => {
	const api = await mockApi(page, {
		state: {
			sessions: [sessionListItem({ id: "s1", title: "Failed deploy", state: "idle" })],
			events: { s1: snapshotEvent([userEntry("u1", "deploy"), errorEntry("e1", "terminated")], null) },
		},
	});
	await login(page);
	await openChat(page, api);

	await expect(page.getByTestId("retrying")).toHaveCount(0);
	const alert = page.getByRole("alert");
	await expect(alert).toHaveCount(1);
	await expect(alert).toContainText("The run failed");
	await expect(alert).toHaveClass(/text-danger/);
});

test("12. the turn rail previews a turn and jumps to history it has not loaded", async ({ page }) => {
	// The rail needs a transcript at least 960 px wide; the shell's sidebar and session list take the rest.
	await page.setViewportSize({ width: 1800, height: 900 });
	const fixture = sessionState();
	const api = await mockApi(page, {
		state: {
			...fixture,
			olderEntries: {
				s1: {
					entries: [
						userEntry("1", "the oldest question"),
						assistantEntry("2", "old answer"),
						userEntry("3", "old question"),
					],
					historyCursor: null,
				},
			},
			outlines: {
				s1: {
					h1: {
						turns: [
							{ entryId: 1, text: "the oldest question", truncated: false },
							{ entryId: 3, text: "old question", truncated: false },
						],
						cursor: null,
					},
				},
			},
		},
	});
	await login(page);
	await openChat(page, api);

	await expect(page.getByTestId("turn-rail")).toBeVisible();
	// The mark of the turn near the top third of the transcript is current.
	await expect(page.locator('[data-testid="turn-rail"] [aria-current="true"]')).toHaveCount(1);
	const mark = page.getByRole("button", { name: "Go to message: old question" });
	await expect(mark).toBeVisible();
	await mark.hover();
	await expect(page.getByTestId("turn-rail-preview")).toContainText("old question");

	await mark.click();
	// The unloaded mark pages the older entries in, then aligns the user message at the top.
	await expect
		.poll(() => api.state.requests.some((request) => request.url.startsWith("/api/sessions/s1/entries")), {
			timeout: 10_000,
		})
		.toBe(true);
	await expect
		.poll(
			() =>
				page.evaluate((selector) => {
					const scroller = document.querySelector<HTMLElement>(selector);
					const row = scroller?.querySelector<HTMLElement>('[data-entry-id="3"]');
					if (!scroller || !row) return Number.POSITIVE_INFINITY;
					return Math.abs(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
				}, SCROLLER),
			{ timeout: 15_000 },
		)
		.toBeLessThan(80);
	await expect(page.locator('[data-entry-id="3"]')).toBeVisible();
});
