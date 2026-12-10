/** Wire types for the in-memory server/access log viewer (`GET /api/logs`). */

export type LogKind = "app" | "access";

export interface ServerLogLine {
	seq: number;
	text: string;
}

export interface ServerLogsResponse {
	kind: LogKind;
	reset: boolean;
	lines: ServerLogLine[];
}
