import { createHash } from "node:crypto";
import { generateKeyPair } from "@crh/noise";
import {
	type Authorization,
	authorizationCodec,
	COSIGN_NAMESPACE,
	type CosignPayload,
	cosignTicketCodec,
	decodeAuthorizationPayload,
	decode as decodeCbor,
	decodeCosignPayload,
	encode as encodeCbor,
	type Facts,
	RemoteError,
	type Signature,
	type TaskSpec,
	type TaskStart,
	type TrustEntry,
	type TrustSummary,
} from "@crh/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Audit } from "../src/audit/audit.ts";
import { claimOwnerAuthorization } from "../src/cluster/authorization/owner-authorizations.ts";
import { Cluster, EMPTY_INPUT_REF } from "../src/cluster/cluster.ts";
import { ClusterCore } from "../src/cluster/core.ts";
import type { ServerIdentity } from "../src/cluster/identity.ts";
import { createNodeGroup, setNodeGroupsForNode } from "../src/cluster/node-groups.ts";
import type { NodeRow } from "../src/cluster/nodes.ts";
import { TaskGroups, type TaskGroupView } from "../src/cluster/task-groups.ts";
import { trustDigest } from "../src/cluster/trust.ts";
import { bindMasterKey, MasterKey } from "../src/keys/master-key.ts";
import { authzEntryFromTrust, decide } from "../src/privilege/authz.ts";
import {
	type AuthorizationSigningKey,
	type AuthorizationSigningKeyStore,
	loadAuthorizationSigningKeys,
} from "../src/privilege/key.ts";
import { type AuthorizationCommand, buildAuthorization, specSha256 } from "../src/privilege/payload.ts";
import { REGISTER_NAMESPACE, signSshsig, verifySshsig } from "../src/privilege/sshsig.ts";
import type { Db } from "../src/storage/db.ts";
import { defaultOrgId } from "../src/storage/org.ts";
import { createUser } from "../src/users/service.ts";
import { newId } from "../src/util/id.ts";
import { type FakeCrha, handshakeInit, TestAgentServer, waitFor } from "./helpers/agent.ts";
import { type App, call, login, makeApp } from "./helpers/api.ts";
import { createSshKey, type TestSshKey } from "./helpers/authenticator.ts";
import { openTestDb } from "./helpers/db.ts";
import { registerSshCredential } from "./helpers/signing-credentials.ts";

const WEBAUTHN = { rpId: "crh.example.com", rpName: "ClusterRightHand", origins: ["https://crh.example.com"] };

const EXEC: TaskSpec = {
	kind: "exec",
	command: { argv: ["systemctl", "restart", "nginx"] },
	env: {},
	cwd: "",
	stdin: null,
};

const IDENTITIES = {
	unprivileged: { uid: 998, gid: 998, user: "crha" },
	privileged: { uid: 0, gid: 0, user: "root" },
};

const START = { tasks: [], taskKinds: [] };
const HOUR = 3_600_000;

/** The cosign ticket a task.start carries: its decoded payload, the payload bytes and the SSHSIG blobs. */
function ticketOf(start: TaskStart): { payload: CosignPayload; payloadBytes: Uint8Array; blobs: Uint8Array[] } {
	if (!start.cosign) throw new Error(`task.start of ${start.taskId} carries no cosign ticket`);
	const ticket = cosignTicketCodec.decode(decodeCbor(start.cosign));
	return {
		payload: decodeCosignPayload(ticket.payload),
		payloadBytes: ticket.payload,
		blobs: ticket.signatures.flatMap((signature) => (signature.kind === "sshsig" ? [signature.blob] : [])),
	};
}

describe("user authorizations", () => {
	let db: Db;
	let audit: Audit;
	let cluster: Cluster;
	let agents: TestAgentServer;
	let signing: AuthorizationSigningKey;
	let signingKeys: AuthorizationSigningKeyStore;
	let app: App;
	let owner: { userId: string; cookie: string };
	let other: { userId: string; cookie: string };
	let adminCookie: string;
	let ownerKey: TestSshKey;
	let otherKey: TestSshKey;

	beforeEach(async () => {
		db = await openTestDb("sqlite");
		const masterKey = MasterKey.generate();
		await bindMasterKey(db, masterKey);
		signingKeys = await loadAuthorizationSigningKeys(db, masterKey);
		const newest = signingKeys.newest;
		if (!newest) throw new Error("missing signing key");
		signing = newest;
		audit = new Audit(db);
		cluster = new Cluster(db, {
			signingKeys,
			audit,
			clockWarnMs: 60_000,
			// Long enough that a submission which returned before the grace visibly did not wait it out.
			nodeOfflineGraceMs: 1_000,
		});
		const identity: ServerIdentity = { keyPair: generateKeyPair(), fingerprint: "test-fingerprint" };
		agents = await TestAgentServer.start(db, identity, cluster);
		const ownerUser = await createUser(db, { username: "owner", kind: "member", password: "password-123" });
		const otherUser = await createUser(db, { username: "other", kind: "member", password: "password-123" });
		await createUser(db, { username: "admin", kind: "admin", password: "password-123" });
		app = makeApp(db, undefined, {
			cluster,
			audit,
			signingKeys,
			webauthn: WEBAUTHN,
			clockWarnMs: 60_000,
			serverFingerprint: "test-server",
		});
		owner = { userId: ownerUser.id, cookie: await login(app, "owner", "password-123") };
		other = { userId: otherUser.id, cookie: await login(app, "other", "password-123") };
		adminCookie = await login(app, "admin", "password-123");
		ownerKey = createSshKey("ssh-ed25519");
		otherKey = createSshKey("ssh-ed25519");
		await addSshSigningCredential(ownerKey, owner.cookie);
		await addSshSigningCredential(otherKey, other.cookie);
	});

	afterEach(async () => {
		await cluster.close();
		await agents.close();
		await db.destroy();
	});

	async function addSshSigningCredential(key: TestSshKey, cookie: string): Promise<void> {
		const res = await registerSshCredential(app, cookie, key, "test");
		expect(res.status).toBe(201);
	}

	const addNode = async (name: string, key: Uint8Array): Promise<NodeRow> => {
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		await db
			.insertInto("nodes")
			.values({
				id,
				org_id: await defaultOrgId(db),
				name,
				name_key: name.toLowerCase(),
				transport: "client",
				status: "active",
				public_key: Buffer.from(key).toString("base64"),
				hostname: name,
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
				id: crypto.randomUUID(),
				org_id: await defaultOrgId(db),
				grantee_type: "user",
				grantee_id: owner.userId,
				target_type: "node",
				target_id: id,
				created_by_user_id: owner.userId,
				created_at: now,
			})
			.execute();
		return (await db.selectFrom("nodes").selectAll().where("id", "=", id).executeTakeFirstOrThrow()) as NodeRow;
	};

	/** Connects a fake crha that reports `forward` and pushes `summary`. */
	const connect = async (
		name: string,
		summary: (nodeId: string) => TrustSummary,
	): Promise<{ node: NodeRow; crha: FakeCrha; key: ReturnType<typeof generateKeyPair> }> => {
		const key = generateKeyPair();
		const node = await addNode(name, key.publicKey);
		const crha = await agents.connect(key, handshakeInit());
		expect(await crha.peer.request("hello", { ...START, privilegedMode: "forward" })).toEqual({ acks: [] });
		await waitFor("link ready", () => cluster.isConnected(node.id));
		const report = summary(node.id);
		crha.trust({ kind: "ok", summary: report });
		await waitFor("trust stored", async () => {
			const row = await db.selectFrom("nodes").select("trust_digest").where("id", "=", node.id).executeTakeFirst();
			return row?.trust_digest === trustDigest(report);
		});
		return { node, crha, key };
	};

	const summaryOf = (nodeId: string, trust: TrustEntry[], aliases: string[] = []): TrustSummary => ({
		nodeId,
		aliases,
		clockSkewMs: 60_000,
		identities: IDENTITIES,
		trust,
		localWindow: { kind: "closed" },
	});

	const sshEntry = (name: string, role: TrustEntry["role"], overrides: Partial<TrustEntry> = {}): TrustEntry => ({
		name,
		source: "local",
		role,
		key: { kind: "sshsig", publicKey: `ssh-ed25519 AAAA${name}`, fingerprint: `SHA256:${name}` },
		kinds: ["execute"],
		requireSpec: false,
		requireTask: false,
		requireUv: false,
		maxTtlMs: null,
		allow: [],
		deny: [],
		envAllow: [],
		...overrides,
	});

	/** A user trust entry for the owner's SSH key, allowed to restart nginx. */
	const ownerEntry = (overrides: Partial<TrustEntry> = {}): TrustEntry =>
		sshEntry("alice", "user", {
			key: { kind: "sshsig", publicKey: ownerKey.line, fingerprint: ownerKey.fingerprint },
			maxTtlMs: 24 * HOUR,
			allow: [{ method: "exec", match: "prefix", pattern: "systemctl restart " }],
			...overrides,
		});

	/** The other user's SSH key, allowed to restart nginx. */
	const otherEntry = (overrides: Partial<TrustEntry> = {}): TrustEntry =>
		sshEntry("bob", "user", {
			key: { kind: "sshsig", publicKey: otherKey.line, fingerprint: otherKey.fingerprint },
			maxTtlMs: 24 * HOUR,
			allow: [{ method: "exec", match: "prefix", pattern: "systemctl restart " }],
			...overrides,
		});

	/** One of crhs's keys, allowed to restart nginx (and to cosign). */
	const crhsTrustEntryFor = (
		key: AuthorizationSigningKey,
		name: string,
		overrides: Partial<TrustEntry> = {},
	): TrustEntry =>
		sshEntry(name, "crhs", {
			key: { kind: "sshsig", publicKey: key.authorizedKey, fingerprint: key.fingerprint },
			kinds: ["execute", "cosign"],
			requireSpec: true,
			maxTtlMs: 5 * 60 * 1000,
			allow: [{ method: "exec", match: "prefix", pattern: "systemctl restart " }],
			...overrides,
		});

	/** crhs's first key, allowed to restart nginx (and to cosign). */
	const crhsTrustEntry = (overrides: Partial<TrustEntry> = {}): TrustEntry =>
		crhsTrustEntryFor(signing, "crhs", overrides);

	const actor = () => ({ type: "user" as const, id: owner.userId, onBehalfOfUserId: owner.userId });

	const createPrivileged = async (nodeId: string) =>
		cluster.createTask({ nodeId, spec: EXEC, privileged: true, actor: actor() });

	const taskView = async (id: string) => {
		const view = await cluster.getTask(id);
		if (!view) throw new Error(`task ${id} disappeared`);
		return view;
	};

	const waitState = (id: string, state: string, extra?: (view: Awaited<ReturnType<typeof taskView>>) => boolean) =>
		waitFor(`${state} ${id}`, async () => {
			const view = await taskView(id);
			return view.state === state && (!extra || extra(view)) ? view : undefined;
		});

	const pendingFor = async (
		taskId: string,
		cookie = owner.cookie,
	): Promise<{
		phase: "preparing" | "waiting" | "ended";
		authorization: Record<string, unknown> | null;
	}> => {
		const res = await call(app, `/api/tasks/${taskId}/authorization`, { cookie });
		expect(res.status).toBe(200);
		return (await res.json()) as {
			phase: "preparing" | "waiting" | "ended";
			authorization: Record<string, unknown> | null;
		};
	};

	interface PendingSign {
		id: string;
		payload: string;
		decoded: Record<string, unknown>;
		challenge: string;
		deadline: string;
		taskIds: string[];
		attempt: number;
		passkeys: unknown[];
	}

	/** The sign option's payload of an owner authorization view. */
	const signOf = (authorization: Record<string, unknown> | null | undefined): PendingSign => {
		const options = (authorization?.options ?? []) as { kind: string; payload?: PendingSign }[];
		const sign = options.find((option) => option.kind === "sign");
		if (!sign?.payload) throw new Error("missing sign payload");
		return sign.payload;
	};

	/** Signs payload bytes with an SSH key and wraps the authorization as `crhu sign` prints it. */
	const signedAuthorization = (payload: Uint8Array, key: TestSshKey = ownerKey): string => {
		const signature: Signature = { kind: "sshsig", blob: signSshsig(key.privateKey, key.blob, payload) };
		const authorization: Authorization = { payload, signatures: [signature] };
		return Buffer.from(encodeCbor(authorizationCodec.encode(authorization))).toString("base64");
	};

	const submit = (authorization: string, cookie = owner.cookie) =>
		call(app, "/api/authorizations", { cookie, body: { authorization } });

	const seedReusable = async (input: {
		nodes: string[];
		issuer?: string;
		/** The command restriction; `EXEC` by default. */
		command?: AuthorizationCommand;
	}): Promise<string> => {
		const deadlineMs = Date.now() + HOUR;
		const built = buildAuthorization({
			nodes: input.nodes,
			command: input.command ?? { specSha256: specSha256(EXEC) },
			issuedAtMs: Date.now(),
			deadlineMs,
			taskIds: null,
		});
		const signature: Signature = { kind: "sshsig", blob: signSshsig(ownerKey.privateKey, ownerKey.blob, built.bytes) };
		await db
			.insertInto("authorizations")
			.values({
				id: built.id,
				org_id: await defaultOrgId(db),
				payload: Buffer.from(built.bytes).toString("base64"),
				signatures: JSON.stringify([{ kind: "sshsig", blob: Buffer.from(signature.blob).toString("base64") }]),
				issuer_user_id: input.issuer ?? owner.userId,
				task_ids: null,
				deadline: new Date(deadlineMs).toISOString(),
				created_at: new Date().toISOString(),
			})
			.execute();
		return built.id;
	};

	const auditRows = (action: string) =>
		db.selectFrom("audit_events").selectAll().where("action", "=", action).orderBy("seq").execute();

	it("parks a task with a stable payload and dispatches it when the owner signs", async () => {
		const { node, crha } = await connect("pending-1", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		expect(crha.starts).toHaveLength(0);

		const { phase, authorization } = await pendingFor(task.id);
		expect(phase).toBe("waiting");
		expect(authorization).not.toBeNull();
		const pending = signOf(authorization);
		const payloadBytes = new Uint8Array(Buffer.from(pending.payload, "base64"));
		expect(pending.id).toBe(createHash("sha256").update(payloadBytes).digest("hex"));
		expect(pending.taskIds).toEqual([task.id]);
		expect(pending.attempt).toBe(1);
		expect(pending.decoded).toMatchObject({
			nodes: [node.id],
			taskIds: [task.id],
			attempt: 1,
			command: { match: "spec", specSha256: Buffer.from(specSha256(EXEC)).toString("hex") },
		});
		expect(pending.challenge).toBe(
			Buffer.from(createHash("sha256").update("crh-auth-v1\0").update(payloadBytes).digest()).toString("base64url"),
		);
		expect(new Date(pending.deadline).getTime() - Date.now()).toBeGreaterThan(23.9 * HOUR);
		expect(pending.passkeys).toEqual([]);
		const options = (authorization as { options: { kind: string; fingerprints?: string[] }[] }).options;
		expect(options.map((option) => option.kind)).toEqual(["sign"]);
		// The matching SSH credential is named as a hint for `crhu sign`; it is not a trust decision.
		expect(options[0]?.fingerprints).toEqual([ownerKey.fingerprint]);

		// Only the owner may read the payload; an administrator with access gets a 403.
		const forbidden = await call(app, `/api/tasks/${task.id}/authorization`, { cookie: adminCookie });
		expect(forbidden.status).toBe(403);
		const stranger = await call(app, `/api/tasks/${task.id}/authorization`, { cookie: other.cookie });
		expect(stranger.status).toBe(404);

		// A new Cluster over the same database reads the same persisted payload (nothing is in memory).
		const restarted = new Cluster(db, { authorizationKey: signing });
		const restartedApp = makeApp(db, undefined, { cluster: restarted, authorizationKey: signing });
		const again = (await (
			await call(restartedApp, `/api/tasks/${task.id}/authorization`, { cookie: owner.cookie })
		).json()) as { phase: string; authorization: Record<string, unknown> };
		restarted.close();
		expect(again.phase).toBe("waiting");
		expect(signOf(again.authorization)).toMatchObject({ id: pending.id, payload: pending.payload });

		const res = await submit(signedAuthorization(payloadBytes));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ authorization: { id: pending.id } });

		await waitFor("task.start", () => crha.starts.length === 1);
		const start = crha.starts[0];
		if (!start) throw new Error("missing task.start");
		expect(start).toMatchObject({ taskId: task.id, attempt: 1, privileged: true });
		expect(start.authorizations).toHaveLength(1);
		const wire = authorizationCodec.decode(decodeCbor(start.authorizations[0] as Uint8Array));
		expect(Buffer.from(wire.payload)).toEqual(Buffer.from(payloadBytes));
		if (wire.signatures[0]?.kind !== "sshsig") throw new Error("expected an SSH signature");
		expect(verifySshsig(ownerKey.line, wire.payload, wire.signatures[0].blob)).toMatchObject({ valid: true });
		const summary = summaryOf(node.id, [ownerEntry()]);
		const decision = decide({
			now: Date.now(),
			clockSkewMs: summary.clockSkewMs,
			nodeId: node.id,
			aliases: summary.aliases,
			trust: summary.trust.map(authzEntryFromTrust),
			task: { id: task.id, attempt: 1, spec: EXEC },
			authorization: {
				payload: wire.payload,
				decoded: decodeAuthorizationPayload(wire.payload),
				signatures: [{ entry: authzEntryFromTrust(summary.trust[0] as TrustEntry), valid: true, userVerified: false }],
			},
			window: null,
		});
		expect(decision).toMatchObject({ result: "accepted", entry: "alice" });

		const running = await waitState(task.id, "running");
		expect(running.authorization).toMatchObject({
			dispatchedPath: "user",
			payloadId: pending.id,
			attempt: 1,
			options: [],
		});
		const stored = await db
			.selectFrom("authorizations")
			.selectAll()
			.where("id", "=", pending.id)
			.executeTakeFirstOrThrow();
		expect(stored).toMatchObject({ issuer_user_id: owner.userId });
		expect(JSON.parse(stored.task_ids as string)).toEqual([task.id]);
		await audit.flush();
		const submitted = await auditRows("authorization.submitted");
		expect(submitted).toHaveLength(1);
		expect(submitted[0]).toMatchObject({ target_type: "authorization", target_id: pending.id });

		// Once the task left the wait, the same endpoint says ended and carries no options, not preparing.
		expect(await pendingFor(task.id)).toMatchObject({ phase: "ended", authorization: null });
	});

	it("states a task's wait phase: preparing without a plan, waiting with one, ended after reject", async () => {
		const { node } = await connect("phase-1", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization", (view) => (view.authorization?.options.length ?? 0) > 0);
		expect(await pendingFor(task.id)).toMatchObject({ phase: "waiting" });

		// The task still waits, but its plan is not written (the first sync has not planned it): preparing.
		await db.updateTable("tasks").set({ authorization: null }).where("id", "=", task.id).execute();
		expect(await pendingFor(task.id)).toMatchObject({ phase: "preparing", authorization: null });

		// A rejection ends the wait; the endpoint must not mistake the missing plan for preparing again.
		const rejected = await call(app, `/api/tasks/${task.id}/authorization/reject`, { cookie: owner.cookie, body: {} });
		expect(rejected.status).toBe(200);
		await waitState(task.id, "rejected");
		expect(await pendingFor(task.id)).toMatchObject({ phase: "ended", authorization: null });
	});

	it("dispatches a signature submitted while the node was away once it reconnects within the grace", async () => {
		const { node, crha, key } = await connect("pending-offline", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		const pending = signOf((await pendingFor(task.id)).authorization);

		// The node goes away before the owner signs; the submission only stores the signature.
		crha.ws.close();
		await crha.closed;
		await waitFor("link detached", () => !cluster.isConnected(node.id));
		const submission = submit(signedAuthorization(new Uint8Array(Buffer.from(pending.payload, "base64"))));

		// It reconnects and reports the same trust summary: the stored signature is used, no re-signing.
		const second = await agents.connect(key, handshakeInit());
		expect(await second.peer.request("hello", { ...START, privilegedMode: "forward" })).toEqual({ acks: [] });
		await waitFor("link ready again", () => cluster.isConnected(node.id));
		second.trust({ kind: "ok", summary: summaryOf(node.id, [ownerEntry()]) });
		const res = await submission;
		expect(res.status).toBe(200);
		expect((await res.json()) as Record<string, unknown>).toEqual({
			authorization: { id: pending.id },
		});
		await waitFor("task.start after the reconnect", () => second.starts.length === 1);
		expect(second.starts[0]?.authorizations).toHaveLength(1);
		await waitState(task.id, "running");
	});

	it("syncs the other waiting tasks of a node despite a poison row", async () => {
		const { node, crha } = await connect("trust-poison", (id) => summaryOf(id, [ownerEntry()]));
		const poisoned = await createPrivileged(node.id);
		await waitState(poisoned.id, "awaiting_authorization");
		const stored = await createPrivileged(node.id);
		await waitState(stored.id, "awaiting_authorization");
		const replanned = await cluster.createTask({
			nodeId: node.id,
			spec: { ...EXEC, command: { argv: ["systemctl", "restart", "postgres"] } },
			privileged: true,
			actor: actor(),
		});
		await waitState(replanned.id, "awaiting_authorization");
		// The first task's stored spec is unreadable. Every sweep that looks at it throws for it.
		await db.updateTable("tasks").set({ spec: "not a task spec" }).where("id", "=", poisoned.id).execute();
		// The second task's signature is already stored: the stored-authorization phase dispatches it.
		await seedReusable({ nodes: [node.id] });

		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			crha.trust({ kind: "ok", summary: summaryOf(node.id, [ownerEntry(), crhsTrustEntry()]) });
			await waitState(stored.id, "running");
			await waitState(replanned.id, "running");
		} finally {
			error.mockRestore();
		}
		expect(crha.starts.map((start) => start.taskId).sort()).toEqual([stored.id, replanned.id].sort());
		// A task whose spec cannot be read can never be planned: its sync ends it instead of skipping it forever.
		expect(await taskView(poisoned.id)).toMatchObject({ state: "errored", errorCode: "invalid_spec" });
	});

	it("claims the tasks a submitted authorization covers when another task cannot be planned", async () => {
		const { node, crha } = await connect("submission-poison", (id) => summaryOf(id, [ownerEntry()]));
		const other = await connect("submission-poison-2", (id) => summaryOf(id, [ownerEntry()]));
		const poisoned = await createPrivileged(node.id);
		const covered = await createPrivileged(other.node.id);
		await waitState(poisoned.id, "awaiting_authorization");
		await waitState(covered.id, "awaiting_authorization");
		await db.updateTable("tasks").set({ spec: "not a task spec" }).where("id", "=", poisoned.id).execute();
		const built = buildAuthorization({
			nodes: [node.id, other.node.id],
			command: { specSha256: specSha256(EXEC) },
			issuedAtMs: Date.now(),
			deadlineMs: Date.now() + HOUR,
			taskIds: [poisoned.id, covered.id],
			attempt: 1,
		});
		const res = await submit(signedAuthorization(built.bytes));
		expect(res.status).toBe(200);
		// The poison task cannot be planned and ends; the covered task is still claimed and sent.
		await waitState(covered.id, "running");
		expect(other.crha.starts.map((start) => start.taskId)).toEqual([covered.id]);
		expect(crha.starts).toHaveLength(0);
		expect(await waitState(poisoned.id, "errored")).toMatchObject({ errorCode: "invalid_spec" });
	});

	it("ends instead of claiming a task whose stored spec cannot be read", async () => {
		const { node } = await connect("claim-poison", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		await db.updateTable("tasks").set({ spec: "not a task spec" }).where("id", "=", task.id).execute();
		const built = buildAuthorization({
			nodes: [node.id],
			command: { specSha256: specSha256(EXEC) },
			issuedAtMs: Date.now(),
			deadlineMs: Date.now() + HOUR,
			taskIds: [task.id],
			attempt: 1,
		});
		const signature: Signature = { kind: "sshsig", blob: signSshsig(ownerKey.privateKey, ownerKey.blob, built.bytes) };
		const row = await db.selectFrom("tasks").selectAll().where("id", "=", task.id).executeTakeFirstOrThrow();
		const core = new ClusterCore(db);
		// The claim runs in the task's turn, like the sync pass that makes it.
		const claim = await core.taskQueue.run(task.id, () =>
			claimOwnerAuthorization(core, row, node, {
				payload: built.payload,
				payloadBytes: built.bytes,
				signatures: [signature],
				id: built.id,
			}),
		);
		expect(claim).toBeNull();
		// Never `dispatched` with nothing to send: the task ends, since its spec can never be read.
		expect(await taskView(task.id)).toMatchObject({ state: "errored", errorCode: "invalid_spec" });
	});

	it("leaves a task on an absent node waiting after a submission, without its grace", async () => {
		const { node, crha } = await connect("pending-stays-offline", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		const pending = signOf((await pendingFor(task.id)).authorization);

		crha.ws.close();
		await crha.closed;
		await waitFor("link detached", () => !cluster.isConnected(node.id));
		const started = Date.now();
		const res = await submit(signedAuthorization(new Uint8Array(Buffer.from(pending.payload, "base64"))));
		expect(res.status).toBe(200);
		expect((await res.json()) as Record<string, unknown>).toEqual({ authorization: { id: pending.id } });
		// The sync does not wait for the node: it is done well before the one-second grace.
		await cluster.drain();
		expect(Date.now() - started).toBeLessThan(500);
		// The owner has nothing left to do: the task waits for its node, which the surfaces say.
		const after = await taskView(task.id);
		expect(after.state).toBe("awaiting_authorization");
		expect(after.authorization?.options).toEqual([{ kind: "awaiting_node" }]);
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect((await taskView(task.id)).state).toBe("awaiting_authorization");
	});

	it("adds a second signature of the same payload to the stored one and uses it", async () => {
		// The node trusts only the owner's second key.
		const second = createSshKey("ssh-ed25519");
		await addSshSigningCredential(second, owner.cookie);
		const secondEntry = (): TrustEntry => ({
			...ownerEntry(),
			name: "second",
			key: { kind: "sshsig", publicKey: second.line, fingerprint: second.fingerprint },
		});
		const { node, crha } = await connect("resign", (id) => summaryOf(id, [secondEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		const pending = signOf((await pendingFor(task.id)).authorization);
		const payloadBytes = new Uint8Array(Buffer.from(pending.payload, "base64"));

		// Signed first with a key the node does not trust: stored, nothing sent, the same payload stays.
		expect((await submit(signedAuthorization(payloadBytes))).status).toBe(200);
		await cluster.drain();
		expect(crha.starts).toHaveLength(0);
		expect(signOf((await pendingFor(task.id)).authorization).id).toBe(pending.id);

		// Signed again with the trusted key: the signature joins the stored row and the task is sent.
		expect((await submit(signedAuthorization(payloadBytes, second))).status).toBe(200);
		await waitFor("task.start", () => crha.starts.length === 1);
		const row = await db
			.selectFrom("authorizations")
			.select("signatures")
			.where("id", "=", pending.id)
			.executeTakeFirstOrThrow();
		expect(JSON.parse(row.signatures)).toHaveLength(2);
	});

	it("ends a task only crhs could sign when a sync finds its node away", async () => {
		const { node, crha } = await connect("crhs-away", (id) => summaryOf(id, [crhsTrustEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "running");
		// A second task is left waiting with no options (crhs stopped in the middle of its first pass).
		const waiting = await createPrivileged(node.id);
		await waitState(waiting.id, "running");
		await db
			.updateTable("tasks")
			.set({
				state: "awaiting_authorization",
				authorization: JSON.stringify({ ...(await taskView(waiting.id)).authorization, options: [] }),
			})
			.where("id", "=", waiting.id)
			.execute();
		crha.ws.close();
		await crha.closed;
		await waitFor("link detached", () => !cluster.isConnected(node.id));
		// The sweep syncs it: no option, the node is away, so it fails at once instead of waiting for it.
		await cluster.sweepAuthorizationWaits();
		const ended = await waitState(waiting.id, "errored");
		expect(ended).toMatchObject({ errorCode: "node_offline" });
		expect(task.id).not.toBe(waiting.id);
	});

	it("refuses a submission in another namespace, signed by another user's key, expired, undated or issued in the future", async () => {
		const { node } = await connect("pending-2", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		const pending = signOf((await pendingFor(task.id)).authorization);
		const payloadBytes = new Uint8Array(Buffer.from(pending.payload, "base64"));

		// A signature in the registration namespace never verifies as an authorization.
		const registrationSignature: Signature = {
			kind: "sshsig",
			blob: signSshsig(ownerKey.privateKey, ownerKey.blob, payloadBytes, { namespace: REGISTER_NAMESPACE }),
		};
		const crossNamespace = await submit(
			Buffer.from(
				encodeCbor(authorizationCodec.encode({ payload: payloadBytes, signatures: [registrationSignature] })),
			).toString("base64"),
		);
		expect(crossNamespace.status).toBe(400);
		expect(((await crossNamespace.json()) as { error: string }).error).toMatch(/namespace/);

		const foreign = await submit(signedAuthorization(payloadBytes, otherKey));
		expect(foreign.status).toBe(400);
		expect(((await foreign.json()) as { error: string }).error).toMatch(/none of the signatures/);
		expect(
			await db.selectFrom("authorizations").select("id").where("id", "=", pending.id).executeTakeFirst(),
		).toBeUndefined();

		const expired = buildAuthorization({
			nodes: [node.id],
			command: { specSha256: specSha256(EXEC) },
			issuedAtMs: Date.now() - 2 * HOUR,
			deadlineMs: Date.now() - HOUR,
			taskIds: [task.id],
			attempt: 1,
		});
		const late = await submit(signedAuthorization(expired.bytes));
		expect(late.status).toBe(400);
		expect(((await late.json()) as { error: string }).error).toMatch(/expired/);
		expect(
			await db.selectFrom("authorizations").select("id").where("id", "=", expired.id).executeTakeFirst(),
		).toBeUndefined();

		// crhs refuses an authorization whose issued_at is too far ahead of its own clock.
		const future = buildAuthorization({
			nodes: [node.id],
			command: { specSha256: specSha256(EXEC) },
			issuedAtMs: Date.now() + HOUR,
			deadlineMs: Date.now() + 2 * HOUR,
			taskIds: [task.id],
			attempt: 1,
		});
		const early = await submit(signedAuthorization(future.bytes));
		expect(early.status).toBe(400);
		expect(((await early.json()) as { error: string }).error).toBe("the authorization was issued in the future");
		expect(
			await db.selectFrom("authorizations").select("id").where("id", "=", future.id).executeTakeFirst(),
		).toBeUndefined();

		// Every authorization must carry a deadline; without one it is refused before storage and
		// could never be accepted by the node anyway.
		const withoutDeadline = buildAuthorization({
			nodes: [node.id],
			command: { specSha256: specSha256(EXEC) },
			issuedAtMs: Date.now() - 60_000,
			deadlineMs: null,
			taskIds: [task.id],
			attempt: 1,
		});
		const undated = await submit(signedAuthorization(withoutDeadline.bytes));
		expect(undated.status).toBe(400);
		expect(((await undated.json()) as { error: string }).error).toBe("the authorization must have a deadline");
		expect(
			await db.selectFrom("authorizations").select("id").where("id", "=", withoutDeadline.id).executeTakeFirst(),
		).toBeUndefined();
		// None of the refused submissions moved the task or dispatched anything.
		expect((await taskView(task.id)).state).toBe("awaiting_authorization");
	});

	it("sends crhs's cosign ticket beside the owner's authorization when the accepting entry requires one", async () => {
		const trust = () => [
			ownerEntry({ kinds: ["execute", "require-cosign"] }),
			crhsTrustEntry({ kinds: ["cosign"], allow: [] }),
		];
		const { node, crha } = await connect("cosign-1", (id) => summaryOf(id, trust()));
		const task = await createPrivileged(node.id);
		const waiting = await waitState(task.id, "awaiting_authorization");
		expect(waiting.authorization?.options[0]).toMatchObject({
			kind: "sign",
			entries: [{ name: "alice", cosign: "available" }],
			fingerprints: [ownerKey.fingerprint],
		});
		const pending = signOf((await pendingFor(task.id)).authorization);
		const res = await submit(signedAuthorization(new Uint8Array(Buffer.from(pending.payload, "base64"))));
		expect(res.status).toBe(200);
		await waitFor("task.start", () => crha.starts.length === 1);
		const start = crha.starts[0] as TaskStart;
		// The authorization carries the owner's signature only; the confirmation is the ticket.
		const wire = authorizationCodec.decode(decodeCbor(start.authorizations[0] as Uint8Array));
		expect(wire.signatures).toHaveLength(1);
		const ticket = ticketOf(start);
		expect(ticket.payload.uses).toEqual([{ node: node.id, taskId: task.id, attempt: 1 }]);
		expect(Buffer.from(ticket.payload.authorizationId).toString("hex")).toBe(pending.id);
		expect(ticket.blobs).toHaveLength(1);
		expect(
			verifySshsig(signing.authorizedKey, ticket.payloadBytes, ticket.blobs[0] as Uint8Array, {
				namespace: COSIGN_NAMESPACE,
			}),
		).toMatchObject({ valid: true });
		// A ticket signature never passes as an authorization signature.
		expect(verifySshsig(signing.authorizedKey, ticket.payloadBytes, ticket.blobs[0] as Uint8Array).valid).toBe(false);
		const summary = summaryOf(node.id, trust());
		const decision = decide({
			now: Date.now(),
			clockSkewMs: summary.clockSkewMs,
			nodeId: node.id,
			aliases: summary.aliases,
			trust: summary.trust.map(authzEntryFromTrust),
			task: { id: task.id, attempt: 1, spec: EXEC },
			authorization: {
				payload: wire.payload,
				decoded: decodeAuthorizationPayload(wire.payload),
				signatures: [{ entry: authzEntryFromTrust(summary.trust[0] as TrustEntry), valid: true, userVerified: false }],
			},
			cosign: {
				payload: ticket.payloadBytes,
				decoded: ticket.payload,
				signatures: [{ entry: authzEntryFromTrust(summary.trust[1] as TrustEntry), valid: true, userVerified: false }],
			},
			window: null,
		});
		expect(decision.result).toBe("accepted");
		await waitState(task.id, "running");
		await audit.flush();
		const cosigned = await auditRows("authorization.cosigned");
		expect(cosigned).toHaveLength(1);
		expect(JSON.parse(cosigned[0]?.detail as string)).toMatchObject({
			uses: [{ node_id: node.id, task_id: task.id, attempt: 1 }],
			keys: [signing.fingerprint],
		});
		// The stored authorization is the owner's alone.
		const stored = await db
			.selectFrom("authorizations")
			.select("signatures")
			.where("id", "=", pending.id)
			.executeTakeFirstOrThrow();
		expect(JSON.parse(stored.signatures)).toHaveLength(1);
	});

	it("stores a submitted authorization in the issuer's organization", async () => {
		// A second organization: the issuer's own must be stored, not the first organization of the install.
		const orgId = newId();
		await db
			.insertInto("orgs")
			.values({ id: orgId, name: "second", created_at: new Date(Date.now() + 1000).toISOString() })
			.execute();
		await db.updateTable("users").set({ org_id: orgId }).where("id", "=", owner.userId).execute();

		const built = buildAuthorization({
			nodes: [crypto.randomUUID()],
			command: null,
			issuedAtMs: Date.now(),
			deadlineMs: Date.now() + HOUR,
		});
		const res = await submit(signedAuthorization(built.bytes));
		expect(res.status).toBe(200);
		const stored = await db
			.selectFrom("authorizations")
			.select("org_id")
			.where("id", "=", built.id)
			.executeTakeFirstOrThrow();
		expect(stored.org_id).toBe(orgId);
	});

	it("refuses a payload another issuer stored and leaves that row alone", async () => {
		const { node, crha } = await connect("cosign-other", (id) =>
			summaryOf(id, [
				otherEntry({ kinds: ["execute", "require-cosign"] }),
				crhsTrustEntry({ kinds: ["cosign"], allow: [] }),
			]),
		);
		await db
			.insertInto("node_access_grants")
			.values({
				id: newId(),
				org_id: await defaultOrgId(db),
				grantee_type: "user",
				grantee_id: other.userId,
				target_type: "node",
				target_id: node.id,
				created_by_user_id: owner.userId,
				created_at: new Date().toISOString(),
			})
			.execute();
		const task = await cluster.createTask({
			nodeId: node.id,
			spec: EXEC,
			privileged: true,
			actor: { type: "user", id: other.userId, onBehalfOfUserId: other.userId },
		});
		await waitState(task.id, "awaiting_authorization");
		const pending = signOf((await pendingFor(task.id, other.cookie)).authorization);
		const payloadBytes = new Uint8Array(Buffer.from(pending.payload, "base64"));
		// The owner already stored a row for the same payload (the id is the payload's hash).
		const ownerSignature: Signature = {
			kind: "sshsig",
			blob: signSshsig(ownerKey.privateKey, ownerKey.blob, payloadBytes),
		};
		const ownerSignatures = JSON.stringify([
			{ kind: "sshsig", blob: Buffer.from(ownerSignature.blob).toString("base64") },
		]);
		await db
			.insertInto("authorizations")
			.values({
				id: pending.id,
				org_id: await defaultOrgId(db),
				payload: Buffer.from(payloadBytes).toString("base64"),
				signatures: ownerSignatures,
				issuer_user_id: owner.userId,
				task_ids: JSON.stringify([task.id]),
				deadline: new Date(Date.now() + HOUR).toISOString(),
				created_at: new Date().toISOString(),
			})
			.execute();

		// The other user signs the same payload and submits it. The id is the payload's hash and the row
		// belongs to the owner: the submission is refused, nothing is sent, and the owner's row keeps its
		// signatures (no cosignature is appended to it).
		const res = await submit(signedAuthorization(payloadBytes, otherKey), other.cookie);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(/already stored by someone else/);
		await cluster.drain();
		expect(crha.starts).toHaveLength(0);
		expect((await taskView(task.id)).state).toBe("awaiting_authorization");
		const stored = await db
			.selectFrom("authorizations")
			.select(["issuer_user_id", "signatures"])
			.where("id", "=", pending.id)
			.executeTakeFirstOrThrow();
		expect(stored.issuer_user_id).toBe(owner.userId);
		expect(JSON.parse(stored.signatures)).toEqual(JSON.parse(ownerSignatures));
	});

	it("shows a missing cosignature in the plan and refuses the task", async () => {
		const { node, crha } = await connect("cosign-2", (id) =>
			summaryOf(id, [ownerEntry({ kinds: ["execute", "require-cosign"] })]),
		);
		const task = await createPrivileged(node.id);
		// No crhs trust entry can cosign, so no option exists and the task fails.
		const rejected = await waitState(task.id, "rejected");
		expect(rejected.errorCode).toBe("authorization_required");
		expect(rejected.authorization?.options).toEqual([]);
		expect(crha.starts).toHaveLength(0);
		expect((await pendingFor(task.id)).authorization).toBeNull();
	});

	it("reuses a stored reusable authorization instead of asking for a signature", async () => {
		const { node, crha } = await connect("reuse-1", (id) => summaryOf(id, [ownerEntry()]));
		const id = await seedReusable({ nodes: [node.id] });
		const task = await createPrivileged(node.id);
		await waitFor("task.start from the stored authorization", () => crha.starts.length === 1);
		expect(crha.starts[0]?.authorizations).toHaveLength(1);
		const running = await waitState(task.id, "running");
		expect(running.authorization).toMatchObject({ dispatchedPath: "user", payloadId: id, attempt: 1 });
	});

	it("fails a task whose reusable authorization addresses a node group alias the node does not trust", async () => {
		const { node, crha } = await connect("reuse-alias-missing", (id) => summaryOf(id, [ownerEntry()]));
		const group = await createNodeGroup(db, await defaultOrgId(db), "web");
		await setNodeGroupsForNode(db, node.id, [group.id]);
		await seedReusable({ nodes: [group.id] });
		const task = await createPrivileged(node.id);
		const failed = await waitState(task.id, "errored");
		expect(failed.errorCode).toBe("alias_missing");
		expect(failed.errorMessage).toContain(`node group web (${group.id})`);
		expect(failed.errorMessage).toContain(`add "${group.id}" to aliases`);
		expect(crha.starts).toHaveLength(0);
	});

	it("reuses a group-addressed authorization when the node trusts the alias", async () => {
		const group = await createNodeGroup(db, await defaultOrgId(db), "web");
		const { node, crha } = await connect("reuse-alias-present", (id) => summaryOf(id, [ownerEntry()], [group.id]));
		await setNodeGroupsForNode(db, node.id, [group.id]);
		const id = await seedReusable({ nodes: [group.id] });
		const task = await createPrivileged(node.id);
		await waitFor("task.start from the stored authorization", () => crha.starts.length === 1);
		const running = await waitState(task.id, "running");
		expect(running.authorization).toMatchObject({ dispatchedPath: "user", payloadId: id, attempt: 1 });
	});

	it("applies a missing alias per node of a task group", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		const group = await createNodeGroup(db, await defaultOrgId(db), "web");
		const a = await connect("alias-group-a", (id) => summaryOf(id, [ownerEntry()], [group.id]));
		await setNodeGroupsForNode(db, a.node.id, [group.id]);
		const b = await connect("alias-group-b", (id) => summaryOf(id, [ownerEntry()]));
		await setNodeGroupsForNode(db, b.node.id, [group.id]);
		await seedReusable({ nodes: [group.id] });
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name],
			nodeIds: [a.node.id, b.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 2,
			outputMode: "status",
		});
		const done = await waitFor("one node running and one failed", async () => {
			const view = (await groups.get(groupId)) as TaskGroupView;
			const running = view.tasks.some((task) => task.state === "running");
			const failed = view.tasks.find((task) => task.state === "errored");
			return view.tasks.length === 2 && running && failed ? view : undefined;
		});
		expect(done.tasks.find((task) => task.nodeId === a.node.id)?.state).toBe("running");
		expect(done.tasks.find((task) => task.nodeId === b.node.id)).toMatchObject({
			state: "errored",
			errorCode: "alias_missing",
		});
		expect(a.crha.starts).toHaveLength(1);
		expect(b.crha.starts).toHaveLength(0);
	});

	it("does not retry a reusable authorization the node already rejected", async () => {
		const { node, crha } = await connect("reuse-rejected", (id) => summaryOf(id, [ownerEntry()]));
		await seedReusable({ nodes: [node.id] });
		crha.answerStart = () => {
			throw new RemoteError("authorization_rejected", "step 7: deny rule matched");
		};
		const task = await createPrivileged(node.id);
		// One automatic attempt with the stored authorization, then the task waits for a real signature
		// for attempt 2 instead of looping on the same rejected payload.
		const waiting = await waitFor("waiting for a new signature", async () => {
			const view = await taskView(task.id);
			return view.state === "awaiting_authorization" && view.authorization?.attempt === 2 ? view : undefined;
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(crha.starts).toHaveLength(1);
		expect(waiting.authorization?.lastRejection).toMatchObject({ code: "authorization_rejected", attempt: 1 });
		expect((await pendingFor(task.id)).authorization).not.toBeNull();
	});

	it("reuses a reusable authorization for a require-cosign entry, with a ticket for each use", async () => {
		const { node, crha } = await connect("reuse-2", (id) =>
			summaryOf(id, [
				ownerEntry({ kinds: ["execute", "require-cosign"] }),
				crhsTrustEntry({ kinds: ["cosign"], allow: [] }),
			]),
		);
		const id = await seedReusable({ nodes: [node.id] });
		const first = await createPrivileged(node.id);
		await waitFor("first task.start", () => crha.starts.length === 1);
		const second = await createPrivileged(node.id);
		await waitFor("second task.start", () => crha.starts.length === 2);
		const tickets = crha.starts.map(ticketOf);
		expect(tickets.map((ticket) => ticket.payload.uses)).toEqual([
			[{ node: node.id, taskId: first.id, attempt: 1 }],
			[{ node: node.id, taskId: second.id, attempt: 1 }],
		]);
		for (const ticket of tickets) expect(Buffer.from(ticket.payload.authorizationId).toString("hex")).toBe(id);
		await waitState(second.id, "running");
	});

	/** Every task.input chunk a fake crha received for a task, in order. */
	const inputOf = (crha: FakeCrha, taskId: string): Buffer =>
		Buffer.concat(crha.inputs.filter((chunk) => chunk.taskId === taskId).map((chunk) => Buffer.from(chunk.data)));

	it("carries an exec task's stdin through a reused owner authorization", async () => {
		const { node, crha } = await connect("reuse-input-exec", (id) => summaryOf(id, [ownerEntry({ allow: [] })]));
		const stdin = Buffer.from("first line\nsecond line\n");
		const stdinRef = { size: stdin.length, sha256: createHash("sha256").update(stdin).digest() };
		const stored: TaskSpec = { ...EXEC, command: { argv: ["cat"] }, stdin: stdinRef };
		await seedReusable({
			nodes: [node.id],
			command: { specSha256: specSha256(stored) },
		});
		// The task is dispatched at once (no approval, no parking): its bytes exist only in memory here.
		const task = await cluster.createTask({
			nodeId: node.id,
			spec: { ...EXEC, command: { argv: ["cat"] } },
			input: stdin,
			privileged: true,
			actor: actor(),
		});
		await waitFor("task.start from the stored authorization", () => crha.starts.length === 1);
		await waitFor("the input of the reused task", () => inputOf(crha, task.id).length === stdin.length);
		expect(crha.starts[0]).toMatchObject({ taskId: task.id, privileged: true, authorizations: expect.any(Array) });
		expect(inputOf(crha, task.id).toString()).toBe(stdin.toString());
		expect(await taskView(task.id)).toMatchObject({
			state: "running",
			authorization: { dispatchedPath: "user" },
		});
	});

	it("carries a file.write's content through a reused owner authorization", async () => {
		const { node, crha } = await connect("reuse-input-write", (id) => summaryOf(id, [ownerEntry({ allow: [] })]));
		const content = Buffer.from("alpha\nbeta\n");
		const stored: TaskSpec = {
			kind: "file.write",
			path: "/tmp/reuse.txt",
			content: { size: content.length, sha256: createHash("sha256").update(content).digest() },
			overwrite: false,
			mode: 0,
			owner: "",
			group: "",
			createParentDirs: false,
		};
		await seedReusable({
			nodes: [node.id],
			command: { method: "file.write", specSha256: specSha256(stored) },
		});
		const task = await cluster.createTask({
			nodeId: node.id,
			spec: { ...stored, content: EMPTY_INPUT_REF },
			input: content,
			privileged: true,
			actor: actor(),
		});
		await waitFor("task.start from the stored authorization", () => crha.starts.length === 1);
		await waitFor("the content of the reused task", () => inputOf(crha, task.id).length === content.length);
		expect(inputOf(crha, task.id).toString()).toBe(content.toString());
	});

	it("re-parks a rejected reuse with its input and sends it with the next attempt", async () => {
		const { node, crha } = await connect("reuse-input-retry", (id) => summaryOf(id, [ownerEntry({ allow: [] })]));
		const stdin = Buffer.from("payload the owner signed\n");
		const stdinRef = { size: stdin.length, sha256: createHash("sha256").update(stdin).digest() };
		const stored: TaskSpec = { ...EXEC, command: { argv: ["cat"] }, stdin: stdinRef };
		await seedReusable({
			nodes: [node.id],
			command: { specSha256: specSha256(stored) },
		});
		let reject = true;
		crha.answerStart = () => {
			if (!reject) return;
			reject = false;
			throw new RemoteError("authorization_rejected", "step 7: deny rule matched");
		};
		const task = await cluster.createTask({
			nodeId: node.id,
			spec: { ...EXEC, command: { argv: ["cat"] } },
			input: stdin,
			privileged: true,
			actor: actor(),
		});
		const waiting = await waitFor("waiting for a new signature", async () => {
			const view = await taskView(task.id);
			return view.state === "awaiting_authorization" && view.authorization?.attempt === 2 ? view : undefined;
		});
		// Nothing ran and no input was sent; the rejected attempt's bytes are held for the retry.
		expect(crha.starts).toHaveLength(1);
		expect(crha.inputs).toHaveLength(0);
		const parked = await db
			.selectFrom("tasks")
			.select("pending_input")
			.where("id", "=", task.id)
			.executeTakeFirstOrThrow();
		expect(Buffer.from(parked.pending_input as string, "base64").toString()).toBe(stdin.toString());

		// The owner signs the attempt+1 payload; the task's input goes out with it.
		const payload = new Uint8Array(Buffer.from(signOf((await pendingFor(task.id)).authorization).payload, "base64"));
		expect((await submit(signedAuthorization(payload))).status).toBe(200);
		await waitFor("the second task.start", () => crha.starts.length === 2);
		await waitFor("the input of the retried task", () => inputOf(crha, task.id).length === stdin.length);
		expect(crha.starts[1]).toMatchObject({ taskId: task.id, attempt: 2 });
		expect(inputOf(crha, task.id).toString()).toBe(stdin.toString());
		expect(waiting.authorization?.lastRejection).toMatchObject({ code: "authorization_rejected", attempt: 1 });
	});

	it("dispatches every task of a group with one signature and re-signs only a rejected node", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		const a = await connect("group-a", (id) => summaryOf(id, [ownerEntry()]));
		const b = await connect("group-b", (id) => summaryOf(id, [ownerEntry()]));
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name],
			nodeIds: [a.node.id, b.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 2,
			outputMode: "status",
		});
		const view = async () => (await groups.get(groupId)) as TaskGroupView;
		await waitFor("both tasks waiting", async () => {
			const group = await view();
			return group.tasks.length === 2 && group.tasks.every((task) => task.state === "awaiting_authorization");
		});
		const res = await call(app, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie });
		expect(res.status).toBe(200);
		const shared = (await res.json()) as {
			phase: string;
			taskGroup: {
				authorization: Record<string, unknown>;
				tasks: unknown[];
			};
		};
		expect(shared.phase).toBe("waiting");
		const sharedPayload = signOf(shared.taskGroup.authorization);
		const tasks = (await view()).tasks;
		expect([...sharedPayload.taskIds].sort()).toEqual(tasks.map((task) => task.id).sort());
		expect(shared.taskGroup.tasks).toHaveLength(2);

		// Only the owner sees the group payload; a user with no relation to it gets a 404.
		expect((await call(app, `/api/task-groups/${groupId}/authorization`, { cookie: other.cookie })).status).toBe(404);

		const submitted = await submit(signedAuthorization(new Uint8Array(Buffer.from(sharedPayload.payload, "base64"))));
		expect(submitted.status).toBe(200);
		expect((await submitted.json()) as Record<string, unknown>).toEqual({
			authorization: { id: sharedPayload.id },
		});
		await waitFor("both starts", () => a.crha.starts.length === 1 && b.crha.starts.length === 1);
		expect(Buffer.from(a.crha.starts[0]?.authorizations[0] as Uint8Array)).toEqual(
			Buffer.from(b.crha.starts[0]?.authorizations[0] as Uint8Array),
		);
		await waitFor("both running", async () => {
			const group = await view();
			return group.tasks.every((task) => task.state === "running");
		});
		// Every member signed out of the wait: the group no longer waits and serves no view.
		const ended = (await (
			await call(app, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })
		).json()) as { phase: string; taskGroup: unknown };
		expect(ended).toMatchObject({ phase: "ended", taskGroup: null });
	});

	it("carries the same authorization and one ticket for the uses that need it to every node of a group", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		const a = await connect("group-cosign-a", (id) =>
			summaryOf(id, [
				ownerEntry({ kinds: ["execute", "require-cosign"] }),
				crhsTrustEntry({ kinds: ["cosign"], allow: [] }),
			]),
		);
		const b = await connect("group-cosign-b", (id) => summaryOf(id, [ownerEntry()]));
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name],
			nodeIds: [a.node.id, b.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 2,
			outputMode: "status",
		});
		const view = async () => (await groups.get(groupId)) as TaskGroupView;
		await waitFor("both tasks waiting", async () => {
			const group = await view();
			return group.tasks.length === 2 && group.tasks.every((task) => task.state === "awaiting_authorization");
		});
		const shared = (await (
			await call(app, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })
		).json()) as { taskGroup: { authorization: Record<string, unknown> } };
		const sharedPayload = signOf(shared.taskGroup.authorization);
		await submit(signedAuthorization(new Uint8Array(Buffer.from(sharedPayload.payload, "base64"))));
		await waitFor("both starts", () => a.crha.starts.length === 1 && b.crha.starts.length === 1);
		const first = a.crha.starts[0]?.authorizations[0] as Uint8Array;
		const second = b.crha.starts[0]?.authorizations[0] as Uint8Array;
		expect(Buffer.from(first)).toEqual(Buffer.from(second));
		expect(authorizationCodec.decode(decodeCbor(first)).signatures).toHaveLength(1);
		// Only node a requires a cosignature: its use alone is on the ticket, and node b gets none.
		const taskA = (await view()).tasks.find((task) => task.nodeId === a.node.id);
		expect(ticketOf(a.crha.starts[0] as TaskStart).payload.uses).toEqual([
			{ node: a.node.id, taskId: taskA?.id, attempt: 1 },
		]);
		expect(b.crha.starts[0]?.cosign).toBeNull();
		await waitFor("both running", async () => {
			const group = await view();
			return group.tasks.every((task) => task.state === "running");
		});
	});

	it("signs one ticket for a group's uses, once per key its nodes trust to cosign", async () => {
		const newer = await signingKeys.add();
		const groups = new TaskGroups(db, cluster, { audit });
		const a = await connect("group-keys-a", (id) =>
			summaryOf(id, [
				ownerEntry({ kinds: ["execute", "require-cosign"] }),
				crhsTrustEntryFor(signing, "crhs-old", { kinds: ["cosign"], allow: [] }),
			]),
		);
		const b = await connect("group-keys-b", (id) =>
			summaryOf(id, [
				ownerEntry({ kinds: ["execute", "require-cosign"] }),
				crhsTrustEntryFor(newer, "crhs-new", { kinds: ["cosign"], allow: [] }),
			]),
		);
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name],
			nodeIds: [a.node.id, b.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 2,
			outputMode: "status",
		});
		const view = async () => (await groups.get(groupId)) as TaskGroupView;
		await waitFor("both tasks waiting", async () => {
			const group = await view();
			return group.tasks.length === 2 && group.tasks.every((task) => task.state === "awaiting_authorization");
		});
		const shared = (await (
			await call(app, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })
		).json()) as { taskGroup: { authorization: Record<string, unknown> } };
		const sharedPayload = signOf(shared.taskGroup.authorization);
		expect(
			(await submit(signedAuthorization(new Uint8Array(Buffer.from(sharedPayload.payload, "base64"))))).status,
		).toBe(200);
		await waitFor("both starts", () => a.crha.starts.length === 1 && b.crha.starts.length === 1);

		// Both nodes get the same authorization and the same ticket: both uses, both keys' signatures. Each node
		// ignores the key it does not trust and finds its own use.
		const first = a.crha.starts[0]?.authorizations[0] as Uint8Array;
		const second = b.crha.starts[0]?.authorizations[0] as Uint8Array;
		expect(Buffer.from(first)).toEqual(Buffer.from(second));
		expect(Buffer.from(a.crha.starts[0]?.cosign as Uint8Array)).toEqual(
			Buffer.from(b.crha.starts[0]?.cosign as Uint8Array),
		);
		const ticket = ticketOf(a.crha.starts[0] as TaskStart);
		expect(ticket.payload.uses.map((use) => use.node).sort()).toEqual([a.node.id, b.node.id].sort());
		expect(ticket.blobs).toHaveLength(2);
		const verifies = (key: string) =>
			ticket.blobs.some((blob) => verifySshsig(key, ticket.payloadBytes, blob, { namespace: COSIGN_NAMESPACE }).valid);
		expect(verifies(signing.authorizedKey)).toBe(true);
		expect(verifies(newer.authorizedKey)).toBe(true);
		await waitFor("both running", async () => {
			const group = await view();
			return group.tasks.every((task) => task.state === "running");
		});
	});

	it("cosigns with the newest key the node trusts for cosign, not one that only executes", async () => {
		const newer = await signingKeys.add();
		const { node, crha } = await connect("cosign-capable", (id) =>
			summaryOf(id, [
				ownerEntry({ kinds: ["execute", "require-cosign"] }),
				// The newest key may execute, but its rules refuse this command; it cannot cosign.
				crhsTrustEntryFor(newer, "crhs-new", {
					kinds: ["execute"],
					allow: [{ method: "exec", match: "prefix", pattern: "systemctl stop " }],
				}),
				// Only the older key is trusted to cosign.
				crhsTrustEntryFor(signing, "crhs-old", { kinds: ["cosign"], allow: [] }),
			]),
		);
		const task = await createPrivileged(node.id);
		const waiting = await waitState(task.id, "awaiting_authorization");
		expect(waiting.authorization?.options[0]).toMatchObject({
			kind: "sign",
			entries: [{ name: "alice", cosign: "available" }],
		});
		const pending = signOf((await pendingFor(task.id)).authorization);
		expect((await submit(signedAuthorization(new Uint8Array(Buffer.from(pending.payload, "base64"))))).status).toBe(
			200,
		);
		await waitFor("task.start", () => crha.starts.length === 1);
		const ticket = ticketOf(crha.starts[0] as TaskStart);
		expect(ticket.blobs).toHaveLength(1);
		const blob = ticket.blobs[0] as Uint8Array;
		const options = { namespace: COSIGN_NAMESPACE };
		expect(verifySshsig(signing.authorizedKey, ticket.payloadBytes, blob, options).valid).toBe(true);
		expect(verifySshsig(newer.authorizedKey, ticket.payloadBytes, blob, options).valid).toBe(false);
		await waitState(task.id, "running");
	});

	it("re-plans only the node a group's signature was rejected on, with attempt + 1", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		const a = await connect("group-reject-a", (id) => summaryOf(id, [ownerEntry()]));
		const b = await connect("group-reject-b", (id) => summaryOf(id, [ownerEntry()]));
		a.crha.answerStart = () => {
			throw new RemoteError("authorization_rejected", "step 7: deny rule matched");
		};
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name],
			nodeIds: [a.node.id, b.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 2,
			outputMode: "status",
		});
		const view = async () => (await groups.get(groupId)) as TaskGroupView;
		await waitFor("both tasks waiting", async () => {
			const group = await view();
			return group.tasks.length === 2 && group.tasks.every((task) => task.state === "awaiting_authorization");
		});
		const shared = (await (
			await call(app, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })
		).json()) as { taskGroup: { authorization: Record<string, unknown> } };
		const sharedPayload = signOf(shared.taskGroup.authorization);
		await submit(signedAuthorization(new Uint8Array(Buffer.from(sharedPayload.payload, "base64"))));

		// Node B accepted; node A rejected before accepting, so its task waits for a new payload for the
		// next attempt, covering only itself.
		const rejected = await waitFor("rejected task waiting again", async () => {
			const group = await view();
			const taskA = group.tasks.find((task) => task.nodeId === a.node.id);
			return taskA?.state === "awaiting_authorization" && taskA.authorization?.attempt === 2 ? taskA : undefined;
		});
		const taskB = (await view()).tasks.find((task) => task.nodeId === b.node.id);
		await waitFor("B running", async () => (await taskView(taskB?.id as string)).state === "running");
		expect(rejected.authorization).toMatchObject({
			attempt: 2,
			lastRejection: { code: "authorization_rejected", attempt: 1 },
			dispatchedPath: null,
		});
		expect(rejected.authorization?.crhsRejected).toBeNull();
		// The new payload covers only the rejected task, for the new attempt.
		const pending = signOf((await pendingFor(rejected.id)).authorization);
		expect(pending.taskIds).toEqual([rejected.id]);
		expect(pending.attempt).toBe(2);
		expect(a.crha.starts).toHaveLength(1);
		expect(b.crha.starts).toHaveLength(1);
	});

	it("does not dispatch a waiting member of a group that already ended", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		const { node, crha } = await connect("group-ended", (id) => summaryOf(id, [ownerEntry()]));
		const groupId = await groups.create({
			targets: [node.name],
			nodeIds: [node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			outputMode: "status",
		});
		const waiting = await waitFor("waiting", async () => {
			const group = await groups.get(groupId);
			const task = group?.tasks[0];
			return task?.state === "awaiting_authorization" ? task : undefined;
		});
		// A restart interrupts the group; a signature that arrives afterwards must not start the member.
		await db.updateTable("task_groups").set({ state: "interrupted" }).where("id", "=", groupId).execute();
		const pending = signOf((await pendingFor(waiting.id)).authorization);
		const payload = new Uint8Array(Buffer.from(pending.payload, "base64"));
		const res = await submit(signedAuthorization(payload));
		expect(res.status).toBe(200);
		expect((await res.json()) as Record<string, unknown>).toEqual({ authorization: { id: pending.id } });
		// Wait for the background dispatch: it must leave the interrupted group's member alone.
		await cluster.drain();
		expect(crha.starts).toHaveLength(0);
		expect((await taskView(waiting.id)).state).toBe("awaiting_authorization");
	});

	it("rejects a group's signature wait and leaves finished members untouched", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		// The group must be driven by the same TaskGroups the route uses: its run ends the group rejected.
		const groupApp = makeApp(db, undefined, { cluster, audit, authorizationKey: signing, taskGroups: groups });
		const a = await connect("reject-group-a", (id) => summaryOf(id, [crhsTrustEntry()]));
		const b = await connect("reject-group-b", (id) => summaryOf(id, [ownerEntry()]));
		const c = await connect("reject-group-c", (id) => summaryOf(id, [ownerEntry()]));
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name, c.node.name],
			nodeIds: [a.node.id, b.node.id, c.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 3,
			outputMode: "status",
		});
		const view = async () => (await groups.get(groupId)) as TaskGroupView;
		await waitFor("task.start on node A", () => a.crha.starts.length === 1);
		const taskA = (await view()).tasks.find((task) => task.nodeId === a.node.id);
		if (!taskA) throw new Error("group task missing");
		a.crha.exit(taskA.id, { kind: "code", value: 0 });
		await waitFor("group awaiting_authorization", async () => (await view()).state === "awaiting_authorization");

		// Another user gets the same 404 as the group payload lookup; the owner's rejection ends the wait.
		const waiting = (await (
			await call(groupApp, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })
		).json()) as { phase: string; taskGroup: unknown };
		expect(waiting).toMatchObject({ phase: "waiting" });
		expect(waiting.taskGroup).not.toBeNull();
		const stranger = await call(groupApp, `/api/task-groups/${groupId}/authorization/reject`, {
			cookie: other.cookie,
			body: { reason: "mine now" },
		});
		expect(stranger.status).toBe(404);
		const res = await call(groupApp, `/api/task-groups/${groupId}/authorization/reject`, {
			cookie: owner.cookie,
			body: { reason: "declined" },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		const rejected = await waitFor("group rejected", async () => {
			const group = await view();
			return group.state === "rejected" ? group : undefined;
		});
		const byNode = new Map(rejected.tasks.map((task) => [task.nodeId, task]));
		expect(byNode.get(a.node.id)).toMatchObject({ state: "exited", exitCode: 0 });
		expect(byNode.get(b.node.id)).toMatchObject({
			state: "rejected",
			errorCode: "authorization_declined",
			errorMessage: "declined",
		});
		expect(byNode.get(c.node.id)).toMatchObject({
			state: "rejected",
			errorCode: "authorization_declined",
			errorMessage: "declined",
		});
		expect(rejected.skipped).toEqual([]);
		expect(b.crha.starts).toHaveLength(0);
		expect(c.crha.starts).toHaveLength(0);

		await audit.flush();
		const events = await auditRows("authorization.rejected");
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			actor_type: "user",
			actor_id: owner.userId,
			target_type: "task_group",
			target_id: groupId,
		});
		expect(JSON.parse(events[0]?.detail as string)).toEqual({ reason: "declined" });

		const again = await call(groupApp, `/api/task-groups/${groupId}/authorization/reject`, {
			cookie: owner.cookie,
			body: {},
		});
		expect(again.status).toBe(409);
		const ended = (await (
			await call(groupApp, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })
		).json()) as { phase: string; taskGroup: unknown };
		expect(ended).toMatchObject({ phase: "ended", taskGroup: null });
	});

	it("states a task group's wait phase: preparing while its members wait without a plan", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		// The route must drive the same TaskGroups that created the group, so its run ends the group.
		const groupApp = makeApp(db, undefined, { cluster, audit, authorizationKey: signing, taskGroups: groups });
		const a = await connect("group-phase-a", (id) => summaryOf(id, [ownerEntry()]));
		const b = await connect("group-phase-b", (id) => summaryOf(id, [ownerEntry()]));
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name],
			nodeIds: [a.node.id, b.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 2,
			outputMode: "status",
		});
		await waitFor("both tasks waiting", async () => {
			const group = (await groups.get(groupId)) as TaskGroupView;
			return group.tasks.length === 2 && group.tasks.every((task) => task.state === "awaiting_authorization");
		});
		const read = async () =>
			(await (await call(groupApp, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })).json()) as {
				phase: string;
				taskGroup: unknown;
			};
		expect(await read()).toMatchObject({ phase: "waiting" });

		// The group and its members still wait for a signature, but no member has a plan written: preparing,
		// the same condition as the reject gate (group or member awaiting_authorization).
		await db.updateTable("tasks").set({ authorization: null }).where("task_group_id", "=", groupId).execute();
		expect(await read()).toMatchObject({ phase: "preparing", taskGroup: null });

		// A rejection ends every member that was waiting, so the group's wait is over, not preparing.
		const rejected = await call(groupApp, `/api/task-groups/${groupId}/authorization/reject`, {
			cookie: owner.cookie,
			body: {},
		});
		expect(rejected.status).toBe(200);
		await waitFor("group rejected", async () => ((await groups.get(groupId)) as TaskGroupView).state === "rejected");
		expect(await read()).toMatchObject({ phase: "ended", taskGroup: null });
	});

	it("ends a task group's wait from its members when the group row still says awaiting", async () => {
		const groups = new TaskGroups(db, cluster, { audit });
		const groupApp = makeApp(db, undefined, { cluster, audit, authorizationKey: signing, taskGroups: groups });
		const a = await connect("group-lag-a", (id) => summaryOf(id, [ownerEntry()]));
		const b = await connect("group-lag-b", (id) => summaryOf(id, [ownerEntry()]));
		const groupId = await groups.create({
			targets: [a.node.name, b.node.name],
			nodeIds: [a.node.id, b.node.id],
			spec: EXEC,
			privileged: true,
			actor: actor(),
			parallel: 2,
			outputMode: "status",
		});
		const read = async () =>
			(await (await call(groupApp, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie })).json()) as {
				phase: string;
				taskGroup: unknown;
			};
		// The wait is real: every member holds its plan and the group's own row caught up to awaiting_authorization.
		await waitFor("group waiting", async () => (await read()).phase === "waiting");
		await waitFor("group awaiting_authorization", async () => {
			return ((await groups.get(groupId)) as TaskGroupView).state === "awaiting_authorization";
		});

		// `syncGroupState` writes the group row after its members, so right after the last member settles the row
		// still says awaiting_authorization. The members read with the phase decide: the wait is over, not preparing.
		await db.updateTable("tasks").set({ state: "running" }).where("task_group_id", "=", groupId).execute();
		const row = await db.selectFrom("task_groups").select("state").where("id", "=", groupId).executeTakeFirstOrThrow();
		expect(row.state).toBe("awaiting_authorization");
		expect(await read()).toMatchObject({ phase: "ended", taskGroup: null });
	});

	it("rejects a submission body that does not match the route's schema", async () => {
		const res = await call(app, "/api/authorizations", { cookie: owner.cookie, body: { authorization: 5 } });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(/^authorization: /);
		const wrong = await call(app, "/api/tasks/none/authorization/reject", {
			cookie: owner.cookie,
			body: { reason: 5 },
		});
		expect(wrong.status).toBe(400);
		expect(((await wrong.json()) as { error: string }).error).toMatch(/^reason: /);
	});

	it("rejects a signature wait with the owner's reason and audits it", async () => {
		const { node } = await connect("reject-1", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");

		const res = await call(app, `/api/tasks/${task.id}/authorization/reject`, {
			cookie: owner.cookie,
			body: { reason: "  not on my watch  " },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		const rejected = await waitState(task.id, "rejected");
		expect(rejected).toMatchObject({ errorCode: "authorization_declined", errorMessage: "not on my watch" });
		expect(rejected.finishedAt).not.toBeNull();

		await audit.flush();
		const events = await auditRows("authorization.rejected");
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			actor_type: "user",
			actor_id: owner.userId,
			on_behalf_of_user_id: owner.userId,
			target_type: "task",
			target_id: task.id,
		});
		expect(JSON.parse(events[0]?.detail as string)).toEqual({ reason: "not on my watch" });

		// Another user cannot even see the task's authorization; a settled one is no longer waiting.
		const stranger = await call(app, `/api/tasks/${task.id}/authorization/reject`, {
			cookie: other.cookie,
			body: { reason: "mine now" },
		});
		expect(stranger.status).toBe(404);
		const again = await call(app, `/api/tasks/${task.id}/authorization/reject`, { cookie: owner.cookie, body: {} });
		expect(again.status).toBe(409);
	});

	it("uses the default message when the owner rejects without a reason", async () => {
		const { node } = await connect("reject-default", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");

		const res = await call(app, `/api/tasks/${task.id}/authorization/reject`, { cookie: owner.cookie, body: {} });
		expect(res.status).toBe(200);
		const rejected = await waitState(task.id, "rejected");
		expect(rejected).toMatchObject({
			errorCode: "authorization_declined",
			errorMessage: "the owner rejected the authorization",
		});
		await audit.flush();
		const events = await auditRows("authorization.rejected");
		expect(JSON.parse(events[0]?.detail as string)).toEqual({ reason: "the owner rejected the authorization" });
	});

	it("lists the organization's authorizations to administrators and one's own to other users", async () => {
		const mine = await seedReusable({ nodes: ["0192f000-0000-7000-8000-000000000001"] });
		const theirs = await seedReusable({
			nodes: ["0192f000-0000-7000-8000-000000000002"],
			issuer: other.userId,
		});

		// A member sees only the authorizations they issued.
		const own = (await (await call(app, "/api/authorizations", { cookie: owner.cookie })).json()) as {
			items: { id: string }[];
		};
		expect(own.items.map((entry) => entry.id)).toEqual([mine]);
		const others = (await (await call(app, "/api/authorizations", { cookie: other.cookie })).json()) as {
			items: { id: string }[];
		};
		expect(others.items.map((entry) => entry.id)).toEqual([theirs]);

		const list = (await (await call(app, "/api/authorizations", { cookie: adminCookie })).json()) as {
			items: {
				id: string;
				issuerUsername: string | null;
				command: { method: string; match: string; target: string; specSha256: string };
				nodes: string[];
				taskIds: string[] | null;
			}[];
		};
		expect(list.items.map((entry) => entry.id).sort()).toEqual([mine, theirs].sort());
		const stored = list.items.find((entry) => entry.id === theirs);
		expect(stored?.issuerUsername).toBe("other");
		expect(list.items.find((entry) => entry.id === mine)?.issuerUsername).toBe("owner");
		expect(stored).not.toHaveProperty("revokedAt");
		expect(stored?.command).toEqual({ match: "spec", specSha256: Buffer.from(specSha256(EXEC)).toString("hex") });
		expect(stored?.nodes).toEqual(["0192f000-0000-7000-8000-000000000002"]);
		expect(stored?.taskIds).toBeNull();
	});

	it("offers the reusable scope of a waiting task only where an entry accepts a reusable prefix", async () => {
		const { node } = await connect("scope-1", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		const options = (
			(await pendingFor(task.id)).authorization as { options: { kind: string; reusableScope?: unknown }[] }
		).options;
		expect(options.find((option) => option.kind === "sign")?.reusableScope).toEqual({
			nodes: [node.id],
			method: "exec",
		});

		// An entry that takes only task-bound or spec-bound authorizations cannot use a reusable prefix.
		for (const overrides of [{ requireTask: true }, { requireSpec: true }]) {
			const { node: strict } = await connect(`scope-${Object.keys(overrides)[0]}`, (id) =>
				summaryOf(id, [ownerEntry(overrides)]),
			);
			const waiting = await createPrivileged(strict.id);
			await waitState(waiting.id, "awaiting_authorization");
			const view = (await pendingFor(waiting.id)).authorization as {
				options: { kind: string; reusableScope?: unknown }[];
			};
			expect(view.options.find((option) => option.kind === "sign")?.reusableScope).toBeNull();
		}
	});

	it("offers and honours the 5-minute scope on a require-cosign entry, a ticket for each use", async () => {
		const { node, crha } = await connect("scope-cosign", (id) =>
			summaryOf(id, [
				ownerEntry({ kinds: ["execute", "require-cosign"] }),
				crhsTrustEntry({ kinds: ["cosign"], allow: [] }),
			]),
		);
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");
		const view = (await pendingFor(task.id)).authorization as {
			options: { kind: string; reusableScope?: unknown }[];
		};
		expect(view.options.find((option) => option.kind === "sign")?.reusableScope).toEqual({
			nodes: [node.id],
			method: "exec",
		});
		const res = await call(app, "/api/authorizations/draft", {
			cookie: owner.cookie,
			body: { nodes: [node.id], command: { method: "exec", prefix: "" }, ttlSeconds: 300 },
		});
		const { draft } = (await res.json()) as { draft: { payload: string } };
		expect((await submit(signedAuthorization(new Uint8Array(Buffer.from(draft.payload, "base64"))))).status).toBe(200);
		await waitFor("task.start", () => crha.starts.length === 1);
		expect(ticketOf(crha.starts[0] as TaskStart).payload.uses).toEqual([
			{ node: node.id, taskId: task.id, attempt: 1 },
		]);
		// The next task within the five minutes runs without asking, on a ticket of its own.
		const next = await createPrivileged(node.id);
		await waitFor("second task.start", () => crha.starts.length === 2);
		expect(ticketOf(crha.starts[1] as TaskStart).payload.uses).toEqual([
			{ node: node.id, taskId: next.id, attempt: 1 },
		]);
	});

	/**
	 * The 5-minute tabs' contract, across trust configurations (doc/design/privilege.md "Waiting for signatures"): where
	 * the waiting page offers a reusable scope, a 5-minute empty-prefix authorization signed for it runs every
	 * waiting task; where it does not, such an authorization leaves at least one of them waiting (a group's
	 * other members may still run on it, which is right: it is valid there). The offer is decided apart from the
	 * node's decision, so this ties the two together for every constraint a trust entry can set, instead of
	 * the constraints the offer happens to check. `offered` pins the expectation, so the property never holds
	 * vacuously; a configuration under which nothing waits for a signature is `waits: false`.
	 */
	describe("5-minute scope: offered exactly where it works", () => {
		const cosignOnly = () => crhsTrustEntry({ kinds: ["cosign"], allow: [] });
		const any = [{ method: "exec" as const, match: "any" as const, pattern: "" }];
		const cases: { name: string; nodes: (() => TrustEntry[])[]; offered: boolean; waits?: false }[] = [
			{ name: "plain user entry", nodes: [() => [ownerEntry()]], offered: true },
			{ name: "allow any", nodes: [() => [ownerEntry({ allow: any })]], offered: true },
			{ name: "max_ttl of five minutes", nodes: [() => [ownerEntry({ maxTtlMs: 5 * 60_000 })]], offered: true },
			{ name: "require_task", nodes: [() => [ownerEntry({ requireTask: true })]], offered: false },
			{ name: "require_spec", nodes: [() => [ownerEntry({ requireSpec: true })]], offered: false },
			{
				name: "require-cosign, crhs may cosign",
				nodes: [() => [ownerEntry({ kinds: ["execute", "require-cosign"] }), cosignOnly()]],
				offered: true,
			},
			{
				name: "require-cosign, no crhs cosign entry",
				nodes: [() => [ownerEntry({ kinds: ["execute", "require-cosign"] })]],
				offered: false,
				waits: false,
			},
			{
				name: "require-cosign beside a plain entry for another key",
				nodes: [() => [ownerEntry({ kinds: ["execute", "require-cosign"] }), cosignOnly(), otherEntry({ allow: any })]],
				offered: true,
			},
			{
				name: "require_uv with an SSH key",
				nodes: [() => [ownerEntry({ requireUv: true })]],
				offered: false,
				waits: false,
			},
			{
				name: "guard rules refuse the command",
				nodes: [() => [ownerEntry({ allow: [{ method: "exec", match: "prefix", pattern: "systemctl stop " }] })]],
				offered: false,
				waits: false,
			},
			{ name: "group, both plain", nodes: [() => [ownerEntry()], () => [ownerEntry()]], offered: true },
			{
				name: "group, one require-cosign",
				nodes: [() => [ownerEntry({ kinds: ["execute", "require-cosign"] }), cosignOnly()], () => [ownerEntry()]],
				offered: true,
			},
			{
				name: "group, one require_task",
				nodes: [() => [ownerEntry()], () => [ownerEntry({ requireTask: true })]],
				offered: false,
			},
		];

		it.each(cases.map((c) => [c.name, c] as const))(
			"%s",
			async (name, testCase) => {
				const connected: Awaited<ReturnType<typeof connect>>[] = [];
				for (const [index, trust] of testCase.nodes.entries()) {
					connected.push(
						await connect(`scope-matrix-${name.replaceAll(/[^a-z]+/g, "-")}-${index}`, (id) => summaryOf(id, trust())),
					);
				}
				const nodeIds = connected.map((entry) => entry.node.id);
				let taskIds: string[];
				let readScope: () => Promise<unknown>;
				if (connected.length === 1) {
					const task = await createPrivileged(nodeIds[0] as string);
					taskIds = [task.id];
					readScope = async () => {
						const view = (await pendingFor(task.id)).authorization as {
							options: { kind: string; reusableScope?: unknown }[];
						} | null;
						return view?.options.find((option) => option.kind === "sign")?.reusableScope ?? null;
					};
				} else {
					const groups = new TaskGroups(db, cluster, { audit });
					const groupId = await groups.create({
						targets: connected.map((entry) => entry.node.name),
						nodeIds,
						spec: EXEC,
						privileged: true,
						actor: actor(),
						parallel: nodeIds.length,
						outputMode: "status",
					});
					await waitFor(
						"group members",
						async () => ((await groups.get(groupId))?.tasks.length ?? 0) === nodeIds.length,
					);
					taskIds = ((await groups.get(groupId)) as TaskGroupView).tasks.map((task) => task.id);
					readScope = async () => {
						const res = await call(app, `/api/task-groups/${groupId}/authorization`, { cookie: owner.cookie });
						const body = (await res.json()) as {
							taskGroup: { authorization: { options: { kind: string; reusableScope?: unknown }[] } | null };
						};
						return (
							body.taskGroup.authorization?.options.find((option) => option.kind === "sign")?.reusableScope ?? null
						);
					};
				}
				// Wait until every task is planned: waiting with options, or ended because nothing could authorize it.
				await waitFor("planned", async () => {
					const views = await Promise.all(taskIds.map(taskView));
					return views.every(
						(view) =>
							(view.state === "awaiting_authorization" && (view.authorization?.options.length ?? 0) > 0) ||
							!["pending", "awaiting_approval", "awaiting_authorization", "dispatched"].includes(view.state),
					);
				});
				const waiting = (await Promise.all(taskIds.map(taskView))).every(
					(view) => view.state === "awaiting_authorization",
				);
				expect(waiting).toBe(testCase.waits ?? true);
				if (!waiting) return;

				const scope = await readScope();
				expect(scope !== null).toBe(testCase.offered);

				// Sign what the 5-minute tab signs, whether or not it is offered, and see what it does.
				const draftRes = await call(app, "/api/authorizations/draft", {
					cookie: owner.cookie,
					body: { nodes: nodeIds, command: { method: "exec", prefix: "" }, ttlSeconds: 300 },
				});
				expect(draftRes.status).toBe(200);
				const { draft } = (await draftRes.json()) as { draft: { payload: string } };
				expect((await submit(signedAuthorization(new Uint8Array(Buffer.from(draft.payload, "base64"))))).status).toBe(
					200,
				);
				if (testCase.offered) {
					await waitFor("every node received task.start", () =>
						connected.every((entry) => entry.crha.starts.length === 1),
					);
					for (const id of taskIds) await waitState(id, "running");
				} else {
					await cluster.drain();
					const states = (await Promise.all(taskIds.map(taskView))).map((view) => view.state);
					expect(states).toContain("awaiting_authorization");
					expect(connected.some((entry) => entry.crha.starts.length === 0)).toBe(true);
				}
			},
			20_000,
		);
	});

	it("drafts a reusable empty-prefix authorization that, signed, runs the waiting task", async () => {
		const { node, crha } = await connect("draft-1", (id) => summaryOf(id, [ownerEntry()]));
		const task = await createPrivileged(node.id);
		await waitState(task.id, "awaiting_authorization");

		const before = Date.now();
		const res = await call(app, "/api/authorizations/draft", {
			cookie: owner.cookie,
			body: { nodes: [node.id], command: { method: "exec", prefix: "" }, ttlSeconds: 300, note: "five minutes" },
		});
		expect(res.status).toBe(200);
		const { draft } = (await res.json()) as {
			draft: { payload: string; id: string; challenge: string; decoded: Record<string, unknown> };
		};
		const bytes = new Uint8Array(Buffer.from(draft.payload, "base64"));
		expect(draft.id).toBe(createHash("sha256").update(bytes).digest("hex"));
		expect(draft.challenge).toBe(
			Buffer.from(createHash("sha256").update("crh-auth-v1\0").update(bytes).digest()).toString("base64url"),
		);
		expect(draft.decoded).toMatchObject({
			nodes: [node.id],
			command: { method: "exec", match: "prefix", target: "" },
			taskIds: null,
			attempt: null,
			note: "five minutes",
		});
		const deadline = Date.parse(draft.decoded.deadline as string) - before;
		expect(deadline).toBeGreaterThanOrEqual(300_000);
		expect(deadline).toBeLessThan(310_000);

		// Nothing is stored until the signed bytes come back; then the waiting task runs on the reusable grant.
		expect(await db.selectFrom("authorizations").select("id").execute()).toEqual([]);
		expect((await submit(signedAuthorization(bytes))).status).toBe(200);
		await waitFor("task.start", () => crha.starts.length === 1);
		await waitState(task.id, "running");
		const stored = await db.selectFrom("authorizations").select(["id", "task_ids"]).execute();
		expect(stored).toEqual([{ id: draft.id, task_ids: null }]);
	});

	it("refuses a draft for a node out of reach or an id that names nothing", async () => {
		const { node } = await connect("draft-reach", (id) => summaryOf(id, [ownerEntry()]));
		const draft = (cookie: string, nodes: string[]) =>
			call(app, "/api/authorizations/draft", {
				cookie,
				body: { nodes, command: null, ttlSeconds: 3600 },
			});
		// The node is granted to the owner only.
		expect((await draft(owner.cookie, [node.id])).status).toBe(200);
		const outOfReach = await draft(other.cookie, [node.id]);
		expect(outOfReach.status).toBe(400);
		expect(((await outOfReach.json()) as { error: string }).error).toContain("in your reach");
		expect((await draft(owner.cookie, [crypto.randomUUID()])).status).toBe(400);
		expect((await draft(owner.cookie, ["web-1"])).status).toBe(400);
		const tooLong = await call(app, "/api/authorizations/draft", {
			cookie: owner.cookie,
			body: { nodes: [node.id], command: null, ttlSeconds: 400 * 24 * 3600 },
		});
		expect(tooLong.status).toBe(400);
	});

	it("warns about a node whose clock differs from crhs", async () => {
		const { node, crha } = await connect("clock-1", (id) => summaryOf(id, []));
		const facts = (clockOffsetMs: number): Facts => ({
			hostname: node.name,
			platform: "linux, amd64, Ubuntu 24.04.4 LTS",
			hints: "Found systemd.\nFound apt.\nFound sudo.",
			notesPath: "",
			clockOffsetMs,
			shells: { sh: "/bin/sh", bash: null },
		});
		crha.peer.emit("facts", facts(120_000));
		const warned = await waitFor("clock warning", async () => {
			const res = await call(app, `/api/nodes/${node.id}`, { cookie: owner.cookie });
			const body = (await res.json()) as {
				node: { clockWarning: { offsetMs: number; thresholdMs: number } | null };
			};
			return body.node.clockWarning ?? undefined;
		});
		expect(warned).toEqual({ offsetMs: 120_000, thresholdMs: 60_000 });

		crha.peer.emit("facts", facts(30_000));
		await waitFor("no clock warning", async () => {
			const res = await call(app, `/api/nodes/${node.id}`, { cookie: owner.cookie });
			const body = (await res.json()) as {
				node: { clockWarning: { offsetMs: number; thresholdMs: number } | null };
			};
			return body.node.clockWarning === null;
		});

		// clock_warn = 0 turns the warning off entirely.
		const quiet = makeApp(db, undefined, { cluster, clockWarnMs: 0, authorizationKey: signing });
		crha.peer.emit("facts", facts(600_000));
		await waitFor("facts stored", async () => {
			const row = await db.selectFrom("nodes").select("facts").where("id", "=", node.id).executeTakeFirst();
			return row?.facts?.includes("600000");
		});
		const body = (await (await call(quiet, `/api/nodes/${node.id}`, { cookie: owner.cookie })).json()) as {
			node: { clockWarning: { offsetMs: number; thresholdMs: number } | null };
		};
		expect(body.node.clockWarning).toBeNull();
	});
});
