import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The inline size of one element, read from the element itself rather than the window
 * (doc/design/webui.md "Session interface"). A column that can be resized, or a panel docked beside the
 * session, narrows its content while the viewport stays the same width, so a viewport media query answers
 * a question nobody asked. Returns a callback ref to put on the measured element; the width starts at 0
 * until the element mounts.
 *
 * Device idioms (a bottom sheet, the navigation drawer) still follow the viewport or the pointer: those
 * describe the device, not the room a column has.
 */
export function useElementWidth<T extends HTMLElement>(): readonly [(element: T | null) => void, number] {
	const [width, setWidth] = useState(0);
	const cleanup = useRef<(() => void) | null>(null);
	const ref = useCallback((element: T | null) => {
		cleanup.current?.();
		cleanup.current = null;
		if (element === null) return;
		const read = () => setWidth(element.clientWidth);
		read();
		if (typeof ResizeObserver === "undefined") {
			// Without an observer a window resize is the only thing that can change the element's width.
			window.addEventListener("resize", read);
			cleanup.current = () => window.removeEventListener("resize", read);
			return;
		}
		const observer = new ResizeObserver(read);
		observer.observe(element);
		cleanup.current = () => observer.disconnect();
	}, []);
	useEffect(() => () => cleanup.current?.(), []);
	return [ref, width] as const;
}
