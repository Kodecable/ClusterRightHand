/**
 * The headless terminal screen's own contract (doc/design/pty.md "crhs", "Agent tools"): the OSC title
 * the program sets (sanitized, untrusted), the modes ajoining viewer's snapshot must keep, and the
 * named keys whose bytes depend on the terminal's application-cursor-keys mode.
 */
import { describe, expect, it } from "vitest";
import { SCREEN_TEXT_BYTES, START_CURSOR, sanitizeTerminalTitle, TerminalScreen } from "../src/terminals/emulator.ts";
import { keysToBytes } from "../src/terminals/tools.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function write(screen: TerminalScreen, text: string): Promise<void> {
	screen.write(encoder.encode(text));
	await screen.whenIdle();
}

describe("TerminalScreen", () => {
	it("keeps the program's OSC title sanitized: no control characters, folded whitespace, at most 256", async () => {
		expect(sanitizeTerminalTitle("\u0001Build\u0002  log\n\t ready  ")).toBe("Build log ready");
		expect(sanitizeTerminalTitle("x".repeat(300))).toHaveLength(256);

		const screen = new TerminalScreen(24, 80);
		const seen: string[] = [];
		screen.onTitleChange((title) => seen.push(title));
		await write(screen, "\u001b]0;  Build   log ready  \u0007");

		expect(seen).toEqual(["Build log ready"]);
		expect(screen.title).toBe("Build log ready");

		await write(screen, `\u001b]2;${"x".repeat(300)}\u0007`);
		expect(screen.title).toHaveLength(256);
		expect(screen.title).toBe("x".repeat(256));
		screen.dispose();
	});

	it("keeps the bottom of a tall screen, cut to 8 KiB", async () => {
		// A terminal 1000 columns wide and 40 rows holds far more than 8 KiB; the prompt is at the bottom.
		const screen = new TerminalScreen(40, 1000);
		for (let row = 1; row <= 30; row++) await write(screen, `ROW-${row}-${"x".repeat(900)}\r\n`);
		await write(screen, "FINAL-PROMPT$ ");
		const snapshot = await screen.screen();
		expect(Buffer.byteLength(snapshot.text, "utf8")).toBeLessThanOrEqual(SCREEN_TEXT_BYTES);
		expect(snapshot.text).toContain("FINAL-PROMPT$");
		expect(snapshot.text).not.toContain("ROW-1-");
		screen.dispose();
	});

	it("keeps application cursor keys in a joining viewer's snapshot", async () => {
		const screen = new TerminalScreen(24, 80);
		await write(screen, "prompt$ \u001b[?1h");
		const snapshot = await screen.snapshot();
		expect(snapshot).toContain("\u001b[?1h");
		screen.dispose();
	});

	it("digests single-line and multi-line progress bar redraws via the headless buffer", async () => {
		const screen = new TerminalScreen(10, 80);
		const start = START_CURSOR;

		// Single-line progress bar using CR and erase-line.
		await write(screen, "Downloading 10%\r\u001b[2KDownloading 50%\r\u001b[2KDownloading 100%\r\nDone\r\n");
		const first = screen.readSince(start);
		expect(first.text).toBe("Downloading 100%\nDone");
		expect(first.text).not.toContain("10%");
		expect(first.text).not.toContain("50%");

		// Multi-line progress bar using CUU (cursor up) + EL, then scrolled off into scrollback.
		await write(screen, "step A: 10%\r\nstep B: 20%\r\n\u001b[2A\r\u001b[2Kstep A: 100%\r\n\u001b[2Kstep B: 100%\r\n");
		// Push those lines into scrollback (> 10 rows).
		for (let i = 0; i < 12; i++) await write(screen, `tail-${i}\r\n`);

		const second = screen.readSince(first.next);
		expect(second.text).toContain("step A: 100%\nstep B: 100%");
		expect(second.text).not.toContain("10%");
		expect(second.text).not.toContain("20%");
		expect(second.text).toContain("tail-11");
		screen.dispose();
	});

	it("preserves soft-wrapped lines and >1000-line bursts in the scrollback archive", async () => {
		const screen = new TerminalScreen(5, 20);
		const start = START_CURSOR;
		const longLine = "A".repeat(45); // wraps across 3 rows of 20 cols
		const burst = Array.from({ length: 1200 }, (_, i) => `L-${i}`).join("\r\n");
		await write(screen, `${longLine}\r\n${burst}\r\n`);

		const result = screen.readSince(start);
		expect(result.lost).toBe(false);
		expect(result.text).toContain(longLine);
		expect(result.text).toContain("L-0");
		expect(result.text).toContain("L-1199");
		screen.dispose();
	});

	it("returns a multi-line progress bar's final values after a read in the middle of it", async () => {
		const screen = new TerminalScreen(5, 40);
		await write(screen, "A: 10%\r\nB: 10%\r\n");
		const first = screen.readSince(START_CURSOR);
		expect(first.text).toBe("A: 10%\nB: 10%");
		// The bar is redrawn in place after the reading, then scrolls off the screen.
		await write(screen, "\u001b[2A\r\u001b[2KA: 100%\r\n\u001b[2KB: 100%\r\n");
		for (let i = 0; i < 8; i++) await write(screen, `t${i}\r\n`);
		const second = screen.readSince(first.next);
		expect(second.text).toBe("A: 100%\nB: 100%\nt0\nt1\nt2\nt3\nt4\nt5\nt6\nt7");
		// Nothing changed since: nothing is repeated.
		expect(screen.readSince(second.next).text).toBe("");
		screen.dispose();
	});

	it("does not repeat output after a resize reflows it", async () => {
		const screen = new TerminalScreen(5, 40);
		for (let i = 0; i < 10; i++) await write(screen, `line-${i} ${"x".repeat(20)}\r\n`);
		const first = screen.readSince(START_CURSOR);
		expect(first.text.split("\n")).toHaveLength(10);
		screen.resize(5, 15);
		await write(screen, "after-narrow\r\n");
		const narrow = screen.readSince(first.next);
		expect(narrow.text).toBe("after-narrow");
		screen.resize(5, 80);
		await write(screen, "after-wide\r\n");
		const wide = screen.readSince(narrow.next);
		expect(wide.text).toBe("after-wide");
		// Everything from the start, read once, has each line exactly once and unwrapped.
		const all = screen.readSince(START_CURSOR).text.split("\n");
		expect(all).toEqual([
			...Array.from({ length: 10 }, (_, i) => `line-${i} ${"x".repeat(20)}`),
			"after-narrow",
			"after-wide",
		]);
		screen.dispose();
	});
});

describe("keysToBytes", () => {
	it("uses the normal cursor sequences in normal mode", () => {
		expect(decoder.decode(keysToBytes(["Up", "Down", "Left", "Right", "Home", "End"]))).toBe(
			"\u001b[A\u001b[B\u001b[D\u001b[C\u001b[H\u001b[F",
		);
	});

	it("uses SS3 cursor and Home/End sequences in application cursor keys mode", () => {
		expect(decoder.decode(keysToBytes(["Up", "Down", "Left", "Right", "Home", "End"], true))).toBe(
			"\u001bOA\u001bOB\u001bOD\u001bOC\u001bOH\u001bOF",
		);
		// Other keys are unchanged by the mode.
		expect(decoder.decode(keysToBytes(["Enter", "PageUp", "ctrl-c"], true))).toBe("\r\u001b[5~\u0003");
	});
});
