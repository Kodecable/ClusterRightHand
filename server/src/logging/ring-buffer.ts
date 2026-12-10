export const LOG_BUFFER_MAX_LINES = 1024;
export const LOG_BUFFER_MAX_LINE_LENGTH = 1024;
export const LOG_BUFFER_MAX_SEQ = 0xffffffff;

export interface LogLine {
	seq: number;
	text: string;
}

export interface LogSinceResult {
	reset: boolean;
	lines: LogLine[];
}

function truncateLine(line: string, maxLength: number): string {
	if (line.length <= maxLength) return line;
	if (maxLength <= 3) return line.slice(0, maxLength);
	return `${line.slice(0, maxLength - 3)}...`;
}

/**
 * Fixed-capacity ring buffer of formatted log lines with monotonic sequence numbers that wrap
 * cleanly around `maxSeq`. Multi-line messages occupy one slot per line, and lines longer than
 * `maxLineLength` are truncated.
 */
export class LogRingBuffer {
	readonly #maxLines: number;
	readonly #maxLineLength: number;
	readonly #maxSeq: number;
	readonly #slots: (LogLine | undefined)[];
	#head = 0;
	#count = 0;
	#lastSeq = 0;

	constructor(
		maxLines = LOG_BUFFER_MAX_LINES,
		maxLineLength = LOG_BUFFER_MAX_LINE_LENGTH,
		maxSeq = LOG_BUFFER_MAX_SEQ,
	) {
		this.#maxLines = maxLines;
		this.#maxLineLength = maxLineLength;
		this.#maxSeq = maxSeq;
		this.#slots = new Array<LogLine | undefined>(maxLines);
	}

	#nextSeq(): number {
		this.#lastSeq = this.#lastSeq >= this.#maxSeq ? 1 : this.#lastSeq + 1;
		return this.#lastSeq;
	}

	#prevSeq(seq: number): number {
		return seq <= 1 ? this.#maxSeq : seq - 1;
	}

	push(text: string): void {
		const trimmed = text.replace(/(?:\r?\n)+$/, "");
		if (trimmed.length === 0) return;
		for (const rawLine of trimmed.split(/\r?\n/)) {
			const line = truncateLine(rawLine, this.#maxLineLength);
			const index = (this.#head + this.#count) % this.#maxLines;
			this.#slots[index] = { seq: this.#nextSeq(), text: line };
			if (this.#count < this.#maxLines) {
				this.#count += 1;
			} else {
				this.#head = (this.#head + 1) % this.#maxLines;
			}
		}
	}

	entries(): LogLine[] {
		const out: LogLine[] = [];
		for (let i = 0; i < this.#count; i += 1) {
			const entry = this.#slots[(this.#head + i) % this.#maxLines];
			if (entry !== undefined) out.push(entry);
		}
		return out;
	}

	lines(): string[] {
		return this.entries().map((entry) => entry.text);
	}

	/**
	 * Returns lines added after `after`, handling `seq` wrap-around via exact lookup in the
	 * ordered buffer. When `after` is missing/0, out of window, or from a prior process,
	 * `reset: true` is returned with the full current buffer.
	 */
	since(after?: number): LogSinceResult {
		const all = this.entries();
		if (after === undefined || after <= 0) {
			return { reset: true, lines: all };
		}
		if (all.length === 0) {
			return { reset: false, lines: [] };
		}
		for (let i = all.length - 1; i >= 0; i -= 1) {
			if (all[i]?.seq === after) {
				return { reset: false, lines: all.slice(i + 1) };
			}
		}
		const oldest = all[0];
		if (oldest !== undefined && this.#prevSeq(oldest.seq) === after) {
			return { reset: false, lines: all };
		}
		return { reset: true, lines: all };
	}

	size(): number {
		return this.#count;
	}

	clear(): void {
		this.#slots.fill(undefined);
		this.#head = 0;
		this.#count = 0;
		this.#lastSeq = 0;
	}
}
