import { fstatSync } from "node:fs";
import { configureSync, getLogger, getTextFormatter, type Logger, type LogLevel, type Sink } from "@logtape/logtape";
import { LogRingBuffer } from "./ring-buffer.ts";

export type LogFormat = "normal" | "journald" | "notime" | "auto";
export type ResolvedLogFormat = Exclude<LogFormat, "auto">;

export const LOG_FORMATS: readonly LogFormat[] = ["normal", "journald", "notime", "auto"];

export const appLogBuffer = new LogRingBuffer();
export const accessLogBuffer = new LogRingBuffer();

const appBufferFormatter = getTextFormatter({
	timestamp: "rfc3339",
	timeZone: null,
	level: "FULL",
	category: ".",
});

const noTimeFormatter = getTextFormatter({
	timestamp: "none",
	level: "FULL",
	category: ".",
});

const journalBodyFormatter = getTextFormatter({
	timestamp: "none",
	level: () => "",
	category: ".",
	format: ({ category, message }) => (category ? `${category}: ${message}` : message),
});

const accessFormatter = getTextFormatter({
	timestamp: "rfc3339",
	timeZone: null,
	sanitize: { newlines: "escape", sgr: "escape" },
	format: ({ timestamp, message }) => `${timestamp} ${message}`,
});

function journalPriority(level: LogLevel): string {
	switch (level) {
		case "fatal":
		case "error":
			return "<3>";
		case "warning":
			return "<4>";
		case "info":
			return "<6>";
		default:
			return "<7>";
	}
}

function formatJournald(record: Parameters<typeof journalBodyFormatter>[0]): string {
	const prefix = journalPriority(record.level);
	const body = journalBodyFormatter(record).replace(/(?:\r?\n)+$/, "");
	return `${body
		.split(/\r?\n/)
		.map((line) => `${prefix}${line}`)
		.join("\n")}\n`;
}

export function isInContainer(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.CRHS_IN_CONTAINER?.trim().toLowerCase();
	return value === "1" || value === "true";
}

export function isJournalStream(
	env: NodeJS.ProcessEnv = process.env,
	fd = 1,
	stat: (fd: number) => { dev: number | bigint; ino: number | bigint } = fstatSync,
): boolean {
	const raw = env.JOURNAL_STREAM?.trim();
	if (!raw) return false;
	const colon = raw.indexOf(":");
	if (colon <= 0 || colon === raw.length - 1) return false;
	const dev = Number(raw.slice(0, colon));
	const ino = Number(raw.slice(colon + 1));
	if (!Number.isSafeInteger(dev) || !Number.isSafeInteger(ino)) return false;
	try {
		const info = stat(fd);
		return Number(info.dev) === dev && Number(info.ino) === ino;
	} catch {
		return false;
	}
}

export function resolveLogFormat(
	format: LogFormat = "auto",
	env: NodeJS.ProcessEnv = process.env,
	fd = 1,
	stat: (fd: number) => { dev: number | bigint; ino: number | bigint } = fstatSync,
): ResolvedLogFormat {
	if (format !== "auto") return format;
	if (isInContainer(env)) return "notime";
	if (isJournalStream(env, fd, stat)) return "journald";
	return "normal";
}

export function parseLogFormat(value: string): LogFormat {
	if ((LOG_FORMATS as readonly string[]).includes(value)) return value as LogFormat;
	throw new Error(`--log-format must be one of: ${LOG_FORMATS.join(", ")}`);
}

export interface ConfigureLoggingOptions {
	/** Whether application logs are written to stdout (default true). Access logs never go to stdout. */
	stdout?: boolean;
	/** Minimum level for `crhs` application logs (default "info"). */
	level?: LogLevel;
	/** Console output format (default "auto"). In-memory buffers always keep full rfc3339 timestamps. */
	format?: LogFormat;
}

/**
 * Configures LogTape for crhs: application logs go to stdout (formatted per `--log-format`) and the
 * in-memory app buffer (`rfc3339`), while HTTP access logs (`["crhs", "access"]`) go only to the
 * in-memory access buffer.
 */
export function configureLogging(options: ConfigureLoggingOptions = {}): void {
	const writeStdout = options.stdout ?? true;
	const level = options.level ?? "info";
	const resolvedFormat = resolveLogFormat(options.format ?? "auto");

	const stdoutSink: Sink = (record) => {
		if (resolvedFormat === "journald") {
			process.stdout.write(formatJournald(record));
		} else if (resolvedFormat === "notime") {
			process.stdout.write(noTimeFormatter(record));
		} else {
			process.stdout.write(appBufferFormatter(record));
		}
	};
	const appBufferSink: Sink = (record) => {
		appLogBuffer.push(appBufferFormatter(record));
	};
	const accessBufferSink: Sink = (record) => {
		accessLogBuffer.push(accessFormatter(record));
	};

	configureSync({
		reset: true,
		sinks: {
			stdout: stdoutSink,
			appBuffer: appBufferSink,
			accessBuffer: accessBufferSink,
		},
		loggers: [
			{
				category: ["logtape", "meta"],
				lowestLevel: "warning",
				sinks: writeStdout ? ["stdout"] : [],
			},
			{
				category: ["crhs", "access"],
				parentSinks: "override",
				lowestLevel: "info",
				sinks: ["accessBuffer"],
			},
			{
				category: ["crhs"],
				lowestLevel: level,
				sinks: writeStdout ? ["stdout", "appBuffer"] : ["appBuffer"],
			},
		],
	});
}

/** Returns a logger under the `crhs` category hierarchy, e.g. `["crhs", "scheduler"]`. */
export function getServerLogger(...submodule: string[]): Logger {
	return getLogger(["crhs", ...submodule]);
}

/** Logger for HTTP access logs (buffered in memory only, never printed to stdout). */
export const accessLogger: Logger = getLogger(["crhs", "access"]);
