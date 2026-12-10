import { ServerLogsQuerySchema, ServerLogsResponseSchema } from "@crh/api/schemas";
import { accessLogBuffer, appLogBuffer } from "../logging/logging.ts";
import { requireAdmin } from "./middleware.ts";
import { apiRouter, defineRoute, json } from "./openapi.ts";

const listRoute = defineRoute({
	method: "get",
	path: "/logs",
	tags: ["Logs"],
	summary: "Read the in-memory server or HTTP access log buffer (administrators)",
	agent: "ask",
	middleware: [requireAdmin],
	request: { query: ServerLogsQuerySchema },
	responses: { 200: { description: "Buffered log lines, oldest first", ...json(ServerLogsResponseSchema) } },
});

/** In-memory server and HTTP access logs for deployment debugging. Expects requireUser. */
export function logRoutes() {
	const app = apiRouter();

	app.openapi(listRoute, (c) => {
		const { kind, after } = c.req.valid("query");
		const buffer = kind === "access" ? accessLogBuffer : appLogBuffer;
		const { reset, lines } = buffer.since(after);
		return c.json({ kind, reset, lines }, 200);
	});

	return app;
}
