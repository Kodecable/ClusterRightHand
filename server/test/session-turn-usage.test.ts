import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ModelConfig } from "../src/agent/models.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { Audit } from "../src/audit/audit.ts";
import type { SessionUser } from "../src/auth/sessions.ts";
import { Cluster } from "../src/cluster/cluster.ts";
import { TaskGroups } from "../src/cluster/task-groups.ts";
import { CallRunner } from "../src/extensions/call-runner.ts";
import { MasterKey } from "../src/keys/master-key.ts";
import type { Db } from "../src/storage/db.ts";
import { createUser } from "../src/users/service.ts";
import { openTestDb } from "./helpers/db.ts";
import { waitSubmission } from "./helpers/runtime.ts";

const faux = fauxProvider();
const model = () => ({ provider: faux.provider.id, modelId: faux.getModel().id });

let db: Db;
let runtime: AgentRuntime;
let owner: SessionUser;

beforeAll(async () => {
	db = await openTestDb("sqlite");
	const audit = new Audit(db);
	const cluster = new Cluster(db, { audit });
	const models = new ModelConfig(db, MasterKey.generate());
	models.addProvider(faux.provider);
	await models.reload();
	runtime = await AgentRuntime.open({
		callRunner: new CallRunner(),
		db,
		storage: new MemoryStorage(),
		models,
		cluster,
		taskGroups: new TaskGroups(db, cluster, { audit }),
		audit,
	});
	const user = await createUser(db, { username: "turn-owner", kind: "member", password: "password-123" });
	owner = { sessionId: "turn-owner", userId: user.id, username: user.username, kind: "member" };
});

afterAll(async () => {
	await runtime.waitForIdle();
	await runtime.close();
	await db.destroy();
});

it("serves the final reply with the turn's summed usage", async () => {
	faux.setResponses([() => fauxAssistantMessage([fauxText("done")])]);
	const session = await runtime.createSession(owner, { title: "turn usage", model: model(), rulePreset: "ask" });
	await waitSubmission(runtime, session.id, await runtime.submit(session.id, owner, "hello", "turn-usage-1"));
	const page = await runtime.entriesPage(session.id, undefined, 100);
	const final = page.entries.find((entry) =>
		entry.model?.some((message) => message.role === "assistant" && !message.content.some((b) => b.type === "toolCall")),
	);
	const reply = final?.model?.find((message) => message.role === "assistant");
	if (reply?.role !== "assistant" || reply.usage === undefined) throw new Error("the reply carries no usage");
	expect(final?.turnUsage?.usage).toMatchObject({
		input: reply.usage.input,
		output: reply.usage.output,
		cacheRead: reply.usage.cacheRead,
		cacheWrite: reply.usage.cacheWrite,
		totalTokens: reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite + reply.usage.output,
	});
	expect(final?.turnUsage?.models).toEqual([{ provider: "faux", modelId: "faux-1" }]);
});

it("leaves a subagent's turns without usage", async () => {
	faux.setResponses([() => fauxAssistantMessage([fauxText("child")])]);
	const parent = await runtime.createSession(owner, { title: "turn usage parent", model: model(), rulePreset: "ask" });
	const child = await runtime.createSubagent(parent.id, {
		callKey: "turn-usage-child",
		task: "look around",
		rules: { default: "inherit", rules: [] },
		quota: null,
	});
	await waitSubmission(runtime, child.id, await runtime.submit(child.id, owner, "the task", "turn-usage-2"));
	const page = await runtime.entriesPage(child.id, undefined, 100);
	expect(page.entries.every((entry) => entry.turnUsage === undefined)).toBe(true);
});
