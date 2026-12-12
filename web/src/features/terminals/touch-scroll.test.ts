import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { attachTouchScroll, computeReleaseVelocity } from "./touch-scroll";
import { forwardUserInput } from "./user-input";

const terminals: Terminal[] = [];
const containers: HTMLElement[] = [];

function write(terminal: Terminal, data: string): Promise<void> {
	return new Promise((resolve) => terminal.write(data, resolve));
}

function openTerminal(rows = 10): { terminal: Terminal; container: HTMLDivElement; screen: HTMLElement } {
	const terminal = new Terminal({ cols: 40, rows, scrollback: 200 });
	const container = document.createElement("div");
	document.body.append(container);
	terminal.open(container);
	// jsdom has no layout engine, so xterm's Viewport sees cell.height === 0 and its
	// `scrollLines` becomes a no-op. Bridge `scrollLines` to the core buffer in this test.
	const core = (terminal as unknown as { _core: { buffer: { ydisp: number; ybase: number } } })._core;
	vi.spyOn(terminal, "scrollLines").mockImplementation((amount: number) => {
		core.buffer.ydisp = Math.max(0, Math.min(core.buffer.ybase, core.buffer.ydisp + amount));
	});
	terminals.push(terminal);
	containers.push(container);
	const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
	if (screen === null || screen === undefined) throw new Error("xterm.js did not create .xterm-screen");
	return { terminal, container, screen };
}

async function fillScrollback(terminal: Terminal, lineCount: number): Promise<void> {
	const lines = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}`).join("\r\n");
	await write(terminal, lines);
}

interface TouchPoint {
	identifier?: number;
	clientX: number;
	clientY: number;
}

function makeTouchList(points: readonly TouchPoint[]): TouchList {
	const items = points.map((p, idx) => ({
		identifier: p.identifier ?? idx,
		clientX: p.clientX,
		clientY: p.clientY,
	}));
	return {
		length: items.length,
		item: (index: number) => (items[index] ?? null) as unknown as Touch | null,
		[Symbol.iterator]: items[Symbol.iterator].bind(items),
	} as unknown as TouchList;
}

function dispatchTouch(
	target: EventTarget,
	type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
	touches: readonly TouchPoint[],
	changedTouches: readonly TouchPoint[] = touches,
): TouchEvent {
	const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
	Object.defineProperties(event, {
		touches: { value: makeTouchList(touches) },
		changedTouches: { value: makeTouchList(changedTouches) },
	});
	target.dispatchEvent(event);
	return event;
}

function makeFrameScheduler() {
	let nextId = 1;
	const pending = new Map<number, FrameRequestCallback>();
	return {
		requestFrame: (cb: FrameRequestCallback) => {
			const id = nextId++;
			pending.set(id, cb);
			return id;
		},
		cancelFrame: (id: number) => {
			pending.delete(id);
		},
		flushOne: (frameTime: number): boolean => {
			const first = pending.entries().next();
			if (first.done) return false;
			const [id, cb] = first.value;
			pending.delete(id);
			cb(frameTime);
			return true;
		},
		pendingCount: () => pending.size,
	};
}

afterEach(() => {
	for (const terminal of terminals.splice(0)) terminal.dispose();
	for (const container of containers.splice(0)) container.remove();
});

describe("computeReleaseVelocity", () => {
	test("computes positive velocity when finger moves upward (scrolling down)", () => {
		const velocity = computeReleaseVelocity(
			[
				{ y: 200, time: 0 },
				{ y: 150, time: 50 },
			],
			55,
		);
		expect(velocity).toBeCloseTo(1, 5);
	});

	test("returns zero when finger paused before lifting", () => {
		const velocity = computeReleaseVelocity(
			[
				{ y: 200, time: 0 },
				{ y: 120, time: 40 },
			],
			150,
		);
		expect(velocity).toBe(0);
	});

	test("clamps extreme release velocity", () => {
		const velocity = computeReleaseVelocity(
			[
				{ y: 500, time: 10 },
				{ y: 100, time: 11 },
			],
			12,
		);
		expect(velocity).toBe(6);
	});
});

describe("attachTouchScroll", () => {
	test("scrolls normal scrollback 1:1 with cell height and preserves fractional remainder", async () => {
		const { terminal, container, screen } = openTerminal(10);
		await fillScrollback(terminal, 60);
		const startViewportY = terminal.buffer.active.viewportY;
		expect(startViewportY).toBeGreaterThan(30);

		let currentTime = 0;
		const sub = attachTouchScroll(container, terminal, {
			getLineHeight: () => 20,
			now: () => currentTime,
		});

		dispatchTouch(screen, "touchstart", [{ identifier: 1, clientX: 50, clientY: 100 }]);
		// Move down 30px (1.5 rows) -> scrolls up 1 row, keeps -10px remainder.
		currentTime = 20;
		const move1 = dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 50, clientY: 130 }]);
		expect(move1.defaultPrevented).toBe(true);
		expect(terminal.buffer.active.viewportY).toBe(startViewportY - 1);

		// Move down another 10px -> combined -20px crosses the second row.
		currentTime = 40;
		dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 50, clientY: 140 }]);
		expect(terminal.buffer.active.viewportY).toBe(startViewportY - 2);

		// Pause before lift so inertia does not start.
		currentTime = 200;
		dispatchTouch(screen, "touchend", [], [{ identifier: 1, clientX: 50, clientY: 140 }]);
		expect(terminal.buffer.active.viewportY).toBe(startViewportY - 2);
		sub.dispose();
	});

	test("lets horizontal swipes pass through to the outer container", async () => {
		const { terminal, container, screen } = openTerminal(10);
		await fillScrollback(terminal, 60);
		const startViewportY = terminal.buffer.active.viewportY;

		const sub = attachTouchScroll(container, terminal, { getLineHeight: () => 20 });
		dispatchTouch(screen, "touchstart", [{ identifier: 1, clientX: 100, clientY: 100 }]);
		const move = dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 60, clientY: 105 }]);
		expect(move.defaultPrevented).toBe(false);
		expect(terminal.buffer.active.viewportY).toBe(startViewportY);
		sub.dispose();
	});

	test("chains vertical swipes to the outer page when scrollback cannot move further", async () => {
		const { terminal, container, screen } = openTerminal(10);
		await fillScrollback(terminal, 40);
		// Already at the bottom of scrollback: swiping finger up (trying to scroll further down) passes through.
		expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);

		const sub = attachTouchScroll(container, terminal, { getLineHeight: () => 20 });
		dispatchTouch(screen, "touchstart", [{ identifier: 1, clientX: 50, clientY: 200 }]);
		const move = dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 50, clientY: 150 }]);
		expect(move.defaultPrevented).toBe(false);
		dispatchTouch(screen, "touchend", [], [{ identifier: 1, clientX: 50, clientY: 150 }]);
		sub.dispose();
	});

	test("coasts with momentum inertia on scrollback and stops on touchstart or boundary", async () => {
		const { terminal, container, screen } = openTerminal(10);
		await fillScrollback(terminal, 120);
		const startViewportY = terminal.buffer.active.viewportY;

		let currentTime = 0;
		const scheduler = makeFrameScheduler();
		const sub = attachTouchScroll(container, terminal, {
			getLineHeight: () => 20,
			now: () => currentTime,
			requestFrame: scheduler.requestFrame,
			cancelFrame: scheduler.cancelFrame,
		});

		// Fast downward swipe (finger y increases -> scrolling up into scrollback).
		dispatchTouch(screen, "touchstart", [{ identifier: 1, clientX: 50, clientY: 100 }]);
		currentTime = 16;
		dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 50, clientY: 140 }]);
		currentTime = 32;
		dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 50, clientY: 200 }]);
		currentTime = 40;
		dispatchTouch(screen, "touchend", [], [{ identifier: 1, clientX: 50, clientY: 200 }]);

		const afterDrag = terminal.buffer.active.viewportY;
		expect(afterDrag).toBeLessThan(startViewportY);
		expect(scheduler.pendingCount()).toBe(1);

		// Advance a few frames: inertia keeps scrolling upward.
		currentTime = 56;
		scheduler.flushOne(currentTime);
		currentTime = 72;
		scheduler.flushOne(currentTime);
		const afterCoast = terminal.buffer.active.viewportY;
		expect(afterCoast).toBeLessThan(afterDrag);

		// A new touch immediately brakes the inertia.
		dispatchTouch(screen, "touchstart", [{ identifier: 2, clientX: 50, clientY: 100 }]);
		expect(scheduler.pendingCount()).toBe(0);
		sub.dispose();
	});

	test("stops inertia cleanly when reaching the top of scrollback", async () => {
		const { terminal, container, screen } = openTerminal(10);
		await fillScrollback(terminal, 20);

		let currentTime = 0;
		const scheduler = makeFrameScheduler();
		const sub = attachTouchScroll(container, terminal, {
			getLineHeight: () => 20,
			now: () => currentTime,
			requestFrame: scheduler.requestFrame,
			cancelFrame: scheduler.cancelFrame,
		});

		dispatchTouch(screen, "touchstart", [{ identifier: 1, clientX: 50, clientY: 100 }]);
		currentTime = 16;
		dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 50, clientY: 180 }]);
		currentTime = 24;
		dispatchTouch(screen, "touchend", [], [{ identifier: 1, clientX: 50, clientY: 180 }]);

		for (let i = 0; i < 60 && scheduler.pendingCount() > 0; i++) {
			currentTime += 16;
			scheduler.flushOne(currentTime);
		}
		expect(terminal.buffer.active.viewportY).toBe(0);
		expect(scheduler.pendingCount()).toBe(0);
		sub.dispose();
	});

	test("dispatches line-stepped wheel events in alternate screen and mouse-tracking modes without inertia", async () => {
		const { terminal, container, screen } = openTerminal(10);
		const forwarded: Uint8Array[] = [];
		const inputSub = forwardUserInput(terminal, (bytes) => forwarded.push(bytes));

		// Enter alternate screen and enable SGR mouse tracking.
		await write(terminal, "\u001b[?1049h\u001b[?1000h\u001b[?1006h");
		expect(terminal.buffer.active.type).toBe("alternate");

		const wheelDeltas: number[] = [];
		screen.addEventListener("wheel", (event) => {
			wheelDeltas.push(event.deltaY);
			const core = (
				terminal as unknown as {
					_core: { coreService: { triggerDataEvent(data: string, wasUserInput?: boolean): void } };
				}
			)._core;
			core.coreService.triggerDataEvent(event.deltaY > 0 ? "\u001b[<65;2;2M" : "\u001b[<64;2;2M", true);
		});

		let currentTime = 0;
		const scheduler = makeFrameScheduler();
		const touchSub = attachTouchScroll(container, terminal, {
			getLineHeight: () => 20,
			now: () => currentTime,
			requestFrame: scheduler.requestFrame,
			cancelFrame: scheduler.cancelFrame,
		});

		// Swipe up 45px (2 rows, 5px remainder).
		dispatchTouch(screen, "touchstart", [{ identifier: 1, clientX: 40, clientY: 200 }]);
		currentTime = 16;
		const move = dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 40, clientY: 155 }]);
		expect(move.defaultPrevented).toBe(true);
		currentTime = 24;
		dispatchTouch(screen, "touchend", [], [{ identifier: 1, clientX: 40, clientY: 155 }]);

		expect(wheelDeltas).toEqual([1, 1]);
		expect(forwarded.map((b) => new TextDecoder().decode(b))).toEqual(["\u001b[<65;2;2M", "\u001b[<65;2;2M"]);
		// Alternate / interactive programs must not receive momentum scrolling.
		expect(scheduler.pendingCount()).toBe(0);

		touchSub.dispose();
		inputSub.dispose();
	});

	test("stops propagation in capture phase so inner/upstream touch handlers do not double-scroll", async () => {
		const { terminal, container, screen } = openTerminal(10);
		await fillScrollback(terminal, 60);

		const innerMove = vi.fn();
		const docMove = vi.fn();
		screen.addEventListener("touchmove", innerMove);
		document.addEventListener("touchmove", docMove);

		const sub = attachTouchScroll(container, terminal, { getLineHeight: () => 20 });
		dispatchTouch(screen, "touchstart", [{ identifier: 1, clientX: 50, clientY: 100 }]);
		dispatchTouch(screen, "touchmove", [{ identifier: 1, clientX: 50, clientY: 140 }]);

		expect(innerMove).not.toHaveBeenCalled();
		expect(docMove).not.toHaveBeenCalled();

		document.removeEventListener("touchmove", docMove);
		sub.dispose();
	});
});
