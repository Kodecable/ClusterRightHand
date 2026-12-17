import { useLingui } from "@lingui/react/macro";
import { useRef } from "react";
import { useSessionToolsRequired } from "./context";
import { DOCK_MIN_WIDTH } from "./state";

/**
 * The drag handle between the dock and the session (doc/design/webui.md "Session tools"): dragging changes the
 * split, the arrow keys change it by 16 px (64 with Shift), Home and End go to the extremes, and a double
 * click returns to the default width. The session's own reading column just narrows with the pane.
 */
export function DockSplitter() {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const frame = useRef<number | null>(null);
	const pending = useRef<number | null>(null);

	const flush = () => {
		frame.current = null;
		if (pending.current === null) return;
		tools.resize(pending.current);
		pending.current = null;
	};

	// One state update per frame: a drag fires pointermove far more often than the layout can answer.
	const schedule = (width: number) => {
		pending.current = width;
		if (frame.current === null) frame.current = requestAnimationFrame(flush);
	};

	const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		event.preventDefault();
		const startX = event.clientX;
		const startWidth = tools.width;
		// The dock sits right of the handle, so dragging towards the left widens it.
		const move = (moved: PointerEvent) => schedule(startWidth - (moved.clientX - startX));
		const end = () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", end);
			window.removeEventListener("pointercancel", end);
			document.body.classList.remove("cursor-col-resize", "select-none");
			if (frame.current !== null) cancelAnimationFrame(frame.current);
			flush();
		};
		document.body.classList.add("cursor-col-resize", "select-none");
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", end);
		window.addEventListener("pointercancel", end);
	};

	const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
		const step = event.shiftKey ? 64 : 16;
		if (event.key === "ArrowLeft") {
			event.preventDefault();
			tools.resize(tools.width + step);
		} else if (event.key === "ArrowRight") {
			event.preventDefault();
			tools.resize(tools.width - step);
		} else if (event.key === "Home") {
			event.preventDefault();
			tools.resize(DOCK_MIN_WIDTH);
		} else if (event.key === "End") {
			event.preventDefault();
			tools.resize(tools.maxWidth);
		}
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: a focusable splitter must carry a value and a pointer drag; <hr> is a static rule.
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={t`Resize the session tools`}
			aria-valuemin={DOCK_MIN_WIDTH}
			aria-valuemax={tools.maxWidth}
			aria-valuenow={tools.width}
			aria-valuetext={t`${tools.width} pixels wide`}
			tabIndex={0}
			className="group relative hidden w-1.5 shrink-0 cursor-col-resize touch-none outline-hidden focus-visible:ring-2 focus-visible:ring-ring lg:block"
			data-testid="session-tools-splitter"
			onDoubleClick={tools.resetWidth}
			onKeyDown={onKeyDown}
			onPointerDown={onPointerDown}
		>
			{/* One line: the boundary between the pane and the column, and the handle that moves it. */}
			<span
				className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border group-hover:bg-foreground/40 group-active:bg-foreground/40 group-focus-visible:bg-foreground/40"
				aria-hidden="true"
				data-testid="session-tools-splitter-line"
			/>
		</div>
	);
}
