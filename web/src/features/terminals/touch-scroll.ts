/**
 * Touch scrolling for xterm.js terminals.
 *
 * `@xterm/xterm` 6.0.0 replaced its native `.xterm-viewport` scroller with a custom scrollable
 * element that only listens to `wheel` and scrollbar pointer drags, leaving single-finger touch
 * panning inert (xtermjs/xterm.js#5489). Even when upstream restores touch scrolling, our viewer
 * has two requirements upstream cannot know about:
 *
 * 1. Outer scroll coordination: horizontal swipes must scroll the outer `.overflow-auto` screen
 *    box when a wide grid is clamped at the minimum font, and vertical swipes at the top or bottom
 *    of scrollback must chain to the page instead of trapping it.
 * 2. Shared-terminal mouse filtering (`user-input.ts`): only data emitted during a `wheel` event
 *    is forwarded to the PTY. Alternate-screen and mouse-tracking programs therefore receive
 *    synthetic `DOM_DELTA_LINE` wheel events (one per crossed row), while normal scrollback uses
 *    exact cell-height pixel accumulation with `term.scrollLines()` and rAF momentum inertia.
 *
 * Listeners attach in the capture phase on the host element wrapping `term.element` and call
 * `stopPropagation()` whenever a vertical gesture is claimed, so future xterm versions' own touch
 * handlers cannot double-scroll.
 */
import type { IDisposable, Terminal } from "@xterm/xterm";
import { BASE_FONT_SIZE, TERMINAL_LINE_HEIGHT } from "./fit";

/** Minimum pointer travel (px) before locking a gesture to horizontal or vertical. */
const TOUCH_SLOP_PX = 6;
/** Sliding window (ms) used to estimate release velocity for scrollback inertia. */
const VELOCITY_WINDOW_MS = 100;
/** If the finger paused this long (ms) before lifting, release velocity is treated as zero. */
const VELOCITY_PAUSE_MS = 80;
/** Minimum release speed (px/ms) required to start momentum scrolling. */
const MIN_INERTIA_VELOCITY = 0.15;
/** Upper bound (px/ms) on release speed to avoid erratic jumps from synthetic/burst timestamps. */
const MAX_INERTIA_VELOCITY = 6;
/** Exponential decay time constant (ms), matching native mobile scroll deceleration. */
const INERTIA_TIME_CONSTANT_MS = 325;
/** Speed (px/ms) below which momentum scrolling stops. */
const STOP_INERTIA_VELOCITY = 0.02;
/** Cap per-frame delta (ms) so a backgrounded tab cannot jump the buffer on resume. */
const MAX_FRAME_DT_MS = 32;

export interface VelocitySample {
	y: number;
	time: number;
}

export interface TouchScrollOptions {
	/** Returns the current rendered row height in CSS pixels; falls back to font metrics if undefined. */
	getLineHeight?: () => number | undefined;
	/** Time source in milliseconds; defaults to `performance.now`. */
	now?: () => number;
	/** Frame scheduler; defaults to `window.requestAnimationFrame`. */
	requestFrame?: (callback: FrameRequestCallback) => number;
	/** Frame canceller; defaults to `window.cancelAnimationFrame`. */
	cancelFrame?: (id: number) => void;
}

type GestureAxis = "pending" | "vertical" | "passthrough";

function fallbackLineHeight(term: Terminal): number {
	const fontSize = term.options.fontSize ?? BASE_FONT_SIZE;
	return Math.max(1, fontSize * TERMINAL_LINE_HEIGHT);
}

function isInteractiveScrollMode(term: Terminal): boolean {
	return term.buffer.active.type === "alternate" || term.modes.mouseTrackingMode !== "none";
}

function findTouch(list: TouchList, identifier: number): Touch | undefined {
	for (let i = 0; i < list.length; i++) {
		const touch = list.item(i);
		if (touch !== null && touch.identifier === identifier) return touch;
	}
	return undefined;
}

/**
 * Estimates release scroll velocity in px/ms (positive = scrolling down toward newer output,
 * i.e. finger moving up) from recent touch samples.
 */
export function computeReleaseVelocity(samples: readonly VelocitySample[], releaseTime: number): number {
	const last = samples.at(-1);
	if (last === undefined) return 0;
	if (releaseTime - last.time > VELOCITY_PAUSE_MS) return 0;
	const cutoff = last.time - VELOCITY_WINDOW_MS;
	let first = last;
	for (let i = samples.length - 1; i >= 0; i--) {
		const sample = samples[i];
		if (sample === undefined) continue;
		first = sample;
		if (sample.time <= cutoff) break;
	}
	const dt = last.time - first.time;
	if (dt <= 0) return 0;
	const raw = (first.y - last.y) / dt;
	return Math.max(-MAX_INERTIA_VELOCITY, Math.min(MAX_INERTIA_VELOCITY, raw));
}

/**
 * Wires single-finger touch scrolling (with momentum inertia on scrollback) to `target`,
 * which should wrap `term.element` (typically its mount container).
 */
export function attachTouchScroll(target: HTMLElement, term: Terminal, options: TouchScrollOptions = {}): IDisposable {
	const now = options.now ?? (() => performance.now());
	const requestFrame = options.requestFrame ?? ((cb) => window.requestAnimationFrame(cb));
	const cancelFrame = options.cancelFrame ?? ((id) => window.cancelAnimationFrame(id));
	const resolveLineHeight = (): number => {
		const measured = options.getLineHeight?.();
		return measured !== undefined && measured > 0 ? measured : fallbackLineHeight(term);
	};

	let activeTouchId: number | null = null;
	let axis: GestureAxis = "pending";
	let startX = 0;
	let startY = 0;
	let lastY = 0;
	let lastClientX = 0;
	let lastClientY = 0;
	let remainderPx = 0;
	let samples: VelocitySample[] = [];
	let inertiaFrame: number | null = null;
	let disposed = false;

	const stopInertia = () => {
		if (inertiaFrame !== null) {
			cancelFrame(inertiaFrame);
			inertiaFrame = null;
		}
	};

	const resetGesture = () => {
		activeTouchId = null;
		axis = "pending";
		remainderPx = 0;
		samples = [];
	};

	const canScrollBuffer = (deltaY: number): boolean => {
		const buffer = term.buffer.active;
		if (buffer.baseY <= 0) return false;
		if (deltaY < 0) return buffer.viewportY > 0;
		if (deltaY > 0) return buffer.viewportY < buffer.baseY;
		return false;
	};

	const dispatchWheelStep = (direction: 1 | -1, clientX: number, clientY: number) => {
		const wheelTarget = term.element?.querySelector<HTMLElement>(".xterm-screen") ?? term.element;
		if (wheelTarget === undefined || wheelTarget === null) return;
		wheelTarget.dispatchEvent(
			new WheelEvent("wheel", {
				bubbles: true,
				cancelable: true,
				clientX,
				clientY,
				deltaMode: WheelEvent.DOM_DELTA_LINE,
				deltaY: direction,
			}),
		);
	};

	/**
	 * Applies pixel scroll `deltaPx` (positive = scroll down toward newer output).
	 * Returns false when normal scrollback hits its boundary so inertia can stop immediately.
	 */
	const applyScrollPx = (deltaPx: number, clientX: number, clientY: number): boolean => {
		if (deltaPx === 0) return true;
		const lineHeight = resolveLineHeight();
		remainderPx += deltaPx;
		const lines = Math.trunc(remainderPx / lineHeight);
		if (lines === 0) return true;

		if (isInteractiveScrollMode(term)) {
			remainderPx -= lines * lineHeight;
			const direction: 1 | -1 = lines > 0 ? 1 : -1;
			const count = Math.abs(lines);
			for (let i = 0; i < count; i++) {
				dispatchWheelStep(direction, clientX, clientY);
			}
			return true;
		}

		const buffer = term.buffer.active;
		const clamped = lines > 0 ? Math.min(lines, buffer.baseY - buffer.viewportY) : Math.max(lines, -buffer.viewportY);
		if (clamped !== 0) {
			term.scrollLines(clamped);
		}
		if (clamped !== lines) {
			remainderPx = 0;
			return false;
		}
		remainderPx -= lines * lineHeight;
		return true;
	};

	const startInertia = (initialVelocity: number, initialRemainderPx: number) => {
		stopInertia();
		remainderPx = initialRemainderPx;
		let velocity = initialVelocity;
		let lastFrameTime = now();

		const step = (frameTime: number) => {
			inertiaFrame = null;
			if (disposed || isInteractiveScrollMode(term)) return;
			const currentTime = Number.isFinite(frameTime) ? frameTime : now();
			const dt = Math.min(Math.max(0, currentTime - lastFrameTime), MAX_FRAME_DT_MS);
			lastFrameTime = currentTime;

			if (dt > 0) {
				const moved = applyScrollPx(velocity * dt, lastClientX, lastClientY);
				if (!moved) return;
				velocity *= Math.exp(-dt / INERTIA_TIME_CONSTANT_MS);
			}
			if (Math.abs(velocity) < STOP_INERTIA_VELOCITY) {
				remainderPx = 0;
				return;
			}
			if (!canScrollBuffer(velocity)) {
				remainderPx = 0;
				return;
			}
			inertiaFrame = requestFrame(step);
		};

		inertiaFrame = requestFrame(step);
	};

	const recordSample = (y: number, time: number) => {
		samples.push({ y, time });
		const cutoff = time - VELOCITY_WINDOW_MS * 2;
		while (samples.length > 2 && (samples[0]?.time ?? time) < cutoff) {
			samples.shift();
		}
	};

	const onTouchStart = (event: TouchEvent) => {
		stopInertia();
		if (event.touches.length !== 1) {
			resetGesture();
			return;
		}
		const touch = event.touches.item(0);
		if (touch === null) return;
		activeTouchId = touch.identifier;
		axis = "pending";
		startX = touch.clientX;
		startY = touch.clientY;
		lastY = touch.clientY;
		lastClientX = touch.clientX;
		lastClientY = touch.clientY;
		remainderPx = 0;
		samples = [{ y: touch.clientY, time: now() }];
	};

	const onTouchMove = (event: TouchEvent) => {
		if (activeTouchId === null) return;
		if (event.touches.length !== 1) {
			resetGesture();
			return;
		}
		const touch = findTouch(event.touches, activeTouchId);
		if (touch === undefined) return;

		const totalDx = touch.clientX - startX;
		const totalDy = touch.clientY - startY;

		if (axis === "pending") {
			if (Math.abs(totalDx) < TOUCH_SLOP_PX && Math.abs(totalDy) < TOUCH_SLOP_PX) return;
			if (Math.abs(totalDx) > Math.abs(totalDy)) {
				axis = "passthrough";
				return;
			}
			// Initial vertical delta: positive means finger moved up (scroll down toward newer lines).
			const initialScrollDelta = startY - touch.clientY;
			if (!isInteractiveScrollMode(term) && !canScrollBuffer(initialScrollDelta)) {
				axis = "passthrough";
				return;
			}
			axis = "vertical";
		}

		if (axis === "passthrough") return;

		const deltaPx = lastY - touch.clientY;
		lastY = touch.clientY;
		lastClientX = touch.clientX;
		lastClientY = touch.clientY;
		recordSample(touch.clientY, now());

		if (event.cancelable) event.preventDefault();
		event.stopPropagation();
		applyScrollPx(deltaPx, touch.clientX, touch.clientY);
	};

	const onTouchEnd = (event: TouchEvent) => {
		if (activeTouchId === null) return;
		const ended = findTouch(event.changedTouches, activeTouchId);
		if (ended === undefined) return;

		const shouldCoast = axis === "vertical" && !isInteractiveScrollMode(term);
		const velocity = shouldCoast ? computeReleaseVelocity(samples, now()) : 0;
		const carryRemainder = shouldCoast ? remainderPx : 0;
		if (axis === "vertical") {
			event.stopPropagation();
		}
		resetGesture();

		if (shouldCoast && Math.abs(velocity) >= MIN_INERTIA_VELOCITY && canScrollBuffer(velocity)) {
			startInertia(velocity, carryRemainder);
		}
	};

	const onTouchCancel = () => {
		stopInertia();
		resetGesture();
	};

	target.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
	target.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
	target.addEventListener("touchend", onTouchEnd, { capture: true, passive: true });
	target.addEventListener("touchcancel", onTouchCancel, { capture: true, passive: true });

	return {
		dispose: () => {
			disposed = true;
			stopInertia();
			resetGesture();
			target.removeEventListener("touchstart", onTouchStart, { capture: true });
			target.removeEventListener("touchmove", onTouchMove, { capture: true });
			target.removeEventListener("touchend", onTouchEnd, { capture: true });
			target.removeEventListener("touchcancel", onTouchCancel, { capture: true });
		},
	};
}
