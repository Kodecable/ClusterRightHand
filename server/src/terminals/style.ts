/**
 * Terminal cell style resolution and row/column span scanning for `pty_scan_style`
 * (doc/design/pty.md "Agent tools").
 *
 * Colors follow what the terminal set: standard 16 palette colors become readable names, 256-color
 * palette entries (16-255) and truecolor RGB become `#rrggbb`, and SGR 7 (`inverse`) is resolved up
 * front by swapping foreground and background (keeping `default-fg` / `default-bg` distinct so
 * inverse-default highlights survive). Blank cells strip foreground color and text styles except
 * `underline` and `strikethrough`, while preserving background color.
 */

import type { IBuffer, IBufferCell } from "@xterm/headless";

/** One row or column to scan with `pty_scan_style`, 1-based on the visible screen. */
export type StyleScanTarget = { axis: "row"; index: number } | { axis: "col"; index: number };

/** A contiguous run of cells with identical normalized terminal style along a scanned row or column. */
export interface StyleSpan {
	/** 1-based inclusive start position along the scanned axis (column for a row, row for a col). */
	start: number;
	/** 1-based inclusive end position along the scanned axis. */
	end: number;
	/** Characters in this span (incomplete wide-character continuations replaced with a space). */
	text: string;
	/** Resolved foreground color; omitted when default or cleared on blank cells. */
	fg?: string;
	/** Resolved background color; omitted when default. */
	bg?: string;
	/** Active text styles after blank-cell normalization. */
	styles: readonly string[];
}

/** One scanned row or column from `pty_scan_style`. */
export interface StyleScanLine {
	axis: "row" | "col";
	/** 1-based row or column index. */
	index: number;
	spans: StyleSpan[];
}

/** What {@link scanBufferStyle} returns for the visible screen. */
export interface StyleScanResult {
	rows: number;
	cols: number;
	lines: StyleScanLine[];
}

const ANSI_16_COLORS: readonly string[] = [
	"black",
	"red",
	"green",
	"yellow",
	"blue",
	"magenta",
	"cyan",
	"white",
	"bright-black",
	"bright-red",
	"bright-green",
	"bright-yellow",
	"bright-blue",
	"bright-magenta",
	"bright-cyan",
	"bright-white",
];

const CUBE_LEVELS: readonly number[] = [0, 95, 135, 175, 215, 255];

function formatRgb(r: number, g: number, b: number): string {
	const hex = (value: number) => (value & 0xff).toString(16).padStart(2, "0");
	return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function rgbIntHex(value: number): string {
	return formatRgb((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
}

function paletteColor(index: number): string {
	if (index >= 0 && index < 16) return ANSI_16_COLORS[index] as string;
	if (index >= 16 && index <= 231) {
		const offset = index - 16;
		const r = CUBE_LEVELS[Math.floor(offset / 36)] as number;
		const g = CUBE_LEVELS[Math.floor((offset % 36) / 6)] as number;
		const b = CUBE_LEVELS[offset % 6] as number;
		return formatRgb(r, g, b);
	}
	if (index >= 232 && index <= 255) {
		const gray = 8 + (index - 232) * 10;
		return formatRgb(gray, gray, gray);
	}
	return "#000000";
}

interface NormalizedStyle {
	readonly fg?: string;
	readonly bg?: string;
	readonly styles: readonly string[];
	readonly key: string;
}

function styleKey(fg: string | undefined, bg: string | undefined, styles: readonly string[]): string {
	return `${fg ?? ""}|${bg ?? ""}|${styles.join(",")}`;
}

function isDefaultStyle(style: { fg?: string; bg?: string; styles: readonly string[] }): boolean {
	return style.fg === undefined && style.bg === undefined && style.styles.length === 0;
}

const DEFAULT_STYLE: NormalizedStyle = Object.freeze({
	styles: Object.freeze([]),
	key: styleKey(undefined, undefined, []),
});

function resolveCellStyle(cell: IBufferCell | undefined, blank: boolean): NormalizedStyle {
	if (!cell) return DEFAULT_STYLE;
	const rawFg = cell.isFgDefault()
		? "default-fg"
		: cell.isFgRGB()
			? rgbIntHex(cell.getFgColor())
			: paletteColor(cell.getFgColor());
	const rawBg = cell.isBgDefault()
		? "default-bg"
		: cell.isBgRGB()
			? rgbIntHex(cell.getBgColor())
			: paletteColor(cell.getBgColor());

	// Resolve SGR 7 (inverse) up front: swapping default-fg and default-bg keeps inverse-default highlights visible.
	const inverse = cell.isInverse() !== 0;
	const swappedFg = inverse ? rawBg : rawFg;
	const swappedBg = inverse ? rawFg : rawBg;

	const bg = swappedBg === "default-bg" ? undefined : swappedBg;
	const fg = blank || swappedFg === "default-fg" ? undefined : swappedFg;

	const styles: string[] = [];
	if (blank) {
		// On blank cells, foreground and text styles are stripped except underline and strikethrough.
		if (cell.isUnderline() !== 0) styles.push("underline");
		if (cell.isStrikethrough() !== 0) styles.push("strikethrough");
	} else {
		if (cell.isBold() !== 0) styles.push("bold");
		if (cell.isDim() !== 0) styles.push("dim");
		if (cell.isItalic() !== 0) styles.push("italic");
		if (cell.isUnderline() !== 0) styles.push("underline");
		if (cell.isBlink() !== 0) styles.push("blink");
		if (cell.isInvisible() !== 0) styles.push("invisible");
		if (cell.isStrikethrough() !== 0) styles.push("strikethrough");
		if (cell.isOverline() !== 0) styles.push("overline");
	}

	if (isDefaultStyle({ ...(fg === undefined ? {} : { fg }), ...(bg === undefined ? {} : { bg }), styles })) {
		return DEFAULT_STYLE;
	}
	return {
		...(fg === undefined ? {} : { fg }),
		...(bg === undefined ? {} : { bg }),
		styles,
		key: styleKey(fg, bg, styles),
	};
}

interface ScannedCell {
	start: number;
	end: number;
	text: string;
	blank: boolean;
	style: NormalizedStyle;
}

function readCellText(cell: IBufferCell | undefined, replaceWithSpace = false): { text: string; blank: boolean } {
	if (replaceWithSpace) return { text: " ", blank: true };
	const raw = cell?.getChars() ?? "";
	const text = raw === "" ? " " : raw;
	return { text, blank: text.trim() === "" };
}

function mergeScannedCells(cells: ScannedCell[]): StyleSpan[] {
	// Trim trailing default-style blank cells before merging so ordinary text lines drop trailing padding.
	let end = cells.length;
	while (end > 0) {
		const last = cells[end - 1] as ScannedCell;
		if (last.blank && isDefaultStyle(last.style)) {
			end--;
		} else {
			break;
		}
	}

	const spans: StyleSpan[] = [];
	let prevKey: string | undefined;
	for (let i = 0; i < end; i++) {
		const entry = cells[i] as ScannedCell;
		const prev = spans[spans.length - 1];
		if (prev !== undefined && prev.end + 1 === entry.start && prevKey === entry.style.key) {
			prev.end = entry.end;
			prev.text += entry.text;
			continue;
		}
		spans.push({
			start: entry.start,
			end: entry.end,
			text: entry.text,
			...(entry.style.fg === undefined ? {} : { fg: entry.style.fg }),
			...(entry.style.bg === undefined ? {} : { bg: entry.style.bg }),
			styles: [...entry.style.styles],
		});
		prevKey = entry.style.key;
	}
	return spans;
}

/**
 * Scans 1-based rows or columns of the visible screen on `buffer` and returns merged style spans.
 */
export function scanBufferStyle(
	buffer: IBuffer,
	rows: number,
	cols: number,
	targets: readonly StyleScanTarget[],
): StyleScanResult {
	const top = buffer.viewportY;
	const cellBuf = buffer.getNullCell();
	const leftBuf = buffer.getNullCell();

	const lines: StyleScanLine[] = targets.map((target) => {
		const cells: ScannedCell[] = [];
		if (target.axis === "row") {
			const line = buffer.getLine(top + target.index - 1);
			for (let col = 0; col < cols; col++) {
				const cell = line?.getCell(col, cellBuf);
				const width = cell?.getWidth() ?? 1;
				if (width === 0) continue;
				const truncatedWide = width === 2 && col + 1 >= cols;
				const { text, blank } = readCellText(cell, truncatedWide);
				cells.push({
					start: col + 1,
					end: Math.min(cols, col + width),
					text,
					blank,
					style: resolveCellStyle(cell, blank),
				});
			}
		} else {
			const col = target.index - 1;
			for (let row = 0; row < rows; row++) {
				const line = buffer.getLine(top + row);
				const cell = line?.getCell(col, cellBuf);
				const width = cell?.getWidth() ?? 1;
				const continuation = width === 0;
				// Continuation half of a wide character: replace with a space and inherit the primary cell's style.
				const styleCell = continuation && col > 0 ? (line?.getCell(col - 1, leftBuf) ?? cell) : cell;
				const { text, blank } = readCellText(cell, continuation);
				cells.push({
					start: row + 1,
					end: row + 1,
					text,
					blank,
					style: resolveCellStyle(styleCell, blank),
				});
			}
		}
		return { axis: target.axis, index: target.index, spans: mergeScannedCells(cells) };
	});

	return { rows, cols, lines };
}
