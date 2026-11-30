import type { TaskSpec } from "@crh/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApiToken } from "../src/auth/api-tokens.ts";
import { Cluster, type TaskView } from "../src/cluster/cluster.ts";
import { checkUserNodeAccess, createNodeAccessGrant } from "../src/cluster/node-access.ts";
import { createNodeGroup, setNodeGroupMembers } from "../src/cluster/node-groups.ts";
import { TaskGroups } from "../src/cluster/task-groups.ts";
import type { Db } from "../src/storage/db.ts";
import { defaultOrgId } from "../src/storage/org.ts";
import { createUser } from "../src/users/service.ts";
import { addUserGroupMember, createUserGroup } from "../src/users/user-groups.ts";
import { newId } from "../src/util/id.ts";
import { type App, call, login, makeApp } from "./helpers/api.ts";
import { describeBackends, openTestDb } from "./helpers/db.ts";

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

/**
 * Task visibility (doc/design/access-control.md): only the user's relation to the task matters. Administrators
 * see all, the on_behalf_of user keeps seeing their task after losing node access, session-sharing viewers see
 * the session's tasks, and node access never reveals another user's task.
 */
describeBackends("task visibility", (backend) => {
	let db: Db;
	let app: App;
	let cluster: Cluster;
	let groups: TaskGroups;
	let aliceId: string;
	let bobId: string;
	let aliceCookie: string;
	let bobCookie: string;
	let rootCookie: string;
	let rootId: string;
	let nodeId: string;

	const spec: TaskSpec = { kind: "exec", command: { argv: ["true"] }, env: {}, cwd: "", stdin: null };

	const addNode = async (): Promise<string> => {
		const id = newId();
		const now = new Date().toISOString();
		await db
			.insertInto("nodes")
			.values({
				id,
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
		return id;
	};

	const grant = async (userId: string, targetId = nodeId): Promise<void> => {
		await db
			.insertInto("node_access_grants")
			.values({
				id: newId(),
				org_id: await defaultOrgId(db),
				grantee_type: "user",
				grantee_id: userId,
				target_type: "node",
				target_id: targetId,
				created_by_user_id: userId,
				created_at: new Date().toISOString(),
			})
			.execute();
	};

	const makeTask = (actor: { type: "user" | "session"; id: string; onBehalfOfUserId: string }) =>
		cluster.createTask({ nodeId, spec, actor });

	const getTask = async (cookie: string, id: string) => {
		const res = await call(app, `/api/tasks/${id}`, { cookie });
		return { status: res.status, body: (await res.json()) as { task?: TaskView } };
	};

	const listTasks = async (cookie: string) => {
		const res = await call(app, "/api/tasks", { cookie });
		return (await res.json()) as { items: TaskView[] };
	};

	beforeEach(async () => {
		db = await openTestDb(backend);
		cluster = new Cluster(db, { nodeOfflineGraceMs: 10 });
		groups = new TaskGroups(db, cluster, {});
		app = makeApp(db, undefined, { cluster, taskGroups: groups });
		const alice = await createUser(db, { username: "alice", kind: "member", password: "password-123" });
		const bob = await createUser(db, { username: "bob", kind: "member", password: "password-123" });
		rootId = (await createUser(db, { username: "root", kind: "admin", password: "password-123" })).id;
		aliceId = alice.id;
		bobId = bob.id;
		aliceCookie = await login(app, "alice", "password-123");
		bobCookie = await login(app, "bob", "password-123");
		rootCookie = await login(app, "root", "password-123");
		nodeId = await addNode();
		await grant(aliceId);
		await grant(bobId);
	});
	afterEach(async () => {
		await cluster.close();
		await db.destroy();
	});

	it("shows the owner's task after the node grant is removed, and never another user's task", async () => {
		const task = await makeTask({ type: "user", id: aliceId, onBehalfOfUserId: aliceId });
		expect((await getTask(aliceCookie, task.id)).status).toBe(200);
		// bob may access the same node, but that says nothing about alice's task.
		expect((await getTask(bobCookie, task.id)).status).toBe(404);
		expect((await listTasks(bobCookie)).items.map((t) => t.id)).not.toContain(task.id);
		expect((await listTasks(rootCookie)).items.map((t) => t.id)).toContain(task.id);

		await db.deleteFrom("node_access_grants").where("grantee_id", "=", aliceId).execute();
		const after = await getTask(aliceCookie, task.id);
		expect(after.status).toBe(200);
		expect(after.body.task?.id).toBe(task.id);
		expect((await listTasks(aliceCookie)).items.map((t) => t.id)).toContain(task.id);
	});

	it("shows a session's task to a user the session is shared with", async () => {
		const sessionId = newId();
		const now = new Date().toISOString();
		await db
			.insertInto("sessions")
			.values({
				id: sessionId,
				org_id: await defaultOrgId(db),
				owner_user_id: aliceId,
				conversation_id: `conv-${sessionId}`,
				parent_session_id: null,
				root_session_id: sessionId,
				title: "shared",
				model: JSON.stringify({ provider: "faux", modelId: "faux" }),
				status: "active",
				created_at: now,
				updated_at: now,
				archived_at: null,
				quota_tokens: null,
				state: "idle",
				state_changed_at: now,
			})
			.execute();
		await db
			.insertInto("shares")
			.values({
				id: newId(),
				org_id: await defaultOrgId(db),
				resource_type: "session",
				resource_id: sessionId,
				grantee_type: "user",
				grantee_id: bobId,
				access: "view",
				created_by_user_id: aliceId,
				created_at: now,
			})
			.execute();
		const task = await makeTask({ type: "session", id: sessionId, onBehalfOfUserId: aliceId });
		expect((await getTask(bobCookie, task.id)).status).toBe(200);
		// The shared session reaches the task by id; the global list stays the "(a)/(b)" list.
		expect((await listTasks(bobCookie)).items.map((t) => t.id)).not.toContain(task.id);
		expect((await getTask(aliceCookie, task.id)).status).toBe(200);
	});

	it("cancels as the owner, not as another user with node access", async () => {
		const task = await makeTask({ type: "user", id: aliceId, onBehalfOfUserId: aliceId });
		const res = await call(app, `/api/tasks/${task.id}/cancel`, { cookie: aliceCookie, body: {} });
		expect(res.status).toBe(200);
		expect((await getTask(bobCookie, task.id)).status).toBe(404);
	});

	const makeWaitingTask = async (userId: string, kind: "member" | "admin" = "member") => {
		const user = { sessionId: "s", userId, username: userId, kind };
		const { view: token } = await createApiToken(db, user, { name: "t", rulePreset: "ask" });
		const task = await cluster.createTask({
			nodeId,
			spec,
			chain: [{ type: "api_token", id: token.id }],
			actor: { type: "api_token", id: token.id, onBehalfOfUserId: userId },
		});
		expect(task.state).toBe("awaiting_approval");
		return task;
	};

	it("ends a task waiting for approval with node_access_revoked when the grant is removed", async () => {
		const task = await makeWaitingTask(aliceId);
		await db.deleteFrom("node_access_grants").where("grantee_id", "=", aliceId).execute();
		await cluster.decide(task.id, {
			decision: "approved",
			by: { type: "user", id: aliceId, onBehalfOfUserId: aliceId },
			at: new Date().toISOString(),
		});
		const after = (await cluster.getTask(task.id)) as TaskView;
		expect(after.state).toBe("errored");
		expect(after.errorCode).toBe("node_access_revoked");
		expect(after.errorMessage).toMatch(/access to the node was revoked/);
	});
	it("ends a pending task when its last node grant is deleted through the API", async () => {
		const task = await makeWaitingTask(aliceId);
		const grant = await db
			.selectFrom("node_access_grants")
			.select("id")
			.where("grantee_id", "=", aliceId)
			.executeTakeFirstOrThrow();
		const response = await call(app, `/api/node-access-grants/${grant.id}`, {
			method: "DELETE",
			body: {},
			cookie: rootCookie,
		});
		expect(response.status).toBe(200);
		expect(await cluster.getTask(task.id)).toMatchObject({ state: "errored", errorCode: "node_access_revoked" });
	});
	it.each(["remove membership", "delete group"] as const)(
		"ends only work without another grant when administrators %s",
		async (route) => {
			const group = await createUserGroup(db, "operators");
			await addUserGroupMember(db, group.id, aliceId);
			await addUserGroupMember(db, group.id, bobId);
			await createNodeAccessGrant(db, {
				orgId: await defaultOrgId(db),
				granteeType: "user_group",
				granteeId: group.id,
				targetType: "node",
				targetId: nodeId,
				createdByUserId: rootId,
			});
			await db.deleteFrom("node_access_grants").where("grantee_id", "=", aliceId).execute();
			const groupOnly = await makeWaitingTask(aliceId);
			const withDirectGrant = await makeWaitingTask(bobId);
			const path = `/api/user-groups/${group.id}`;
			const response = await call(app, route === "delete group" ? path : `${path}/members/${aliceId}`, {
				method: "DELETE",
				body: {},
				cookie: rootCookie,
			});
			expect(response.status).toBe(200);
			expect(await cluster.getTask(groupOnly.id)).toMatchObject({ state: "errored", errorCode: "node_access_revoked" });
			expect(await cluster.getTask(withDirectGrant.id)).toMatchObject({ state: "awaiting_approval" });
		},
	);

	it("ends an administrator's waiting work on an ungranted node when the administrator is demoted", async () => {
		const user = await createUser(db, { username: "demoted", kind: "admin", password: "password-123" });
		const task = await makeWaitingTask(user.id, "admin");
		const response = await call(app, `/api/users/${user.id}`, {
			method: "PATCH",
			body: { kind: "member" },
			cookie: rootCookie,
		});
		expect(response.status).toBe(200);
		expect(await cluster.getTask(task.id)).toMatchObject({ state: "errored", errorCode: "node_access_revoked" });
	});
	it("keeps waiting work with a direct grant when a node is removed from a granted group", async () => {
		const orgId = await defaultOrgId(db);
		const group = await createNodeGroup(db, orgId, "operators");
		await setNodeGroupMembers(db, group.id, [nodeId]);
		const users = await createUserGroup(db, "node-group-users");
		await addUserGroupMember(db, users.id, aliceId);
		await addUserGroupMember(db, users.id, bobId);
		await createNodeAccessGrant(db, {
			orgId,
			granteeType: "user_group",
			granteeId: users.id,
			targetType: "node_group",
			targetId: group.id,
			createdByUserId: rootId,
		});
		await db.deleteFrom("node_access_grants").where("grantee_id", "=", aliceId).execute();
		const groupOnly = await makeWaitingTask(aliceId);
		const withDirectGrant = await makeWaitingTask(bobId);
		const response = await call(app, `/api/node-groups/${group.id}/members`, {
			method: "PUT",
			body: { nodeIds: [] },
			cookie: rootCookie,
		});
		expect(response.status).toBe(200);
		expect(await cluster.getTask(groupOnly.id)).toMatchObject({ state: "errored", errorCode: "node_access_revoked" });
		expect(await cluster.getTask(withDirectGrant.id)).toMatchObject({ state: "awaiting_approval" });
	});

	it("checks repeated and unique access pairs in bounded batches", async () => {
		let queries = 0;
		const countedDb = db.withPlugin({
			transformQuery({ node }) {
				queries++;
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		const allowed = await checkUserNodeAccess(countedDb, [
			...Array.from({ length: 1000 }, () => ({ userId: aliceId, nodeId })),
			...Array.from({ length: 200 }, (_, index) => ({ userId: aliceId, nodeId: `missing-${index}` })),
		]);
		expect(queries).toBe(2);
		expect(allowed(aliceId, nodeId)).toBe(true);
		expect(allowed(aliceId, "missing-199")).toBe(false);
	});
});
