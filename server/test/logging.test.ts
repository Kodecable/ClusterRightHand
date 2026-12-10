import { afterEach, describe, expect, it, vi } from "vitest";
import {
	accessLogBuffer,
	accessLogger,
	appLogBuffer,
	configureLogging,
	getServerLogger,
	resolveLogFormat,
} from "../src/logging/logging.ts";
import { LogRingBuffer } from "../src/logging/ring-buffer.ts";

describe("LogRingBuffer", () => {
	it("splits multi-line entries across slots, truncates long lines, and evicts oldest entries", () => {
		const buf = new LogRingBuffer(3, 10);
		buf.push("first\nsecond line is too long\n");
		expect(buf.lines()).toEqual(["first", "second ..."]);

		buf.push("third\nfourth");
		expect(buf.lines()).toEqual(["second ...", "third", "fourth"]);
	});

	it("handles seq wrap-around cleanly in since()", () => {
		const buf = new LogRingBuffer(3, 64, 5);
		buf.push("a\nb\nc");
		expect(buf.since()).toEqual({
			reset: true,
			lines: [
				{ seq: 1, text: "a" },
				{ seq: 2, text: "b" },
				{ seq: 3, text: "c" },
			],
		});

		// Push 3 more: seq wraps 5 -> 1; buffer holds [4, 5, 1]
		buf.push("d\ne\nf");
		expect(buf.since(3)).toEqual({
			reset: false,
			lines: [
				{ seq: 4, text: "d" },
				{ seq: 5, text: "e" },
				{ seq: 1, text: "f" },
			],
		});
		// Stale/evicted cursor (2 is neither in [4, 5, 1] nor prev of 4) triggers reset
		expect(buf.since(2)).toEqual({
			reset: true,
			lines: [
				{ seq: 4, text: "d" },
				{ seq: 5, text: "e" },
				{ seq: 1, text: "f" },
			],
		});
	});
});

describe("resolveLogFormat", () => {
	it("resolves auto from CRHS_IN_CONTAINER, JOURNAL_STREAM, or falls back to normal", () => {
		expect(resolveLogFormat("auto", { CRHS_IN_CONTAINER: "1" }, 1, () => ({ dev: 1, ino: 2 }))).toBe("notime");
		expect(resolveLogFormat("auto", { JOURNAL_STREAM: "8:123" }, 1, () => ({ dev: 8, ino: 123 }))).toBe("journald");
		expect(resolveLogFormat("auto", { JOURNAL_STREAM: "8:123" }, 1, () => ({ dev: 8, ino: 999 }))).toBe("normal");
		expect(resolveLogFormat("journald", { CRHS_IN_CONTAINER: "1" }, 1, () => ({ dev: 1, ino: 2 }))).toBe("journald");
	});
});

describe("configureLogging", () => {
	afterEach(() => {
		appLogBuffer.clear();
		accessLogBuffer.clear();
		vi.restoreAllMocks();
	});

	it("writes rfc3339 app logs to stdout and appLogBuffer, and access logs only to accessLogBuffer", () => {
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		configureLogging({ stdout: true, format: "normal" });

		const log = getServerLogger("scheduler");
		log.info("tick started");
		accessLogger.info("GET /api/health 200 1ms");

		expect(stdoutSpy).toHaveBeenCalledTimes(1);
		expect(String(stdoutSpy.mock.calls[0]?.[0])).toMatch(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2}) \[INFO\] crhs\.scheduler: tick started\n$/,
		);

		expect(appLogBuffer.lines()).toHaveLength(1);
		expect(appLogBuffer.lines()[0]).toMatch(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2}) \[INFO\] crhs\.scheduler: tick started$/,
		);

		expect(accessLogBuffer.lines()).toHaveLength(1);
		expect(accessLogBuffer.lines()[0]).toMatch(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2}) GET \/api\/health 200 1ms$/,
		);
	});

	it("formats stdout with journald priorities or notime while keeping rfc3339 in appLogBuffer", () => {
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		configureLogging({ stdout: true, format: "journald" });
		getServerLogger("main").error("line1\nline2");

		expect(String(stdoutSpy.mock.calls[0]?.[0])).toBe("<3>crhs.main: line1\n<3>line2\n");
		expect(appLogBuffer.lines()[0]).toMatch(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2}) \[ERROR\] crhs\.main: line1$/,
		);

		stdoutSpy.mockClear();
		configureLogging({ stdout: true, format: "notime" });
		getServerLogger("main").info("hello");
		expect(String(stdoutSpy.mock.calls[0]?.[0])).toBe("[INFO] crhs.main: hello\n");
	});
});
