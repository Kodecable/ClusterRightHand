import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	type ConversationId,
	type EntryId,
	MemoryStorage,
	type Storage,
	type StorageWrite,
	type TaskId,
} from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { DEFAULT_LLM_RETRY } from "../../src/agent/llm-retry.ts";
import { DEFAULT_LLM_TIMEOUTS } from "../../src/agent/llm-timeout.ts";
import { ModelConfig } from "../../src/agent/models.ts";
import { AgentRuntime } from "../../src/agent/runtime.ts";
import { Audit } from "../../src/audit/audit.ts";
import type { SessionUser } from "../../src/auth/sessions.ts";
import { Cluster } from "../../src/cluster/cluster.ts";
import { TaskGroups } from "../../src/cluster/task-groups.ts";
import { CallRunner } from "../../src/extensions/call-runner.ts";
import { MasterKey } from "../../src/keys/master-key.ts";
import type { Db } from "../../src/storage/db.ts";
import { defaultOrgId } from "../../src/storage/org.ts";
import { createUser } from "../../src/users/service.ts";
import { newId } from "../../src/util/id.ts";
import { openTestDb } from "./db.ts";

/** Polls `probe` until it returns a defined value, or throws after `timeoutMs`. */
export async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Builds a valid `submit_review` tool-call response for faux providers. */
export function reviewAnswer(decision: "approve" | "escalate", risk: "low" | "medium" | "high", reason: string) {
	return fauxAssistantMessage([fauxToolCall("submit_review", { decision, risk, reason })]);
}

/** Resolves the durable conversation id stored on a session row. */
export async function conversationIdOf(db: Db, sessionId: string): Promise<ConversationId> {
	const session = await db
		.selectFrom("sessions")
		.select("conversation_id")
		.where("id", "=", sessionId)
		.executeTakeFirstOrThrow();
	return Number(session.conversation_id) as ConversationId;
}

/** Records one assistant entry holding a single tool call; returns its entry id. */
export async function commitToolCallEntry(
	db: Db,
	storage: Storage,
	sessionId: string,
	callId: string,
	name: string,
	arguments_: Record<string, unknown>,
): Promise<EntryId> {
	const conversationId = await conversationIdOf(db, sessionId);
	const entryId = await storage.mintId<EntryId>();
	await commitWrites(
		storage,
		[
			{
				type: "entry",
				value: {
					id: entryId,
					conversationId,
					kind: "pi.assistant",
					model: [
						{
							role: "assistant",
							content: [{ type: "toolCall", id: callId, name, arguments: arguments_ }],
							timestamp: Date.now(),
						},
					],
				},
			},
		] as unknown as StorageWrite[],
		BACKGROUND_CONTEXT,
	);
	return entryId;
}

/** Records the terminal `pi.tool` task whose input names the assistant entry and call id. */
export async function commitToolTask(
	db: Db,
	storage: Storage,
	sessionId: string,
	assistant: EntryId,
	callId: string,
): Promise<string> {
	const conversationId = await conversationIdOf(db, sessionId);
	const taskRecordId = await storage.mintId<TaskId>();
	await commitWrites(
		storage,
		[
			{
				type: "task",
				value: {
					id: taskRecordId,
					conversationId,
					kind: "pi.tool",
					version: 1,
					input: { kind: "model", assistant, callId },
					background: false,
					abortRequested: false,
					state: {
						status: "terminal",
						outcome: { status: "completed", result: { kind: "model", entryId: assistant } },
					},
				},
			},
		] as unknown as StorageWrite[],
		BACKGROUND_CONTEXT,
	);
	return String(taskRecordId);
}

/** Records one tool call and its durable `pi.tool` task, as the runtime would for a real call. */
export async function recordToolCall(
	db: Db,
	storage: Storage,
	sessionId: string,
	name: string,
	arguments_: Record<string, unknown>,
	callId = "call_0",
): Promise<string> {
	const entryId = await commitToolCallEntry(db, storage, sessionId, callId, name, arguments_);
	return commitToolTask(db, storage, sessionId, entryId, callId);
}

export interface ReviewFixture {
	db: Db;
	audit: Audit;
	cluster: Cluster;
	taskGroups: TaskGroups;
	masterKey: MasterKey;
	models: ModelConfig;
	storage: MemoryStorage;
	runtime: AgentRuntime;
	faux: ReturnType<typeof fauxProvider>;
	model: () => { provider: string; modelId: string };
	owner: SessionUser;
	nodeId: string;
	close: () => Promise<void>;
}

/** Opens an in-memory SQLite + AgentRuntime fixture with one user, one granted node, and a reasoning faux reviewer. */
export async function openReviewFixture(options?: {
	username?: string;
	sessionId?: string;
	nodeName?: string;
}): Promise<ReviewFixture> {
	const faux = fauxProvider({ models: [{ id: "reviewer", reasoning: true }] });
	const model = () => ({ provider: faux.provider.id, modelId: "reviewer" });
	const db = await openTestDb("sqlite");
	const audit = new Audit(db);
	const cluster = new Cluster(db, { audit });
	const taskGroups = new TaskGroups(db, cluster, { audit });
	const masterKey = MasterKey.generate();
	const models = new ModelConfig(db, masterKey);
	models.addProvider(faux.provider);
	await models.reload();
	const storage = new MemoryStorage();
	const runtime = await AgentRuntime.open({
		callRunner: new CallRunner(),
		db,
		storage,
		models,
		cluster,
		taskGroups,
		audit,
	});
	const user = await createUser(db, {
		username: options?.username ?? "owner",
		kind: "member",
		password: "password-123",
	});
	const owner: SessionUser = {
		sessionId: options?.sessionId ?? "review",
		userId: user.id,
		username: user.username,
		kind: "member",
	};
	const nodeId = newId();
	const nodeName = options?.nodeName ?? "review-node";
	const now = new Date().toISOString();
	await db
		.insertInto("nodes")
		.values({
			id: nodeId,
			org_id: await defaultOrgId(db),
			name: nodeName,
			name_key: nodeName,
			transport: "client",
			status: "active",
			public_key: null,
			hostname: nodeName,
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

	return {
		db,
		audit,
		cluster,
		taskGroups,
		masterKey,
		models,
		storage,
		runtime,
		faux,
		model,
		owner,
		nodeId,
		close: async () => {
			models.llmTimeouts = { ...DEFAULT_LLM_TIMEOUTS };
			models.llmRetry = { ...DEFAULT_LLM_RETRY };
			await runtime.close();
			cluster.endWaits();
			taskGroups.endWaits();
			await cluster.close();
			await taskGroups.close();
			await db.destroy();
		},
	};
}

/** Sends a valid Chat Completions SSE stream calling `submit_review`. */
export function sendReviewSse(
	res: ServerResponse,
	args: { decision: "approve" | "escalate"; risk: "low" | "medium" | "high"; reason: string } = {
		decision: "approve",
		risk: "low",
		reason: "only reads",
	},
): void {
	res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
	const send = (delta: Record<string, unknown>, finish: string | null = null) =>
		res.write(
			`data: ${JSON.stringify({
				id: "chatcmpl-1",
				object: "chat.completion.chunk",
				created: 1,
				model: "m-1",
				choices: [{ index: 0, delta, finish_reason: finish }],
			})}\n\n`,
		);
	const serialized = JSON.stringify(args);
	const split = Math.floor(serialized.length / 2);
	send({ role: "assistant", content: null });
	send({
		tool_calls: [
			{
				index: 0,
				id: "call_1",
				type: "function",
				function: { name: "submit_review", arguments: serialized.slice(0, split) },
			},
		],
	});
	send({ tool_calls: [{ index: 0, function: { arguments: serialized.slice(split) } }] });
	send({}, "tool_calls");
	res.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "m-1",
			choices: [],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		})}\n\n`,
	);
	res.end("data: [DONE]\n\n");
}

/** Starts a local HTTP server for OpenAI-compatible SSE tests. */
export async function startSseServer(
	handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>, attempt: number) => void,
): Promise<{ server: Server; url: string; attempts: () => number; close: () => Promise<void> }> {
	let count = 0;
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			count += 1;
			handler(req, res, raw ? (JSON.parse(raw) as Record<string, unknown>) : {}, count);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		server,
		url: `http://127.0.0.1:${port}/v1`,
		attempts: () => count,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
