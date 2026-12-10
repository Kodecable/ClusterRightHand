import { ServerLogsResponseSchema } from "@crh/api/schemas";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { accessLogBuffer, appLogBuffer, configureLogging, getServerLogger } from "../src/logging/logging.ts";
import type { Db } from "../src/storage/db.ts";
import { createUser } from "../src/users/service.ts";
import { type App, call, login, makeApp } from "./helpers/api.ts";
import { describeBackends, openTestDb } from "./helpers/db.ts";

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

describeBackends("api logs", (backend) => {
	let db: Db;
	let app: App;
	let adminCookie: string;
	let memberCookie: string;

	beforeAll(async () => {
		db = await openTestDb(backend);
		app = makeApp(db);
		await createUser(db, { username: "root", kind: "admin", password: "root-password" });
		await createUser(db, { username: "alice", kind: "member", password: "alice-password" });
		adminCookie = await login(app, "root", "root-password");
		memberCookie = await login(app, "alice", "alice-password");
	});

	afterEach(() => {
		appLogBuffer.clear();
		accessLogBuffer.clear();
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await db.destroy();
	});

	it("keeps decoded request control characters in a single access log line", async () => {
		configureLogging({ stdout: false });

		await call(app, "/missing%0D%0Apath%1B%5B31m");

		const lines = accessLogBuffer.lines();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("GET /missing\\r\\npath\\x1b[31m ");
	});

	it("requires an administrator and returns buffered and incremental app and access logs", async () => {
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		configureLogging({ stdout: true });

		const forbidden = await call(app, "/api/logs", { cookie: memberCookie });
		expect(forbidden.status).toBe(403);

		getServerLogger("test").info("hello app buffer");
		const health = await call(app, "/api/health");
		expect(health.status).toBe(200);

		const appRes = await call(app, "/api/logs?kind=app", { cookie: adminCookie });
		expect(appRes.status).toBe(200);
		const appBody = ServerLogsResponseSchema.parse(await appRes.json());
		expect(appBody.kind).toBe("app");
		expect(appBody.reset).toBe(true);
		expect(appBody.lines.some((l) => l.text.includes("[INFO] crhs.test: hello app buffer"))).toBe(true);

		const lastAppSeq = appBody.lines.at(-1)?.seq ?? 0;
		getServerLogger("test").info("second app line");
		const appIncRes = await call(app, `/api/logs?kind=app&after=${lastAppSeq}`, { cookie: adminCookie });
		expect(appIncRes.status).toBe(200);
		const appIncBody = ServerLogsResponseSchema.parse(await appIncRes.json());
		expect(appIncBody.reset).toBe(false);
		expect(appIncBody.lines.some((l) => l.text.includes("second app line"))).toBe(true);
		expect(appIncBody.lines.some((l) => l.text.includes("hello app buffer"))).toBe(false);

		const accessRes = await call(app, "/api/logs?kind=access", { cookie: adminCookie });
		expect(accessRes.status).toBe(200);
		const accessBody = ServerLogsResponseSchema.parse(await accessRes.json());
		expect(accessBody.kind).toBe("access");
		expect(accessBody.reset).toBe(true);
		expect(
			accessBody.lines.some(
				(l) => l.text.includes("GET /api/health 200") && l.text.includes("peerIp=") && l.text.includes("clientIp="),
			),
		).toBe(true);
		expect(accessBody.lines.some((l) => l.text.includes("GET /api/logs 403"))).toBe(true);
	});
});
