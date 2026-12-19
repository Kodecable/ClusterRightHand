import type { PtyAttachServerFrame, PtyState, PtyView, PtyViewer } from "@crh/api";
import { Trans } from "@lingui/react/macro";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type Ref, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { ExtraKeysBar } from "./extra-keys";
import {
	BASE_FONT_SIZE,
	type CellMetrics,
	fillGrid,
	fitCellFont,
	fitGrid,
	MAX_FONT_SIZE,
	TERMINAL_FONT_FAMILY,
	TERMINAL_LINE_HEIGHT,
	type TerminalDimensions,
	viewportHeightBudget,
} from "./fit";
import { attachTouchScroll } from "./touch-scroll";
import { forwardUserInput, StickyModifiers } from "./user-input";

/** How many times an unexpected socket close re-attaches before the viewer is told the link is lost. */
const MAX_RECONNECT_ATTEMPTS = 5;

/** The server's error frame; it is not in the shared type union, which only describes the attach lifecycle. */
type AttachErrorFrame = { type: "error"; message: string };

/** The live facts a viewer applies from the attach protocol's JSON frames. */
export interface TerminalLiveState {
	rows: number;
	cols: number;
	state: PtyState;
	/** The program's untrusted title; omitted by a snapshot. */
	title?: string;
	/** Omitted by a snapshot, which carries no viewer list; the page keeps the last known one. */
	viewers?: PtyViewer[];
}

export interface TerminalViewHandle {
	/** The rows/columns that fill the viewer's area at the default font, keeping the terminal's 80:24 shape. */
	fitToWindow(): TerminalDimensions | undefined;
	/** The rows/columns that fill the viewer's area at the default font, in the area's own shape. */
	fillViewer(): TerminalDimensions | undefined;
}

/**
 * How a viewer is sized. The two modes are opposites, and every viewer names the one it is:
 *
 * - `page` (doc/design/webui.md "Terminals page"): the terminal's own grid sizes the box. The font shrinks
 *   to fit the page's width and may grow past the default on a wide screen, the height budget is the layout
 *   viewport minus everything above the box, and the page scrolls when the grid does not fit.
 * - `panel` (doc/design/webui.md "Session tools"): the box sizes the grid. The screen takes the height the
 *   column gives it, the extra-keys bar and its hint keep their own, the text never grows past the default,
 *   and the height budget is the box's own. A fit changes the grid and never the box, so the bar cannot be
 *   covered and the fit cannot oscillate.
 */
export type TerminalViewMode = "page" | "panel";

export interface TerminalViewProps {
	terminal: PtyView;
	mode: TerminalViewMode;
	/** A `state` or `snapshot` frame changed the size, the viewers or the lifecycle. */
	onState?: (state: TerminalLiveState) => void;
	/** The process ended; the last screen stays. */
	onExited?: (exitCode: number, reason: "exited" | "helper_lost") => void;
	/** The server closed the attachment (`closed` frame). */
	onClosed?: (reason: string) => void;
	/** A protocol or server error frame. */
	onError?: (message: string) => void;
}

/** A computed length as a number; an unset or invalid value counts as zero. */
function styleLength(style: CSSStyleDeclaration, property: string): number {
	const parsed = Number.parseFloat(style.getPropertyValue(property));
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The height a full grid may use in page mode: the layout viewport minus everything above the box (read
 * as if its scrolling ancestors were at the start, so scrolling the page cannot change it), the extra-keys
 * bar, and the box's own vertical padding and border.
 */
function pageHeightBudget(scroll: HTMLElement, extraKeysHeight: number): number | undefined {
	const style = getComputedStyle(scroll);
	const boxChrome =
		styleLength(style, "padding-top") +
		styleLength(style, "padding-bottom") +
		styleLength(style, "border-top-width") +
		styleLength(style, "border-bottom-width");
	return viewportHeightBudget(window.innerHeight, unscrolledTop(scroll), extraKeysHeight, boxChrome);
}

/** The height a full grid may use in panel mode: what the box has, minus its vertical padding. */
function panelHeightBudget(scroll: HTMLElement): number | undefined {
	const style = getComputedStyle(scroll);
	const inner = scroll.clientHeight - styleLength(style, "padding-top") - styleLength(style, "padding-bottom");
	return inner > 0 ? inner : undefined;
}

/** The one place the two modes differ, so a viewer cannot mix half of each. */
const SIZING: Record<
	TerminalViewMode,
	{
		budget(scroll: HTMLElement, extraKeysHeight: number): number | undefined;
		/** The largest font the mode allows; the panel keeps the default so the box cannot grow. */
		maxFont: number;
		/** Whether a height change refits; in page mode the height follows the font instead. */
		refitOnHeight: boolean;
		root: string;
		screen: string;
		bar: string;
	}
> = {
	page: {
		budget: pageHeightBudget,
		maxFont: MAX_FONT_SIZE,
		refitOnHeight: false,
		root: "grid min-w-0 gap-2",
		screen: "",
		bar: "",
	},
	panel: {
		budget: (scroll) => panelHeightBudget(scroll),
		maxFont: BASE_FONT_SIZE,
		refitOnHeight: true,
		root: "flex min-h-0 min-w-0 flex-1 flex-col gap-2",
		screen: "min-h-0 flex-1",
		bar: "shrink-0",
	},
};

/** The same-origin attach URL; the session cookie authenticates it, as it does the REST routes. */
function attachUrl(id: string): string {
	const scheme = window.location.protocol === "https:" ? "wss" : "ws";
	return `${scheme}://${window.location.host}/api/ptys/${encodeURIComponent(id)}/attach`;
}

/** One cell of the grid, from the `.xterm-screen` box the renderer sized for `cols × rows`. */
export function measureCell(term: Terminal): CellMetrics | undefined {
	const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
	if (screen === null || screen === undefined) return undefined;
	const rect = screen.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0 || term.cols <= 0 || term.rows <= 0) return undefined;
	return { width: rect.width / term.cols, height: rect.height / term.rows };
}

/**
 * One cell at exactly `fontSize`. A different size is set only for the synchronous read and restored
 * before this function returns: the browser never paints the intermediate font, and the renderer's
 * device-pixel-rounded cell metrics are measured where they matter instead of scaled from another
 * size.
 */
export function measureCellAt(term: Terminal, fontSize: number): CellMetrics | undefined {
	const previous = term.options.fontSize ?? BASE_FONT_SIZE;
	if (Math.abs(previous - fontSize) < 0.05) return measureCell(term);
	term.options.fontSize = fontSize;
	const cell = measureCell(term);
	term.options.fontSize = previous;
	return cell;
}

/**
 * The top of `element`'s layout box as if its scrolling ancestors were at the start: a client rect is
 * relative to the viewport, so the scroll offsets above the box are added back. The height budget
 * reads the terminal box this way, so scrolling the page cannot change it.
 */
export function unscrolledTop(element: HTMLElement): number {
	let offset = 0;
	for (let ancestor = element.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
		offset += ancestor.scrollTop;
	}
	return element.getBoundingClientRect().top + offset;
}

/**
 * The xterm.js side of one terminal (doc/design/webui.md "Terminals page"): a WebSocket attachment
 * whose binary frames are terminal bytes in both directions and whose text frames are the snapshot,
 * the state changes and the end of the process.
 *
 * The terminal keeps its own rows and columns. The viewer scales its font so the full grid fits: the
 * available width picks the font, and the height budget (the layout viewport minus everything above
 * the box in the unscrolled layout, the extra-keys bar and the viewer box's own padding and border)
 * only caps it, so a soft keyboard cannot make the text jump and the last rows stay visible without
 * scrolling. xterm sizes its element to the grid at that font, so the box is exactly the grid plus its
 * padding and border; the page scrolls when that does not fit.
 * When one dimension has room left over the grid is centered horizontally and stays at the top; at the
 * minimum font the area scrolls instead of cropping. "Fit to window" proposes the grid the area would
 * hold at the default font, measured at exactly that font and keeping the default 80:24 shape, and
 * only that explicit resize changes the terminal's size. Opening the page, returning to it and
 * re-attaching focus the terminal, so keys go to the shell immediately. Only the wheel is forwarded
 * from the mouse, because several people share the terminal (see `user-input.ts`).
 */
export function TerminalView({
	terminal,
	mode,
	ref,
	onState,
	onExited,
	onClosed,
	onError,
}: TerminalViewProps & { ref?: Ref<TerminalViewHandle> }) {
	const sizing = SIZING[mode];
	const scrollRef = useRef<HTMLDivElement>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const extraKeysRef = useRef<HTMLDivElement>(null);
	const terminalRef = useRef<Terminal | undefined>(undefined);
	const fitFontRef = useRef<(() => void) | undefined>(undefined);
	const fillViewerRef = useRef<(() => TerminalDimensions | undefined) | undefined>(undefined);
	const fitToWindowRef = useRef<(() => TerminalDimensions | undefined) | undefined>(undefined);
	const sticky = useMemo(() => new StickyModifiers(), []);
	const [reconnecting, setReconnecting] = useState(false);
	const [connectionLost, setConnectionLost] = useState(false);
	// The callbacks change every render; the socket effect must not restart for them.
	const callbacks = useRef({ onState, onExited, onClosed, onError });
	callbacks.current = { onState, onExited, onClosed, onError };
	// The setup effect uses the size current when it starts; later sizes come from the effect below.
	const initialSize = terminal.size ?? { rows: 24, cols: 80 };
	const setupSize = useRef(initialSize);
	setupSize.current = initialSize;

	useImperativeHandle(
		ref,
		() => ({
			fitToWindow() {
				return fitToWindowRef.current?.();
			},
			fillViewer() {
				return fillViewerRef.current?.();
			},
		}),
		[],
	);

	useEffect(() => {
		const container = containerRef.current;
		const scroll = scrollRef.current;
		if (container === null || scroll === null) return;
		const term = new Terminal({
			cursorBlink: true,
			fontFamily: TERMINAL_FONT_FAMILY,
			fontSize: BASE_FONT_SIZE,
			lineHeight: TERMINAL_LINE_HEIGHT,
			scrollback: 5_000,
			theme: {
				background: "#0b0e14",
				foreground: "#d6dde7",
				cursor: "#d6dde7",
				selectionBackground: "#334155",
			},
		});
		term.open(container);
		term.resize(setupSize.current.cols, setupSize.current.rows);
		terminalRef.current = term;

		/** The scroll area's inner width, without its padding; the width always decides the font. */
		const contentWidth = (): number | undefined => {
			const style = getComputedStyle(scroll);
			const width = scroll.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
			return width > 0 ? width : undefined;
		};

		/**
		 * The height a full grid may use. The layout viewport (`window.innerHeight`) is the one that does
		 * not shrink with a soft keyboard or a sliding URL bar. The box's top is read as if its scrolling
		 * ancestors were at the start, so everything the page puts above it (top bar, back link, heading,
		 * actions, meta line) comes out of the budget and scrolling the page does not change it. The
		 * extra-keys bar and the scroll area's vertical padding and border come out too.
		 */
		const heightBudget = (): number | undefined =>
			sizing.budget(scroll, extraKeysRef.current?.getBoundingClientRect().height ?? 0);

		/**
		 * Sizes the font so the full `rows × cols` grid fits: the width picks it and the height budget
		 * only caps it. xterm sizes its element to the grid, so the observers below watch the width alone;
		 * the fit measures again after applying the font and corrects device-pixel rounding once.
		 */
		const fitFont = () => {
			const width = contentWidth();
			const budget = heightBudget();
			if (width === undefined || budget === undefined) return;
			const current = term.options.fontSize ?? BASE_FONT_SIZE;
			fitCellFont(
				width,
				budget,
				term.cols,
				term.rows,
				current,
				{
					measure: () => measureCell(term),
					applyFont: (fontSize) => {
						term.options.fontSize = fontSize;
					},
				},
				sizing.maxFont,
			);
		};
		fitFontRef.current = fitFont;

		/**
		 * Measures one cell at exactly the default font and proposes the grid the width and the height
		 * budget, which already leaves out the box's padding and border, would hold there in the default
		 * 80:24 shape. It never applies the grid: the page sends it through the explicit resize route and
		 * every viewer adopts the server's answer.
		 */
		const fitToWindow = (): TerminalDimensions | undefined => {
			const area = contentWidth();
			const budget = heightBudget();
			if (area === undefined || budget === undefined) return undefined;
			const cell = measureCellAt(term, BASE_FONT_SIZE);
			if (cell === undefined) return undefined;
			return fitGrid({ width: area, height: budget }, cell);
		};
		fitToWindowRef.current = fitToWindow;

		/**
		 * The grid the panel's own area holds at the default font: its columns and rows come from its
		 * width and height, so a narrow dock does not get a 80:24 grid with tiny text.
		 */
		const fillViewer = (): TerminalDimensions | undefined => {
			const width = contentWidth();
			const budget = heightBudget();
			if (width === undefined || budget === undefined) return undefined;
			const cell = measureCellAt(term, BASE_FONT_SIZE);
			if (cell === undefined) return undefined;
			return fillGrid({ width, height: budget }, cell);
		};
		fillViewerRef.current = fillViewer;

		// Only a width or a layout-viewport height change refits: the area's height now follows the
		// font, and a visual-viewport change must not touch the text. A rotation changes both.
		let lastWidth = -1;
		let lastHeight = -1;
		let lastViewportHeight = window.innerHeight;
		const resizeObserver = new ResizeObserver(() => {
			const width = scroll.clientWidth;
			const height = sizing.refitOnHeight ? scroll.clientHeight : 0;
			if (Math.abs(width - lastWidth) < 1 && Math.abs(height - lastHeight) < 1) return;
			lastWidth = width;
			lastHeight = height;
			fitFont();
		});
		resizeObserver.observe(scroll);
		const onWindowResize = () => {
			if (
				window.innerHeight === lastViewportHeight &&
				Math.abs(scroll.clientWidth - lastWidth) < 1 &&
				(!sizing.refitOnHeight || Math.abs(scroll.clientHeight - lastHeight) < 1)
			) {
				return;
			}
			lastViewportHeight = window.innerHeight;
			lastWidth = scroll.clientWidth;
			lastHeight = sizing.refitOnHeight ? scroll.clientHeight : 0;
			fitFont();
		};
		window.addEventListener("resize", onWindowResize);

		const focus = () => term.focus();
		window.addEventListener("focus", focus);
		const onVisibility = () => {
			if (!document.hidden) term.focus();
		};
		document.addEventListener("visibilitychange", onVisibility);
		const firstFrame = requestAnimationFrame(() => {
			fitFont();
			term.focus();
		});

		let disposed = false;
		let stopped = false;
		let socket: WebSocket | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let attempts = 0;

		const clearRetry = () => {
			if (retry !== undefined) {
				clearTimeout(retry);
				retry = undefined;
			}
		};

		const applyState = (frame: Extract<PtyAttachServerFrame, { type: "state" }>) => {
			if (term.cols !== frame.cols || term.rows !== frame.rows) {
				term.resize(frame.cols, frame.rows);
				fitFont();
			}
			callbacks.current.onState?.({
				rows: frame.rows,
				cols: frame.cols,
				state: frame.state,
				title: frame.title,
				viewers: frame.viewers,
			});
		};

		const handleText = (text: string) => {
			let frame: PtyAttachServerFrame | AttachErrorFrame;
			try {
				frame = JSON.parse(text) as PtyAttachServerFrame | AttachErrorFrame;
			} catch {
				return;
			}
			switch (frame.type) {
				case "snapshot":
					// Each attachment begins with the current screen, so start from a clean one.
					term.reset();
					if (term.cols !== frame.cols || term.rows !== frame.rows) term.resize(frame.cols, frame.rows);
					term.write(frame.data);
					fitFont();
					callbacks.current.onState?.({ rows: frame.rows, cols: frame.cols, state: "running" });
					break;
				case "state":
					applyState(frame);
					break;
				case "exited":
					stopped = true;
					clearRetry();
					callbacks.current.onExited?.(frame.exitCode, frame.reason);
					break;
				case "closed":
					stopped = true;
					clearRetry();
					callbacks.current.onClosed?.(frame.reason);
					break;
				case "error":
					callbacks.current.onError?.(frame.message);
					break;
			}
		};

		const connect = () => {
			if (disposed) return;
			const ws = new WebSocket(attachUrl(terminal.id));
			ws.binaryType = "arraybuffer";
			socket = ws;
			ws.onopen = () => {
				attempts = 0;
				setReconnecting(false);
				setConnectionLost(false);
				term.focus();
			};
			ws.onmessage = (event: MessageEvent<string | ArrayBuffer | Blob>) => {
				const data = event.data;
				if (typeof data === "string") {
					handleText(data);
					return;
				}
				if (data instanceof ArrayBuffer) {
					term.write(new Uint8Array(data));
					return;
				}
				if (data instanceof Blob) {
					void data.arrayBuffer().then((buffer) => {
						if (!disposed) term.write(new Uint8Array(buffer));
					});
				}
			};
			ws.onclose = () => {
				if (disposed || stopped) return;
				if (attempts >= MAX_RECONNECT_ATTEMPTS) {
					setConnectionLost(true);
					return;
				}
				attempts += 1;
				setReconnecting(true);
				retry = setTimeout(connect, 500 * attempts);
			};
		};

		// Only user input is the program's input: xterm.js also emits its own replies to terminal
		// queries through `onData`, and every attached browser would otherwise answer them. The
		// sticky modifiers transform soft-keyboard text; mouse clicks never reach the shared shell.
		const input = forwardUserInput(
			term,
			(bytes) => {
				if (socket?.readyState === WebSocket.OPEN) socket.send(bytes);
			},
			{ sticky },
		);
		const touchScroll = attachTouchScroll(container, term, {
			getLineHeight: () => measureCell(term)?.height,
		});
		connect();

		return () => {
			disposed = true;
			clearRetry();
			cancelAnimationFrame(firstFrame);
			resizeObserver.disconnect();
			window.removeEventListener("resize", onWindowResize);
			window.removeEventListener("focus", focus);
			document.removeEventListener("visibilitychange", onVisibility);
			touchScroll.dispose();
			input.dispose();
			socket?.close();
			term.dispose();
			terminalRef.current = undefined;
			fitFontRef.current = undefined;
			fitToWindowRef.current = undefined;
		};
		// One terminal per effect; a new id builds a new emulator and attachment.
	}, [terminal.id, sticky, sizing]);

	// The server's answer to an explicit resize (and every viewer's state frame) changes the grid.
	const sizeCols = terminal.size?.cols;
	const sizeRows = terminal.size?.rows;
	useEffect(() => {
		const term = terminalRef.current;
		if (term === undefined || sizeCols === undefined || sizeRows === undefined) return;
		if (term.cols !== sizeCols || term.rows !== sizeRows) {
			term.resize(sizeCols, sizeRows);
		}
		fitFontRef.current?.();
	}, [sizeCols, sizeRows]);

	return (
		<div className={cn(sizing.root)} data-testid="terminal-view" data-mode={mode}>
			{reconnecting && (
				<p role="status" className="text-xs text-warn">
					<Trans>Reconnecting to the terminal…</Trans>
				</p>
			)}
			{connectionLost && (
				<p role="alert" className="text-sm text-danger">
					<Trans>The connection to the terminal was lost.</Trans>
				</p>
			)}
			<div
				ref={scrollRef}
				data-testid="terminal-screen"
				className={cn("w-full max-w-full min-w-0 overflow-auto rounded-lg border bg-[#0b0e14] p-2", sizing.screen)}
			>
				{/* The outer box is never narrower than the area, so the inner one centers instead of
				    shifting a too-wide grid past the left, unreachable edge of the scroll area. */}
				<div className="w-max min-w-full">
					<div ref={containerRef} className="mx-auto w-max" />
				</div>
			</div>
			{/* The bar keeps its height while the screen takes the rest, so a fitted grid cannot cover it. */}
			<div className={sizing.bar === "" ? undefined : sizing.bar}>
				<ExtraKeysBar
					terminalRef={terminalRef}
					sticky={sticky}
					barRef={extraKeysRef}
					hint={
						<p data-testid="terminal-mouse-hint" className="min-w-0 text-xs text-muted-foreground">
							<Trans>Hold Shift while selecting text when a program uses the mouse.</Trans>
						</p>
					}
				/>
			</div>
		</div>
	);
}
