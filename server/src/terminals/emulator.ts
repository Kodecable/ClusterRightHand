/**
 * The headless screen of one terminal (doc/design/pty.md "crhs"): `@xterm/headless` parses the raw
 * output so a joining viewer gets the current screen at once, the agent tools get a text snapshot,
 * and a BEL is seen by the parser (an OSC terminator's BEL therefore never rings it).
 *
 * Alongside the parser the module keeps a bounded, buffer-rendered log of lines that scroll out of
 * the normal screen. Because the log is read from `@xterm/headless`'s own normal buffer, progress
 * bar redraws (`\r`, `ESC[K`, `ESC[A`, …) are digested before reaching `pty_read` and `pty_watch`.
 * While the parser is on the alternate screen (a full-screen program), its output is not logged:
 * the alternate screen is the program's current picture, not output to read back
 * (doc/design/pty.md "Agent tools").
 */

import type { SerializeAddon as SerializeAddonType } from "@xterm/addon-serialize";
import serializeAddon from "@xterm/addon-serialize";
import type { IMarker, Terminal as TerminalType } from "@xterm/headless";
import headless from "@xterm/headless";
import { tailUtf8 } from "../util/text.ts";
import {
	type StyleScanLine,
	type StyleScanResult,
	type StyleScanTarget,
	type StyleSpan,
	scanBufferStyle,
} from "./style.ts";

export type { StyleScanLine, StyleScanResult, StyleScanTarget, StyleSpan };

// Both packages are CommonJS without an exports map: Node's ESM loader cannot see their named
// exports, so they are default-imported (module.exports). A plain import also lets the crhs bundle
// include them; a createRequire call would stay a runtime lookup the image cannot satisfy.
const { SerializeAddon } = serializeAddon;
const { Terminal } = headless;

/** The most archived text (rows rendered by the parser) kept for reads and watches, in characters. */
export const TEXT_LOG_CHARS = 256 * 1024;
/**
 * The most screen text one read returns, in UTF-8 bytes. The bottom of the screen is what matters — the prompt,
 * the newest output — so the text is cut there, never from the bottom (doc/design/pty.md "Agent tools").
 */
export const SCREEN_TEXT_BYTES = 8 * 1024;
/** The most characters of a program-set title kept (doc/design/pty.md "The terminal object"). */
export const TITLE_MAX_CHARS = 256;

/**
 * The title a program set through OSC 0/2 is untrusted text: control characters are removed, runs
 * of whitespace fold into one space, and only the first {@link TITLE_MAX_CHARS} characters stay.
 */
export function sanitizeTerminalTitle(title: string): string {
	let text = "";
	for (const character of title) {
		const code = character.codePointAt(0) ?? 0;
		// C0 controls other than whitespace, DEL, and the C1 controls: stripped, never rendered.
		const control =
			(code >= 0 && code <= 8) ||
			code === 11 ||
			code === 12 ||
			(code >= 14 && code <= 31) ||
			(code >= 127 && code <= 159);
		if (!control) text += character;
	}
	return text.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX_CHARS).trimEnd();
}

/** What `pty_read screen` returns: the visible screen and the cursor within it. */
export interface ScreenSnapshot {
	text: string;
	cursor: { row: number; col: number };
	rows: number;
	cols: number;
}

/**
 * Where a reader stands on the output (doc/design/pty.md "Agent tools"). `archived` is how many rows had
 * scrolled into the archive when it last looked — the top of the normal screen then — and `seen` is the
 * screen part, as logical lines, it was given then. Lines still on the screen can be redrawn (`\r`,
 * `ESC[K`, `ESC[nA`), so a reader stays at the screen's top and the next reading compares against `seen`:
 * unchanged lines are not repeated, a redrawn line comes back in its final form. Logical lines join
 * soft-wrapped rows, so a resize's reflow does not change what a reader sees.
 */
export interface ScreenCursor {
	readonly archived: number;
	readonly seen: readonly string[];
}

/** A reader that has seen nothing: its first reading starts at the terminal's first output. */
export const START_CURSOR: ScreenCursor = { archived: 0, seen: [] };

/** What {@link TerminalScreen.readSince} returns. */
export interface DigestedRead {
	/** The lines new or changed since the cursor, joined by `\n`. */
	text: string;
	/** Where the reader stands after this reading. */
	next: ScreenCursor;
	/** Rows after the cursor already left the bounded archive. */
	lost: boolean;
}

/** One normal-buffer row that scrolled off the screen, as xterm rendered it. */
interface ArchivedRow {
	text: string;
	/** The row continues the previous one (a soft wrap), so no line break precedes it. */
	wrapped: boolean;
}

/**
 * The most rows a single long logical line may hold back from the archive. The archive boundary waits
 * for a logical line to end so a reflow never splits it, but a line longer than this is archived row by
 * row before the parser's own scrollback (1000 rows) drops its top.
 */
const MAX_PENDING_WRAPPED_ROWS = 500;

/**
 * One terminal's screen state. Writes are applied in order; `whenIdle` waits for the parser, so a
 * snapshot taken after a read includes every byte the caller saw.
 */
export class TerminalScreen {
	readonly #terminal: TerminalType;
	readonly #serializer: SerializeAddonType = new SerializeAddon();
	/**
	 * The archive: normal-buffer rows that scrolled off the screen, rendered by xterm, so redraws are
	 * already applied. Rows before `#logHead` were dropped to the {@link TEXT_LOG_CHARS} bound.
	 */
	#log: ArchivedRow[] = [];
	#logHead = 0;
	#logChars = 0;
	/** Rows ever archived: the absolute index of the next archived row. */
	#archivedRows = 0;
	/** Counts normal-screen writes, so a watch skips a check when nothing changed. */
	#normalGen = 0;
	/**
	 * The first normal-buffer row not yet archived. An xterm marker follows its row through scrolling,
	 * scrollback trimming and resize reflow, where a row number computed from `baseY` would drift.
	 */
	#boundary: IMarker | undefined;
	#bell = 0;
	#title = "";
	readonly #bellListeners = new Set<() => void>();
	readonly #dataListeners = new Set<(data: string) => void>();
	readonly #alternateListeners = new Set<(alternate: boolean, screenText: string) => void>();
	readonly #titleListeners = new Set<(title: string) => void>();
	/** Whether the parser is on the alternate screen; kept from the buffer's own change event. */
	#alternate = false;
	/** A buffer switch happened while the current write was being parsed. */
	#bufferChanged = false;
	#writes: Promise<void> = Promise.resolve();
	#disposed = false;

	constructor(rows: number, cols: number) {
		this.#terminal = new Terminal({
			cols,
			rows,
			scrollback: 1000,
			allowProposedApi: true,
			// The terminal's own size is the only size; a viewer adopts it and never changes it by
			// attaching (doc/design/pty.md "The terminal object").
			convertEol: false,
		});
		this.#terminal.onBell(() => {
			this.#bell++;
			for (const listener of this.#bellListeners) listener();
		});
		// A program's OSC 0/2 title is untrusted text; it is kept sanitized and never replaces a
		// trusted label (doc/design/pty.md "The terminal object").
		this.#terminal.onTitleChange((title) => {
			const clean = sanitizeTerminalTitle(title);
			if (clean === this.#title) return;
			this.#title = clean;
			for (const listener of this.#titleListeners) listener(clean);
		});
		// The parser's answers to terminal queries (cursor position reports, device attributes, …)
		// are the terminal's input (doc/design/pty.md "crhs"). crhs is the single responder: a viewer
		// forwards only user input.
		this.#terminal.onData((data) => {
			for (const listener of this.#dataListeners) listener(data);
		});
		// The alternate screen is the parser's own state, and this is its own change event: no
		// escape sequence is parsed here (doc/design/pty.md "Agent tools").
		this.#terminal.buffer.onBufferChange((buffer) => {
			this.#bufferChanged = true;
			const alternate = buffer.type === "alternate";
			if (alternate === this.#alternate) return;
			this.#alternate = alternate;
			const text = this.screenTextNow();
			for (const listener of this.#alternateListeners) listener(alternate, text);
		});
		this.#terminal.loadAddon(this.#serializer);
		this.#boundary = this.#terminal.registerMarker(0);
		// Fires synchronously for each scrolled line, so a burst longer than the parser's scrollback is
		// archived row by row before its top is trimmed.
		this.#terminal.onScroll(() => {
			if (this.#terminal.buffer.active.type === "normal") this.#archive();
		});
	}

	get terminal(): TerminalType {
		return this.#terminal;
	}

	/**
	 * Feeds raw output to the parser. Reads come from the parser's normal buffer, so a full-screen
	 * program's drawing on the alternate screen never reaches them; a write that enters or leaves the
	 * alternate screen does not count as a normal-screen change.
	 */
	write(data: Uint8Array): void {
		if (this.#disposed) return;
		this.#writes = this.#writes.then(
			() =>
				new Promise<void>((resolve) => {
					if (this.#disposed) return resolve();
					const wasAlternate = this.#alternate;
					this.#bufferChanged = false;
					this.#terminal.write(data, () => {
						if (!wasAlternate && !this.#alternate && !this.#bufferChanged) {
							this.#archive();
							this.#normalGen++;
						}
						resolve();
					});
				}),
		);
	}

	/** Resolves once every write issued so far has been parsed. */
	async whenIdle(): Promise<void> {
		await this.#writes;
	}

	/** The parser's BEL count; a BEL that ends an OSC sequence does not increase it. */
	get bellCount(): number {
		return this.#bell;
	}

	/** Calls `listener` on every BEL the parser sees on its own. */
	onBell(listener: () => void): () => void {
		this.#bellListeners.add(listener);
		return () => this.#bellListeners.delete(listener);
	}

	/** Calls `listener` with every answer the parser emits to a terminal query, in parse order. */
	onData(listener: (data: string) => void): () => void {
		this.#dataListeners.add(listener);
		return () => this.#dataListeners.delete(listener);
	}

	/** The program's current title, already sanitized; empty until it sets one. */
	get title(): string {
		return this.#title;
	}

	/** Calls `listener` when the program sets a different OSC 0/2 title. */
	onTitleChange(listener: (title: string) => void): () => void {
		this.#titleListeners.add(listener);
		return () => this.#titleListeners.delete(listener);
	}

	/** Whether a full-screen program is using the alternate screen right now. */
	get alternate(): boolean {
		return this.#alternate;
	}

	/**
	 * Calls `listener` when the active buffer changes, with the screen text at that moment: the
	 * blank alternate screen on entry, the restored normal screen on return. `pty_watch` checks its
	 * keywords again at each switch.
	 */
	onAlternateChange(listener: (alternate: boolean, screenText: string) => void): () => void {
		this.#alternateListeners.add(listener);
		return () => this.#alternateListeners.delete(listener);
	}

	/**
	 * The visible screen as text right now, without waiting for pending writes. The synchronous
	 * form is for the buffer change event, which fires in the middle of parsing.
	 */
	screenTextNow(): string {
		if (this.#disposed) return "";
		return this.#visibleText();
	}

	/** A cursor that has seen everything written so far, the current screen included. */
	cursorNow(): ScreenCursor {
		return { archived: this.#archivedRows, seen: this.#linesFrom(this.#archivedRows) };
	}

	/** Counts normal-screen writes; unchanged means a watch has nothing new to check. */
	get normalGen(): number {
		return this.#normalGen;
	}

	/**
	 * The output since `cursor`: the logical lines from the cursor's screen top on, archived rows and
	 * then the current normal screen, minus the leading lines equal to what the cursor already saw. A
	 * line redrawn since — a progress bar finishing after a reading — differs and comes back whole.
	 *
	 * With `overlap`, the first changed line, when it only grew, starts `overlap` characters before
	 * where it ended: a watch then sees the new text plus enough to match a keyword split across
	 * writes, without matching a keyword on that line again.
	 */
	readSince(cursor: ScreenCursor, overlap?: number): DigestedRead {
		const logStart = this.#logStart;
		const lost = cursor.archived < logStart;
		const lines = this.#linesFrom(Math.max(cursor.archived, logStart));
		// Lines lost from the archive break the alignment with `seen`: everything left is new.
		const seen = lost ? [] : cursor.seen;
		let same = 0;
		while (same < lines.length && same < seen.length && lines[same] === seen[same]) same++;
		const fresh = lines.slice(same);
		if (overlap !== undefined && fresh.length > 0 && same < seen.length) {
			const before = seen[same] as string;
			const now = fresh[0] as string;
			if (now.startsWith(before)) fresh[0] = now.slice(Math.max(0, before.length - overlap));
		}
		return { text: fresh.join("\n"), next: this.cursorNow(), lost };
	}

	/** The visible screen as text, trailing blank lines removed, cut to {@link SCREEN_TEXT_BYTES} from the bottom. */
	async screen(): Promise<ScreenSnapshot> {
		await this.whenIdle();
		const buffer = this.#terminal.buffer.active;
		const top = buffer.viewportY;
		return {
			text: this.#visibleText(),
			cursor: { row: Math.max(0, buffer.cursorY - top), col: buffer.cursorX },
			rows: this.#terminal.rows,
			cols: this.#terminal.cols,
		};
	}

	/**
	 * Scans 1-based rows or columns of the visible screen immediately without waiting for pending
	 * writes. Callers that already waited for `whenIdle()` can validate bounds and scan atomically.
	 */
	scanStyleNow(targets: readonly StyleScanTarget[]): StyleScanResult {
		return scanBufferStyle(this.#terminal.buffer.active, this.#terminal.rows, this.#terminal.cols, targets);
	}

	/**
	 * Scans 1-based rows or columns of the visible screen after pending writes finish parsing,
	 * merging contiguous cells with the same normalized terminal style into spans.
	 */
	async scanStyle(targets: readonly StyleScanTarget[]): Promise<StyleScanResult> {
		await this.whenIdle();
		return this.scanStyleNow(targets);
	}

	/**
	 * The whole scrollback and current screen serialized as ANSI, for a joining viewer. The terminal
	 * modes are included: a program that enabled application cursor keys must not be read as normal
	 * mode by the joining viewer, whose arrows would otherwise be the wrong sequence.
	 */
	async snapshot(): Promise<string> {
		await this.whenIdle();
		return this.#serializer.serialize({ scrollback: 1000, excludeModes: false, excludeAltBuffer: false });
	}

	/** Applies a size change; the parser keeps its content and reflows it. */
	resize(rows: number, cols: number): void {
		if (this.#disposed) return;
		this.#terminal.resize(cols, rows);
		// A narrower reflow pushes rows into the scrollback without a scroll event: archive them now.
		if (this.#terminal.buffer.active.type === "normal") this.#archive();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#bellListeners.clear();
		this.#dataListeners.clear();
		this.#alternateListeners.clear();
		this.#titleListeners.clear();
		this.#boundary?.dispose();
		this.#boundary = undefined;
		this.#terminal.dispose();
	}

	#visibleText(): string {
		const buffer = this.#terminal.buffer.active;
		const top = buffer.viewportY;
		const lines: string[] = [];
		for (let row = 0; row < this.#terminal.rows; row++) {
			const line = buffer.getLine(top + row);
			lines.push((line?.translateToString(true) ?? "").replace(/\s+$/, ""));
		}
		while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		// The newest rows are the ones worth keeping, so the cut keeps the bottom: the prompt and what just
		// scrolled into view, not the top of a screen nobody reads.
		const kept: string[] = [];
		let bytes = 0;
		for (let index = lines.length - 1; index >= 0; index--) {
			const line = lines[index] as string;
			const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length === 0 ? 0 : 1);
			if (bytes + lineBytes > SCREEN_TEXT_BYTES) {
				if (kept.length === 0) kept.push(tailUtf8(line, SCREEN_TEXT_BYTES));
				break;
			}
			kept.unshift(line);
			bytes += lineBytes;
		}
		return kept.join("\n");
	}

	/** The absolute index of the oldest row still in the archive. */
	get #logStart(): number {
		return this.#archivedRows - (this.#log.length - this.#logHead);
	}

	/** The first normal-buffer row not archived; the screen's top when the marker is gone (a reset). */
	#boundaryRow(): number {
		const marker = this.#boundary;
		if (marker && !marker.isDisposed && marker.line >= 0) return marker.line;
		return this.#terminal.buffer.normal.baseY;
	}

	/** Renders a normal-buffer row; trailing blanks stay when the next row continues it. */
	#rowText(y: number): { text: string; wrapped: boolean } {
		const normal = this.#terminal.buffer.normal;
		const line = normal.getLine(y);
		const nextWrapped = normal.getLine(y + 1)?.isWrapped ?? false;
		return { text: line?.translateToString(!nextWrapped) ?? "", wrapped: line?.isWrapped ?? false };
	}

	/**
	 * The logical lines from absolute archive row `from` on: the archived rows, then the normal screen
	 * from the boundary down to its last non-blank row. Trailing empty lines are dropped.
	 */
	#linesFrom(from: number): string[] {
		let text = "";
		let any = false;
		const append = (row: { text: string; wrapped: boolean }) => {
			if (any && !row.wrapped) text += "\n";
			text += row.text;
			any = true;
		};
		// Archived rows are numbered consecutively, so the cursor's row is found by subtraction.
		for (let index = this.#logHead + Math.max(0, from - this.#logStart); index < this.#log.length; index++) {
			append(this.#log[index] as ArchivedRow);
		}
		const normal = this.#terminal.buffer.normal;
		const top = this.#boundaryRow();
		let bottom = normal.length - 1;
		while (bottom >= top && (normal.getLine(bottom)?.translateToString(true) ?? "") === "") bottom--;
		for (let y = top; y <= bottom; y++) append(this.#rowText(y));
		if (!any) return [];
		const lines = text.split("\n");
		while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return lines;
	}

	/**
	 * Moves the rows that scrolled off the normal screen into the archive and the boundary after them.
	 * The boundary stops at the start of a logical line, so a soft-wrapped line is never split between
	 * the archive and the screen, where a later reflow would render it differently on each side.
	 */
	#archive(): void {
		const normal = this.#terminal.buffer.normal;
		const marker = this.#boundary;
		const valid = marker !== undefined && !marker.isDisposed && marker.line >= 0;
		const from = this.#boundaryRow();
		let to = normal.baseY;
		while (to > from && to - from < MAX_PENDING_WRAPPED_ROWS && (normal.getLine(to)?.isWrapped ?? false)) to--;
		if (to <= from && valid) return;
		for (let y = from; y < to; y++) {
			const row = this.#rowText(y);
			this.#log.push(row);
			this.#archivedRows++;
			this.#logChars += row.text.length + (row.wrapped ? 0 : 1);
		}
		while (this.#logChars > TEXT_LOG_CHARS && this.#logHead < this.#log.length) {
			const dropped = this.#log[this.#logHead++] as ArchivedRow;
			this.#logChars -= dropped.text.length + (dropped.wrapped ? 0 : 1);
		}
		// Dropped rows are compacted away in bulk, not shifted one at a time.
		if (this.#logHead > 4096 && this.#logHead * 2 > this.#log.length) {
			this.#log = this.#log.slice(this.#logHead);
			this.#logHead = 0;
		}
		marker?.dispose();
		// A marker is placed relative to the cursor's absolute row.
		this.#boundary = this.#terminal.registerMarker(Math.max(to, 0) - (normal.baseY + normal.cursorY));
	}
}
