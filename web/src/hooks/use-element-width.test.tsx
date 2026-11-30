import { act, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { useElementWidth } from "./use-element-width";

/** jsdom has no layout: `clientWidth` is a getter the test moves, like a splitter would. */
let currentWidth = 0;

function Probe() {
	const [ref, measured] = useElementWidth<HTMLDivElement>();
	return (
		<div
			ref={(element) => {
				if (element !== null) {
					Object.defineProperty(element, "clientWidth", { configurable: true, get: () => currentWidth });
				}
				ref(element);
			}}
			data-testid="probe"
		>
			<span data-testid="measured">{measured}</span>
		</div>
	);
}

/** A ResizeObserver the test fires by hand; the real one measures nothing in jsdom. */
class ManualResizeObserver {
	static instances: ManualResizeObserver[] = [];
	readonly callback: ResizeObserverCallback;
	readonly elements: Element[] = [];
	constructor(callback: ResizeObserverCallback) {
		this.callback = callback;
		ManualResizeObserver.instances.push(this);
	}
	observe(element: Element) {
		this.elements.push(element);
	}
	unobserve() {}
	disconnect() {}
	fire() {
		this.callback([], this as unknown as ResizeObserver);
	}
}

test("reports the element's own width and follows a resize", () => {
	const original = window.ResizeObserver;
	window.ResizeObserver = ManualResizeObserver as unknown as typeof ResizeObserver;
	ManualResizeObserver.instances = [];
	currentWidth = 420;
	try {
		render(<Probe />);
		expect(screen.getByTestId("measured").textContent).toBe("420");
		const observer = ManualResizeObserver.instances[0];
		expect(observer).toBeDefined();
		// A splitter drag changes the column, not the window.
		currentWidth = 300;
		act(() => observer?.fire());
		expect(screen.getByTestId("measured").textContent).toBe("300");
	} finally {
		window.ResizeObserver = original;
	}
});

test("stops observing when the element unmounts", () => {
	const disconnect = vi.fn();
	class TrackingObserver extends ManualResizeObserver {
		override disconnect = disconnect;
	}
	const original = window.ResizeObserver;
	window.ResizeObserver = TrackingObserver as unknown as typeof ResizeObserver;
	currentWidth = 100;
	try {
		const { unmount } = render(<Probe />);
		unmount();
		expect(disconnect).toHaveBeenCalled();
	} finally {
		window.ResizeObserver = original;
	}
});
