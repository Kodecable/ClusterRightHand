/** Runtime schemas for the in-memory server/access log viewer (`GET /api/logs`). */
import { z } from "zod";

export const LogKindSchema = z.enum(["app", "access"]).meta({ id: "LogKind" });

export const ServerLogLineSchema = z
	.object({
		seq: z.number().int().positive(),
		text: z.string(),
	})
	.meta({ id: "ServerLogLine" });

export const ServerLogsQuerySchema = z.object({
	kind: LogKindSchema.optional().default("app"),
	after: z.coerce.number().int().min(0).optional(),
});

export const ServerLogsResponseSchema = z
	.object({
		kind: LogKindSchema,
		reset: z.boolean(),
		lines: z.array(ServerLogLineSchema),
	})
	.meta({ id: "ServerLogsResponse", description: "Buffered in-memory server or HTTP access log lines." });
