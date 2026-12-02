import { SESSION_TITLE_MAX_CHARS } from "@crh/api";
import type { TaskSpec } from "@crh/protocol";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, type ToolRegistration } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SUBAGENT_NOTE } from "../src/agent/extension.ts";
import { GenerationTimings } from "../src/agent/latency.ts";
import { ModelConfig } from "../src/agent/models.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import type { RuntimeHost } from "../src/agent/runtime-core.ts";
import { HandlerWakes } from "../src/agent/runtime-host/handler-wakes.ts";
import { Inboxes } from "../src/agent/runtime-host/inboxes.ts";
import { NoticeActivity } from "../src/agent/runtime-host/notice-activity.ts";
import { QuotaWaits } from "../src/agent/runtime-host/quota-waits.ts";
import { SessionCaches } from "../src/agent/runtime-host/session-caches.ts";
import { SessionFlags } from "../src/agent/runtime-host/session-flags.ts";
import { forgetSessionCaches } from "../src/agent/runtime-sessions.ts";
import { filterAfterHiding } from "../src/agent/runtime-subagents.ts";
import { markSessionsIdle, sessionStateOf } from "../src/agent/session-state.ts";
import { Audit } from "../src/audit/audit.ts";
import type { SessionUser } from "../src/auth/sessions.ts";
import { Cluster, type TaskView } from "../src/cluster/cluster.ts";
import { TaskGroups } from "../src/cluster/task-groups.ts";
import { CallRunner } from "../src/extensions/call-runner.ts";
import { MasterKey } from "../src/keys/master-key.ts";
import { sessionDescendants } from "../src/sessions/session-chain.ts";
import type { Db } from "../src/storage/db.ts";
import { defaultOrgId } from "../src/storage/org.ts";
import { createUser } from "../src/users/service.ts";
import { newId } from "../src/util/id.ts";
import { type App, call, login, makeApp } from "./helpers/api.ts";
import { backfillHandlers } from "./helpers/backfill-handlers.ts";
import { openTestDb } from "./helpers/db.ts";
import { type DbProbe, probeDb, tableOf } from "./helpers/db-probe.ts";
import { toolNames, waitSubmission } from "./helpers/runtime.ts";

// A loaded machine can push these past the default 5 s timeout.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Background subagents and the parent agent's handling of their approvals (doc/design/agent-runtime.md "Subagents"). */
let db: Db;
let probe: DbProbe;
let cluster: Cluster;
let audit: Audit;
let groups: TaskGroups;
let runtime: AgentRuntime;
let app: App;
let owner: SessionUser;
let ownerCookie = "";
let nodeId = "";
const faux = fauxProvider();
const storage = new MemoryStorage();
const model = () => ({ provider: faux.provider.id, modelId: faux.getModel().id });

beforeAll(async () => {
	db = await openTestDb("sqlite");
	probe = probeDb(db);
	audit = new Audit(db);
	cluster = new Cluster(db, { audit, nodeOfflineGraceMs: 10 });
	const models = new ModelConfig(db, MasterKey.generate());
	models.addProvider(faux.provider);
	await models.reload();
	groups = new TaskGroups(db, cluster, { audit });
	runtime = await AgentRuntime.open({
		callRunner: new CallRunner(),
		db: probe.db,
		storage,
		models,
		cluster,
		taskGroups: groups,
		audit,
	});
	const user = await createUser(db, { username: "owner", kind: "member", password: "password-123" });
	owner = { sessionId: "test", userId: user.id, username: user.username, kind: "member" };
	app = makeApp(db, undefined, { cluster, taskGroups: groups, audit });
	ownerCookie = await login(app, "owner", "password-123");
	nodeId = newId();
	const now = new Date().toISOString();
	await db
		.insertInto("nodes")
		.values({
			id: nodeId,
			org_id: await defaultOrgId(db),
			name: "web-1",
			name_key: "web-1",
			transport: "client",
			status: "active",
			public_key: null,
			hostname: "web-1",
			facts: null,
			client_version: null,
			privileged_mode: null,
			last_seen_at: null,
			created_at: now,
			approved_at: now,
			approved_by_user_id: null,
			ssh_host: null,
			ssh_port: null,
			ssh_user: null,
			ssh_host_fingerprint: null,
			ssh_credential_id: null,
			ssh_jumps: null,
		})
		.execute();
	await db
		.insertInto("node_access_grants")
		.values({
			id: newId(),
			org_id: await defaultOrgId(db),
			grantee_type: "user",
			grantee_id: user.id,
			target_type: "node",
			target_id: nodeId,
			created_by_user_id: user.id,
			created_at: now,
		})
		.execute();
});

afterAll(async () => {
	await runtime.close();
	await cluster.close();
	await db.destroy();
});

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
}

const subagent = (parentId: string, callKey: string, rules: { default: string; rules: unknown[] }) =>
	runtime.createSubagent(parentId, { callKey, task: `task ${callKey}`, rules: rules as never, quota: null });

const execSpec: TaskSpec = { kind: "exec", command: { argv: ["echo", "hi"] }, env: {}, cwd: "", stdin: null };
const chainOf = (chain: string[]) => chain.map((id) => ({ type: "session" as const, id }));
const actorOf = (chain: string[]) => ({
	type: "subagent" as const,
	id: chain[chain.length - 1] as string,
	onBehalfOfUserId: owner.userId,
});

const execTask = (chain: string[]) =>
	cluster.createTask({ nodeId, spec: execSpec, chain: chainOf(chain), actor: actorOf(chain) });

const execGroup = (chain: string[]) =>
	groups.create({
		targets: ["web-1"],
		nodeIds: [nodeId],
		spec: execSpec,
		chain: chainOf(chain),
		actor: actorOf(chain),
	});

/** The approvals page list for the owner; requests routed to an agent are not in it. */
const pendingForOwner = async () =>
	(await (await call(app, "/api/approvals", { cookie: ownerCookie })).json()) as {
		tasks: TaskView[];
		taskGroups: { id: string }[];
	};

const decideAsOwner = (path: string, body: unknown) => call(app, path, { cookie: ownerCookie, body });

const approvalOf = async (id: string) => {
	const task = (await cluster.getTask(id)) as TaskView;
	return task.approval as {
		decision?: { by: { type: string; id: string } };
		agent?: { session: string; state: string };
	} | null;
};

it("runs a subagent in the background and waits for its answer", async () => {
	const parent = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(parent.id, "bg-1", { default: "inherit", rules: [] });
	expect(child.created).toBe(true);
	// Idempotent: the same tool call finds the same session.
	expect((await subagent(parent.id, "bg-1", { default: "inherit", rules: [] })).created).toBe(false);

	const seen: string[] = [];
	faux.setResponses([
		(context) => {
			seen.push(JSON.stringify(context.messages));
			return fauxAssistantMessage([fauxText("background answer")]);
		},
	]);
	const submission = await runtime.startSubagent(child.id, "do the thing", "subagent:bg-1");
	expect(submission).toBeTruthy();
	expect(await runtime.waitSubagent(child.id)).toEqual({ status: "done", answer: "background answer" });
	// The subagent is told its user is the parent agent, and the task carries its sent time in the server's zone.
	expect(seen[0]).toContain(SUBAGENT_NOTE);
	expect(seen[0]).toMatch(/\[Sent [^\]]*, the server's time zone\]/);

	const children = await runtime.subagentSessions(parent.id);
	expect(children.map((c) => c.id)).toEqual([child.id]);
	expect(await runtime.isDescendant(parent.id, child.id)).toBe(true);
	expect(await runtime.isDescendant(child.id, parent.id)).toBe(false);
});

it("titles a child with the start of its task, within the title limit", async () => {
	const parent = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const task = `在 web-1 上检查磁盘占用并报告结果，不要修改文件。${"很长的任务描述。".repeat(20)}`;
	const child = await runtime.createSubagent(parent.id, {
		callKey: "title-limit",
		task,
		rules: { default: "inherit", rules: [] } as never,
		quota: null,
	});
	const row = await db.selectFrom("sessions").select("title").where("id", "=", child.id).executeTakeFirstOrThrow();
	expect(Array.from(row.title ?? "")).toHaveLength(SESSION_TITLE_MAX_CHARS);
	expect(row.title).toBe(Array.from(task).slice(0, SESSION_TITLE_MAX_CHARS).join(""));
});

it("nests at most two levels below a root session", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const first = await subagent(root.id, "depth-1", { default: "inherit", rules: [] });
	const second = await subagent(first.id, "depth-2", { default: "inherit", rules: [] });
	await expect(subagent(second.id, "depth-3", { default: "inherit", rules: [] })).rejects.toThrow(/at most 2/);
});

it("walks a three-level session tree with siblings in one query", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const left = await subagent(root.id, "tree-left", { default: "inherit", rules: [] });
	const right = await subagent(root.id, "tree-right", { default: "inherit", rules: [] });
	const leftFirst = await subagent(left.id, "tree-left-first", { default: "inherit", rules: [] });
	const leftSecond = await subagent(left.id, "tree-left-second", { default: "inherit", rules: [] });
	const host = { db: probe.db } as unknown as RuntimeHost;
	const counter = probe.count((node) => node.kind === "RawNode");
	const belowRoot = await sessionDescendants(host.db, root.id);
	expect(counter.stop()).toBe(1);
	expect(new Set(belowRoot)).toEqual(new Set([left.id, right.id, leftFirst.id, leftSecond.id]));
	expect(await sessionDescendants(host.db, leftFirst.id)).toEqual([]);

	expect(await runtime.isDescendant(root.id, leftFirst.id)).toBe(true);
	expect(await runtime.isDescendant(left.id, leftSecond.id)).toBe(true);
	expect(await runtime.isDescendant(left.id, right.id)).toBe(false);
	expect(await runtime.isDescendant(leftFirst.id, root.id)).toBe(false);
	expect(await runtime.isDescendant(root.id, root.id)).toBe(false);
});

it("caches the conversation-to-session lookup and forgets it with the other caches", async () => {
	const session = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const row = await db
		.selectFrom("sessions")
		.select("conversation_id")
		.where("id", "=", session.id)
		.executeTakeFirstOrThrow();
	const counter = probe.count((node) => tableOf(node) === "sessions");
	const first = await runtime.sessionAt(row.conversation_id);
	const second = await runtime.sessionAt(row.conversation_id);
	expect(second).toBe(first);
	expect(counter.stop()).toBe(1);

	if (!first) throw new Error("the conversation lookup must return the session");
	const host = {
		sessionCaches: new SessionCaches(),
		inboxes: new Inboxes(),
		wakes: new HandlerWakes(),
		noticeActivity: new NoticeActivity(),
		sessionFlags: new SessionFlags(),
		quotaWaits: new QuotaWaits(),
		generationTimings: new GenerationTimings(),
	} as unknown as RuntimeHost;
	host.sessionCaches.rememberSession(row.conversation_id, first);
	host.sessionCaches.rememberProviderSession(row.conversation_id, "provider-session", session.id);
	host.sessionCaches.rememberSubagentParent(session.id);
	host.inboxes.inbox(session.id);
	host.wakes.queue(session.id, "agent-request:task:t1", {
		content: "a request is waiting",
		data: { type: "agent_request", kind: "task", requestId: "t1" },
	});
	host.wakes.watch(session.id);
	host.sessionFlags.beginTitle(session.id);
	let woken = 0;
	host.quotaWaits.wait(session.id, () => woken++);
	host.quotaWaits.markDenied(session.id);
	forgetSessionCaches(host, session.id, row.conversation_id);
	expect(host.sessionCaches.sessionFor(row.conversation_id)).toBeUndefined();
	expect(host.sessionCaches.hasLearnedProvider(row.conversation_id)).toBe(false);
	expect(host.sessionCaches.providerSessionIdFor(session.id)).toBeUndefined();
	expect(host.inboxes.current(session.id)).toBeUndefined();
	expect(host.wakes.pending(session.id)).toBeUndefined();
	expect(host.wakes.isWatching(session.id)).toBe(false);
	expect(host.sessionFlags.beginTitle(session.id)).toBe(true);
	host.sessionFlags.endTitle(session.id);
	expect(host.quotaWaits.takeDenied(session.id)).toBe(false);
	expect(woken).toBe(1);
});

it("reconciles a child's stale state from the batched read", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(root.id, "stale-state", { default: "inherit", rules: [] });
	// No input ever ran, so a live row is stale: the read must compute idle and write it back.
	await db
		.updateTable("sessions")
		.set({ state: "running", waiting_kind: null, waiting_level_id: null, waiting_handler_id: null })
		.where("id", "=", child.id)
		.execute();
	const children = await runtime.subagentSessions(root.id);
	expect(children.find((c) => c.id === child.id)?.state).toBe("idle");
	expect(await sessionStateOf(db, child.id)).toBe("idle");
});

it("an idle session is not revived by a live run", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(root.id, "sticky-stop", { default: "inherit", rules: [] });
	let started!: () => void;
	const running = new Promise<void>((resolve) => {
		started = resolve;
	});
	faux.setResponses([
		async () => {
			started();
			await new Promise((resolve) => setTimeout(resolve, 300));
			return fauxAssistantMessage([fauxText("too late")]);
		},
	]);
	await runtime.startSubagent(child.id, "work", "sticky-stop-1");
	try {
		await running;
		await markSessionsIdle(db, [child.id]);
		expect(await runtime.refreshState(child.id)).toBe("idle");
	} finally {
		await runtime.abort(root.id).catch(() => {});
	}
});

it("a user message to an idle subagent runs and ends idle again", async () => {
	const parent = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(parent.id, "user-message", { default: "inherit", rules: [] });
	faux.setResponses([fauxAssistantMessage([fauxText("first answer")])]);
	await runtime.startSubagent(child.id, "one", "user-message-1");
	expect(await runtime.waitSubagent(child.id)).toEqual({ status: "done", answer: "first answer" });
	await waitFor("idle after the first input", async () =>
		(await sessionStateOf(db, child.id)) === "idle" ? true : undefined,
	);
	const firstLast = (
		await db.selectFrom("sessions").select("last_submission_id").where("id", "=", child.id).executeTakeFirstOrThrow()
	).last_submission_id;

	faux.setResponses([fauxAssistantMessage([fauxText("second answer")])]);
	const second = await runtime.submit(child.id, owner, "two", "user-message-2");
	expect(await waitSubmission(runtime, child.id, second)).toEqual({ status: "done", answer: "second answer" });
	await waitFor("idle after the second input", async () =>
		(await sessionStateOf(db, child.id)) === "idle" ? true : undefined,
	);
	const last = (
		await db.selectFrom("sessions").select("last_submission_id").where("id", "=", child.id).executeTakeFirstOrThrow()
	).last_submission_id;
	expect(last).toBe(second);
	expect(last).not.toBe(firstLast);
	expect(await runtime.waitSubagent(child.id)).toEqual({ status: "done", answer: "second answer" });
});

it("removes the subagent tool at the depth limit", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const first = await subagent(root.id, "depth-tool-1", { default: "inherit", rules: [] });
	expect(await toolNames(storage, db, first.id)).toContain("subagent");
	const second = await subagent(first.id, "depth-tool-2", { default: "inherit", rules: [] });
	expect(await toolNames(storage, db, second.id)).not.toContain("subagent");
	// A subagent is not a root session either, so todo_write is hidden too; a rerun of the creation and a later
	// run keep both removals in the stored filter.
	expect(await toolNames(storage, db, second.id)).not.toContain("todo_write");
	await subagent(first.id, "depth-tool-2", { default: "inherit", rules: [] });
	expect(await toolNames(storage, db, second.id)).not.toContain("subagent");
	expect(await toolNames(storage, db, second.id)).not.toContain("todo_write");
	faux.setResponses([fauxAssistantMessage([fauxText("still hidden")])]);
	const run = await runtime.startSubagent(second.id, "one more task", "depth-tool-run-1");
	expect((await waitSubmission(runtime, second.id, run)).status).toBe("done");
	expect(await toolNames(storage, db, second.id)).not.toContain("subagent");
	expect(await toolNames(storage, db, second.id)).not.toContain("todo_write");
	await expect(subagent(second.id, "depth-tool-3", { default: "inherit", rules: [] })).rejects.toThrow(/at most 2/);
	expect(await toolNames(storage, db, second.id)).not.toContain("subagent");
});

describe("filterAfterHiding", () => {
	const tool = (name: string) => ({ name }) as ToolRegistration;
	const resolveFrom = (names: readonly string[]) => {
		const byName = new Map(names.map((name) => [name, tool(name)]));
		return (name: string) => byName.get(name);
	};

	it("adds a removal to a remove filter without losing what is stored, and is idempotent", () => {
		const resolve = resolveFrom(["subagent", "todo_write", "job_list"]);
		expect(filterAfterHiding(undefined, ["todo_write"], resolve)).toEqual({
			kind: "configure",
			tools: { remove: [tool("todo_write")] },
		});
		expect(filterAfterHiding({ remove: ["subagent"] }, ["todo_write"], resolve)).toEqual({
			kind: "configure",
			tools: { remove: [tool("subagent"), tool("todo_write")] },
		});
		expect(filterAfterHiding({ remove: ["subagent", "todo_write"] }, ["todo_write"], resolve)).toEqual({
			kind: "unchanged",
		});
	});

	it("leaves a remove filter alone when a stored removal no longer resolves", () => {
		const resolve = resolveFrom(["subagent", "todo_write"]);
		expect(filterAfterHiding({ remove: ["gone", "subagent"] }, ["todo_write"], resolve)).toEqual({
			kind: "unresolved",
			names: ["gone"],
		});
	});

	it("narrows an allowlist in order and leaves it alone when a kept name no longer resolves", () => {
		const resolve = resolveFrom(["todo_write", "job_list", "subagent"]);
		expect(filterAfterHiding(["job_list", "subagent", "todo_write"], ["subagent"], resolve)).toEqual({
			kind: "configure",
			tools: [tool("job_list"), tool("todo_write")],
		});
		expect(filterAfterHiding(["job_list", "todo_write"], ["subagent"], resolve)).toEqual({ kind: "unchanged" });
		expect(filterAfterHiding(["job_list", "subagent", "gone"], ["subagent"], resolve)).toEqual({
			kind: "unresolved",
			names: ["gone"],
		});
	});
});

it("reuses the subagent conversation after a crash before the session row", async () => {
	const parent = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const first = await subagent(parent.id, "idem-crash", { default: "inherit", rules: [] });
	const before = await db
		.selectFrom("sessions")
		.select("conversation_id")
		.where("id", "=", first.id)
		.executeTakeFirstOrThrow();
	// Simulate a crash between committing the conversation and inserting the session.
	await db.deleteFrom("rule_sets").where("scope_type", "=", "session").where("scope_id", "=", first.id).execute();
	await db.deleteFrom("sessions").where("id", "=", first.id).execute();

	const again = await subagent(parent.id, "idem-crash", { default: "inherit", rules: [] });
	expect(again.created).toBe(true);
	const after = await db
		.selectFrom("sessions")
		.select("conversation_id")
		.where("id", "=", again.id)
		.executeTakeFirstOrThrow();
	expect(after.conversation_id).toBe(before.conversation_id);
});

it("hands a grandchild's approval to the parent agent and wakes it", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const parent = await subagent(root.id, "route-parent", { default: "inherit", rules: [] });
	const child = await subagent(parent.id, "route-child", { default: "require-approval", rules: [] });

	const wake: { kind: string; data?: unknown }[] = [];
	const stop = await runtime.watch(parent.id, (events) => {
		for (const event of events)
			if (event.type === "message_end") wake.push(event.entry as { kind: string; data?: unknown });
	});
	try {
		faux.setResponses([fauxAssistantMessage([fauxText("noted")])]);
		const task = await execTask([root.id, parent.id, child.id]);
		expect(task.state).toBe("awaiting_approval");
		const request = await waitFor("the routed request", async () =>
			(await runtime.pendingAgentRequests(parent.id)).find((r) => r.id === task.id),
		);
		expect(request).toMatchObject({ kind: "task", sessionId: child.id });
		expect((await approvalOf(task.id))?.agent).toEqual({ session: parent.id, state: "pending" });
		// The idle parent was woken with a `crh.notice` input naming the request, not a user message.
		const entry = await waitFor("the parent's wake input", async () =>
			wake.find((candidate) => JSON.stringify(candidate).includes(task.id) && candidate.kind === "crh.notice"),
		);
		expect(JSON.stringify(entry)).toContain("subagent request");
		expect(entry.kind).toBe("crh.notice");
		expect(entry.data).toEqual({ type: "agent_request", kind: "task", requestId: task.id });

		expect(await runtime.decideAgentRequest(parent.id, task.id, "approve", "looks fine")).toBe("task");
		const approval = await approvalOf(task.id);
		expect(approval?.decision).toMatchObject({ by: { type: "subagent", id: parent.id } });
		expect(await runtime.pendingAgentRequests(parent.id)).toHaveLength(0);
	} finally {
		stop();
	}
});

it("can deny or escalate a request; escalating leaves it for the user", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const parent = await subagent(root.id, "decide-parent", { default: "inherit", rules: [] });
	const child = await subagent(parent.id, "decide-child", { default: "require-approval", rules: [] });

	const denied = await execTask([root.id, parent.id, child.id]);
	await waitFor("the first request", async () =>
		(await runtime.pendingAgentRequests(parent.id)).find((r) => r.id === denied.id),
	);
	expect(await runtime.decideAgentRequest(parent.id, denied.id, "deny", "too risky")).toBe("task");
	const deniedTask = (await cluster.getTask(denied.id)) as TaskView;
	expect(deniedTask.state).toBe("rejected");
	expect(deniedTask.errorMessage).toBe("too risky");

	const escalated = await execTask([root.id, parent.id, child.id]);
	await waitFor("the second request", async () =>
		(await runtime.pendingAgentRequests(parent.id)).find((r) => r.id === escalated.id),
	);
	expect(await runtime.decideAgentRequest(parent.id, escalated.id, "escalate")).toBe("task");
	const escalatedTask = (await cluster.getTask(escalated.id)) as TaskView;
	expect(escalatedTask.state).toBe("awaiting_approval");
	expect((await approvalOf(escalated.id))?.agent).toEqual({ session: parent.id, state: "escalated" });
	expect(await runtime.pendingAgentRequests(parent.id)).toHaveLength(0);

	// Only the session the request was routed to may settle it.
	await expect(runtime.decideAgentRequest(child.id, escalated.id, "approve")).rejects.toThrow();
});

it("skips an ancestor that does not allow and hands the request to the root agent", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const parent = await subagent(root.id, "strict-parent", { default: "require-approval", rules: [] });
	const child = await subagent(parent.id, "strict-child", { default: "require-approval", rules: [] });
	faux.setResponses([fauxAssistantMessage([fauxText("noted")])]);
	try {
		const task = await execTask([root.id, parent.id, child.id]);
		expect(task.state).toBe("awaiting_approval");
		// The parent's own rules demand approval, so it is skipped; the root's agent decides instead.
		expect(await runtime.pendingAgentRequests(parent.id)).toHaveLength(0);
		await waitFor("the root's request", async () =>
			(await runtime.pendingAgentRequests(root.id)).find((r) => r.id === task.id),
		);
		expect((await approvalOf(task.id))?.agent).toEqual({ session: root.id, state: "pending" });
		expect(await runtime.decideAgentRequest(root.id, task.id, "approve", "the root allows it")).toBe("task");
	} finally {
		await runtime.abort(root.id).catch(() => {});
	}
});

it("a subagent's waiting tool call makes it awaiting, and it runs again once settled", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "ask" });
	// Neither ancestor allows the operation, so the child's request stays with the user: the test can
	// decide it directly.
	const parent = await subagent(root.id, "state-parent", { default: "require-approval", rules: [] });
	const child = await subagent(parent.id, "state-child", { default: "require-approval", rules: [] });
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("exec", { targets: ["web-1"], cmd: "true" }, { id: "state-call" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("the run went on")]),
	]);
	try {
		await runtime.startSubagent(child.id, "run it", "state-approval");
		const task = await waitFor("the waiting task", async () => {
			const row = await db
				.selectFrom("tasks")
				.select("id")
				.where("actor_id", "=", child.id)
				.where("state", "=", "awaiting_approval")
				.executeTakeFirst();
			return row?.id;
		});
		expect(await runtime.refreshState(child.id)).toBe("awaiting");
		const row = await db
			.selectFrom("sessions")
			.select(["state", "waiting_kind"])
			.where("id", "=", child.id)
			.executeTakeFirstOrThrow();
		expect(row).toMatchObject({ state: "awaiting", waiting_kind: "approval" });
		// Approving lets the tool run (the node is offline, so the task fails) and the run continues to its end.
		expect(
			await cluster.decide(task, {
				decision: "approved",
				by: { type: "user", id: owner.userId },
				at: new Date().toISOString(),
			}),
		).toBe("approved");
		await waitFor("idle after the run", async () =>
			(await sessionStateOf(db, child.id)) === "idle" ? true : undefined,
		);
		expect(await runtime.getSession(child.id)).toMatchObject({ state: "idle", waitingKind: null });
	} finally {
		await runtime.abort(root.id).catch(() => {});
	}
});

it("records the handler and root session of a waiting approval", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const parent = await subagent(root.id, "handler-parent", { default: "inherit", rules: [] });
	const child = await subagent(parent.id, "handler-child", { default: "require-approval", rules: [] });
	const task = await execTask([root.id, parent.id, child.id]);
	await waitFor("the routed request", async () =>
		(await runtime.pendingAgentRequests(parent.id)).find((r) => r.id === task.id),
	);
	const row = await db
		.selectFrom("tasks")
		.select(["root_session_id", "handler_type", "handler_session_id"])
		.where("id", "=", task.id)
		.executeTakeFirstOrThrow();
	expect(row).toMatchObject({ root_session_id: root.id, handler_type: "agent", handler_session_id: parent.id });

	// An upgraded database keeps its pending requests: the backfill restores the columns from rule_chain/approval.
	await db
		.updateTable("tasks")
		.set({ root_session_id: null, handler_type: null, handler_session_id: null })
		.where("id", "=", task.id)
		.execute();
	await backfillHandlers(db);
	const restored = await db
		.selectFrom("tasks")
		.select(["root_session_id", "handler_type", "handler_session_id"])
		.where("id", "=", task.id)
		.executeTakeFirstOrThrow();
	expect(restored).toMatchObject({ root_session_id: root.id, handler_type: "agent", handler_session_id: parent.id });

	expect(await runtime.decideAgentRequest(parent.id, task.id, "escalate")).toBe("task");
	const escalated = await db
		.selectFrom("tasks")
		.select(["handler_type", "handler_session_id"])
		.where("id", "=", task.id)
		.executeTakeFirstOrThrow();
	expect(escalated).toMatchObject({ handler_type: "user", handler_session_id: null });
	expect(await runtime.pendingAgentRequests(parent.id)).toHaveLength(0);

	await cluster.decide(task.id, {
		decision: "rejected",
		by: { type: "user", id: owner.userId },
		at: new Date().toISOString(),
	});
	const done = await db
		.selectFrom("tasks")
		.select(["handler_type", "handler_session_id"])
		.where("id", "=", task.id)
		.executeTakeFirstOrThrow();
	expect(done).toMatchObject({ handler_type: null, handler_session_id: null });
	await waitFor("idle after the user decision", async () =>
		(await sessionStateOf(db, child.id)) === "idle" ? true : undefined,
	);
});

it("a task from a root session waits for its owner, not its agent", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "ask" });
	const task = await execTask([root.id]);
	const row = await db
		.selectFrom("tasks")
		.select(["root_session_id", "handler_type", "handler_session_id"])
		.where("id", "=", task.id)
		.executeTakeFirstOrThrow();
	expect(row).toMatchObject({ root_session_id: root.id, handler_type: "user", handler_session_id: null });
	expect(await runtime.pendingAgentRequests(root.id)).toHaveLength(0);
	await cluster.decide(task.id, {
		decision: "rejected",
		by: { type: "user", id: owner.userId },
		at: new Date().toISOString(),
	});
});

it("hands a Yolo root's subagent approval to the root agent, not the user", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(root.id, "root-route-child", { default: "require-approval", rules: [] });
	// The root is woken with follow-up inputs; their answers are irrelevant to the routing.
	faux.setResponses([
		fauxAssistantMessage([fauxText("noted")]),
		fauxAssistantMessage([fauxText("noted")]),
		fauxAssistantMessage([fauxText("noted")]),
	]);
	try {
		const approved = await execTask([root.id, child.id]);
		expect(approved.state).toBe("awaiting_approval");
		const request = await waitFor("the root's first request", async () =>
			(await runtime.pendingAgentRequests(root.id)).find((r) => r.id === approved.id),
		);
		expect(request).toMatchObject({ kind: "task", sessionId: child.id });
		const waiting = await db
			.selectFrom("tasks")
			.select(["handler_type", "handler_session_id"])
			.where("id", "=", approved.id)
			.executeTakeFirstOrThrow();
		expect(waiting).toMatchObject({ handler_type: "agent", handler_session_id: root.id });
		expect((await pendingForOwner()).tasks.map((t) => t.id)).not.toContain(approved.id);

		expect(await runtime.decideAgentRequest(root.id, approved.id, "approve", "looks fine")).toBe("task");
		expect((await cluster.getTask(approved.id))?.approval?.decision).toMatchObject({
			by: { type: "session", id: root.id },
		});

		const denied = await execTask([root.id, child.id]);
		await waitFor("the root's second request", async () =>
			(await runtime.pendingAgentRequests(root.id)).find((r) => r.id === denied.id),
		);
		expect((await pendingForOwner()).tasks.map((t) => t.id)).not.toContain(denied.id);
		expect(await runtime.decideAgentRequest(root.id, denied.id, "deny", "too risky")).toBe("task");
		const rejected = (await cluster.getTask(denied.id)) as TaskView;
		expect(rejected.state).toBe("rejected");
		expect(rejected.errorMessage).toBe("too risky");
	} finally {
		await runtime.abort(root.id).catch(() => {});
	}
});

it("leaves an Ask root's subagent approval with the user", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "ask" });
	const child = await subagent(root.id, "ask-root-child", { default: "require-approval", rules: [] });
	const task = await execTask([root.id, child.id]);
	const row = await db
		.selectFrom("tasks")
		.select(["handler_type", "handler_session_id"])
		.where("id", "=", task.id)
		.executeTakeFirstOrThrow();
	// The root's own effective result is require-approval, so no ancestor allows it.
	expect(row).toMatchObject({ handler_type: "user", handler_session_id: null });
	await new Promise((r) => setTimeout(r, 200));
	expect(await runtime.pendingAgentRequests(root.id)).toHaveLength(0);
	expect((await pendingForOwner()).tasks.map((t) => t.id)).toContain(task.id);
	const res = await decideAsOwner(`/api/tasks/${task.id}/approval`, { decision: "reject", reason: "no" });
	expect(res.status).toBe(200);
	expect((await cluster.getTask(task.id))?.state).toBe("rejected");
});

it("sends a request the root agent escalates back to the user", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(root.id, "root-escalate-child", { default: "require-approval", rules: [] });
	faux.setResponses([fauxAssistantMessage([fauxText("noted")])]);
	try {
		const task = await execTask([root.id, child.id]);
		await waitFor("the root's request", async () =>
			(await runtime.pendingAgentRequests(root.id)).find((r) => r.id === task.id),
		);
		expect(await runtime.decideAgentRequest(root.id, task.id, "escalate")).toBe("task");
		const escalated = await db
			.selectFrom("tasks")
			.select(["handler_type", "handler_session_id"])
			.where("id", "=", task.id)
			.executeTakeFirstOrThrow();
		expect(escalated).toMatchObject({ handler_type: "user", handler_session_id: null });
		expect((await approvalOf(task.id))?.agent).toEqual({ session: root.id, state: "escalated" });
		expect(await runtime.pendingAgentRequests(root.id)).toHaveLength(0);
		expect((await pendingForOwner()).tasks.map((t) => t.id)).toContain(task.id);
		const res = await decideAsOwner(`/api/tasks/${task.id}/approval`, { decision: "reject", reason: "no" });
		expect(res.status).toBe(200);
	} finally {
		await runtime.abort(root.id).catch(() => {});
	}
});

it("hands a subagent group's approval to the root agent too", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(root.id, "root-group-child", { default: "require-approval", rules: [] });
	faux.setResponses([fauxAssistantMessage([fauxText("noted")])]);
	try {
		const id = await execGroup([root.id, child.id]);
		const request = await waitFor("the root's group request", async () =>
			(await runtime.pendingAgentRequests(root.id)).find((r) => r.id === id),
		);
		expect(request).toMatchObject({ kind: "task_group", sessionId: child.id });
		const waiting = await db
			.selectFrom("task_groups")
			.select(["handler_type", "handler_session_id"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(waiting).toMatchObject({ handler_type: "agent", handler_session_id: root.id });
		expect((await pendingForOwner()).taskGroups.map((g) => g.id)).not.toContain(id);

		expect(await runtime.decideAgentRequest(root.id, id, "approve", "fine")).toBe("task_group");
		const done = await groups.wait(id, 10000);
		expect(done?.state).toBe("finished");
		expect(done?.tasks.every((t) => t.errorCode === "node_offline")).toBe(true);
	} finally {
		await runtime.abort(root.id).catch(() => {});
	}
});

it("stops a request routed to a root's agent with the root", async () => {
	const root = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(root.id, "root-stop-child", { default: "require-approval", rules: [] });
	faux.setResponses([fauxAssistantMessage([fauxText("noted")])]);
	const task = await execTask([root.id, child.id]);
	await waitFor("the root's request", async () =>
		(await runtime.pendingAgentRequests(root.id)).find((r) => r.id === task.id),
	);
	await runtime.abort(root.id, owner);
	const stopped = (await cluster.getTask(task.id)) as TaskView;
	expect(stopped.state).toBe("cancelled");
	expect(stopped.errorMessage).toBe("the session was stopped");
	expect(await runtime.pendingAgentRequests(root.id)).toHaveLength(0);
});

it("stopping a session stops its subagents", async () => {
	const parent = await runtime.createSession(owner, { model: model(), rulePreset: "yolo" });
	const child = await subagent(parent.id, "cancel-child", { default: "inherit", rules: [] });
	faux.setResponses([fauxAssistantMessage([fauxText("never seen")])]);
	await runtime.startSubagent(child.id, "long work", "subagent:cancel-child");
	await runtime.abort(parent.id, owner);
	const result = await runtime.waitSubagent(child.id);
	expect(result.status).toBe("unanswered");
});

it("does not create a subagent when the quota is used up and the call is denied", async () => {
	const parent = await runtime.createSession(owner, {
		model: model(),
		rulePreset: "yolo",
		title: "quota subagent",
		budgetRemaining: 1,
	});
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("subagent", { task: "should not start" }, { id: "quota-subagent" })], {
			stopReason: "toolUse",
		}),
	]);
	const submission = await runtime.submit(parent.id, owner, "delegate", "quota-subagent");
	await waitFor("the parent's quota wait", async () =>
		(await sessionStateOf(db, parent.id)) === "awaiting" ? true : undefined,
	);
	expect(await runtime.decideRootQuota(parent.id, "deny")).toContain(parent.id);
	const settled = await waitSubmission(runtime, parent.id, submission);
	expect(settled.status).toBe("done");
	// The guard paused before createSubagent, so no child session exists.
	expect(await db.selectFrom("sessions").select("id").where("parent_session_id", "=", parent.id).execute()).toEqual([]);
	expect(faux.getPendingResponseCount()).toBe(0);
});
