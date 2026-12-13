import type { TaskSpec } from "@crh/protocol";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_LLM_RETRY } from "../src/agent/llm-retry.ts";
import { DEFAULT_LLM_TIMEOUTS } from "../src/agent/llm-timeout.ts";
import { saveModelProvider } from "../src/agent/models.ts";
import { budgetUsedTokens, usageTokens } from "../src/agent/quota.ts";
import { Reviewer, taskReviewJob } from "../src/agent/review.ts";
import { isPendingReview } from "../src/cluster/approval.ts";
import type { TaskView } from "../src/cluster/cluster.ts";
import {
	openReviewFixture,
	type ReviewFixture,
	recordToolCall,
	reviewAnswer,
	sendReviewSse,
	startSseServer,
	waitFor,
} from "./helpers/review.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let fx: ReviewFixture;
let providerSeq = 0;

const spec: TaskSpec = { kind: "exec", command: { argv: ["echo", "hi"] }, env: {}, cwd: "", stdin: null };
const DEFAULT_CALL = { name: "exec", arguments: { targets: ["retry-node"], argv: ["echo", "hi"] } };

async function autoReviewSession(title: string): Promise<string> {
	const session = await fx.runtime.createSession(fx.owner, {
		model: { ...fx.model(), thinkingLevel: "high" },
		rulePreset: "auto_review",
		title,
	});
	return session.id;
}

async function runReview(sessionId: string): Promise<TaskView> {
	const sourceToolTask = await recordToolCall(fx.db, fx.storage, sessionId, DEFAULT_CALL.name, DEFAULT_CALL.arguments);
	const task = await fx.cluster.createTask({
		nodeId: fx.nodeId,
		spec,
		sourceToolTask,
		chain: [{ type: "session", id: sessionId }],
		actor: { type: "session", id: sessionId, onBehalfOfUserId: fx.owner.userId },
	});
	return waitFor("settled review", async () => {
		const view = await fx.cluster.getTask(task.id);
		const state = view?.approval?.review;
		return state && !isPendingReview(state) ? view : undefined;
	});
}

beforeAll(async () => {
	fx = await openReviewFixture({ username: "retry-owner", sessionId: "review-retry", nodeName: "retry-node" });
});

beforeEach(async () => {
	fx.models.llmTimeouts = { ...DEFAULT_LLM_TIMEOUTS };
	fx.models.llmRetry = { ...DEFAULT_LLM_RETRY, baseDelayMs: 5, maxDelayMs: 50 };
	await fx.runtime.modelPresets.update("review", { model: { ...fx.model(), thinkingLevel: "high" } });
});

afterAll(async () => {
	await fx.close();
});

it("retries transient provider errors and approves once a later attempt succeeds", async () => {
	const sessionId = await autoReviewSession("transient recovery");
	let calls = 0;
	fx.faux.setResponses([
		() => {
			calls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" });
		},
		() => {
			calls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
		},
		() => {
			calls += 1;
			return reviewAnswer("approve", "low", "only echoes");
		},
	]);

	const reviewed = await runReview(sessionId);
	expect(calls).toBe(3);
	expect(reviewed.approval?.review).toMatchObject({ decision: "approve", risk: "low", reason: "only echoes" });
	expect(reviewed.approval?.decision?.decision).toBe("approved");
});

it("keeps format retry budget independent from transient retries (up to 1 format + 3 transient)", async () => {
	const sessionId = await autoReviewSession("independent budgets");
	let calls = 0;
	fx.faux.setResponses([
		() => {
			calls += 1;
			return fauxAssistantMessage([fauxText("looks safe")]);
		},
		() => {
			calls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" });
		},
		() => {
			calls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "502 bad gateway" });
		},
		() => {
			calls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
		},
		() => {
			calls += 1;
			return reviewAnswer("approve", "low", "approved on 5th call");
		},
	]);

	const reviewed = await runReview(sessionId);
	expect(calls).toBe(5);
	expect(reviewed.approval?.review).toMatchObject({
		decision: "approve",
		risk: "low",
		reason: "approved on 5th call",
	});
});

it("escalates with the real provider error when retries are exhausted or the error is non-retryable", async () => {
	const quotaSession = await autoReviewSession("non-retryable");
	let quotaCalls = 0;
	fx.faux.setResponses([
		() => {
			quotaCalls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 insufficient_quota" });
		},
		reviewAnswer("approve", "low", "must not run"),
	]);
	const quotaReviewed = await runReview(quotaSession);
	expect(quotaCalls).toBe(1);
	expect(quotaReviewed.approval?.review).toMatchObject({
		decision: "escalate",
		risk: "high",
		reason: "review failed: 429 insufficient_quota",
	});
	expect(await budgetUsedTokens(fx.db, quotaSession)).toBe(0);

	const exhaustedSession = await autoReviewSession("exhausted");
	fx.models.llmRetry = { ...DEFAULT_LLM_RETRY, maxRetries: 2, baseDelayMs: 5 };
	let exhaustedCalls = 0;
	const transient = () => {
		exhaustedCalls += 1;
		return fauxAssistantMessage([], { stopReason: "error", errorMessage: "502 bad gateway" });
	};
	fx.faux.setResponses([transient, transient, transient]);
	const exhaustedReviewed = await runReview(exhaustedSession);
	expect(exhaustedCalls).toBe(3);
	expect(exhaustedReviewed.approval?.review).toMatchObject({
		decision: "escalate",
		risk: "high",
		reason: "review failed: 502 bad gateway",
	});
});

it("retries a missing submit_review once and accumulates token usage across attempts", async () => {
	const sessionId = await autoReviewSession("format retry");
	let calls = 0;
	fx.faux.setResponses([
		() => {
			calls += 1;
			return fauxAssistantMessage([fauxText("This looks completely safe to run.")]);
		},
		() => {
			calls += 1;
			return reviewAnswer("approve", "low", "only echoes");
		},
	]);

	const reviewed = await runReview(sessionId);
	expect(calls).toBe(2);
	expect(reviewed.approval?.review).toMatchObject({ decision: "approve", risk: "low", reason: "only echoes" });
	expect(reviewed.approval?.decision?.decision).toBe("approved");

	const singleAttemptSession = await autoReviewSession("single attempt baseline");
	fx.faux.setResponses([reviewAnswer("approve", "low", "only echoes")]);
	await runReview(singleAttemptSession);
	expect(await budgetUsedTokens(fx.db, sessionId)).toBeGreaterThan(await budgetUsedTokens(fx.db, singleAttemptSession));
	expect(await usageTokens(fx.db, sessionId)).toBeGreaterThan(await usageTokens(fx.db, singleAttemptSession));
});

it("caps format retries at one even when maxRetries is higher, and never retries high+approve", async () => {
	const formatSession = await autoReviewSession("format cap");
	let formatCalls = 0;
	const textOnly = () => {
		formatCalls += 1;
		return fauxAssistantMessage([fauxText("still no tool call")]);
	};
	fx.faux.setResponses([textOnly, textOnly, reviewAnswer("approve", "low", "must not be reached")]);
	const formatReviewed = await runReview(formatSession);
	expect(formatCalls).toBe(2);
	expect(formatReviewed.approval?.review).toMatchObject({
		decision: "escalate",
		risk: "high",
		reason: "the reviewer did not answer through submit_review",
	});

	const highApproveSession = await autoReviewSession("high approve no retry");
	let highCalls = 0;
	fx.faux.setResponses([
		() => {
			highCalls += 1;
			return reviewAnswer("approve", "high", "dangerous");
		},
		reviewAnswer("approve", "low", "must not downgrade"),
	]);
	const highReviewed = await runReview(highApproveSession);
	expect(highCalls).toBe(1);
	expect(highReviewed.approval?.review).toMatchObject({
		decision: "escalate",
		risk: "high",
		reason: "invalid review answer",
	});
});

it("retries an idle timeout while overall budget remains and escalates with timeout when overallMs expires", async () => {
	fx.models.llmTimeouts = { idleMs: 40, overallMs: 2_000 };
	const recoverSession = await autoReviewSession("idle timeout recovery");
	let recoverCalls = 0;
	fx.faux.setResponses([
		(_context: unknown, options?: { signal?: AbortSignal }) => {
			recoverCalls += 1;
			return new Promise<AssistantMessage>((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			});
		},
		() => {
			recoverCalls += 1;
			return reviewAnswer("approve", "low", "recovered after stall");
		},
	]);

	const recovered = await runReview(recoverSession);
	expect(recoverCalls).toBe(2);
	expect(recovered.approval?.review).toMatchObject({
		decision: "approve",
		risk: "low",
		reason: "recovered after stall",
	});

	// Overall timeout expiring on a retry escalates as "Auto Review timed out".
	fx.models.llmTimeouts = { idleMs: 500, overallMs: 80 };
	fx.models.llmRetry = { ...DEFAULT_LLM_RETRY, baseDelayMs: 10 };
	const overallSession = await autoReviewSession("overall timeout during retry");
	let overallCalls = 0;
	fx.faux.setResponses([
		() => {
			overallCalls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
		},
		(_context: unknown, options?: { signal?: AbortSignal }) => {
			overallCalls += 1;
			return new Promise<AssistantMessage>((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			});
		},
	]);
	const timedOut = await runReview(overallSession);
	expect(overallCalls).toBe(2);
	expect(timedOut.approval?.review).toMatchObject({
		decision: "escalate",
		risk: "high",
		reason: "Auto Review timed out",
	});
});

it("aborts a review immediately during retry backoff when the caller signal fires", async () => {
	fx.models.llmRetry = { ...DEFAULT_LLM_RETRY, maxRetries: 3, baseDelayMs: 1_000 };
	const sessionId = await autoReviewSession("caller abort during backoff");
	const sourceToolTask = await recordToolCall(fx.db, fx.storage, sessionId, DEFAULT_CALL.name, DEFAULT_CALL.arguments);
	// Disable cluster auto-hook so our direct Reviewer.review(..., signal) drives this task cleanly.
	const savedHook = fx.cluster.onAwaitingApproval;
	fx.cluster.onAwaitingApproval = undefined;
	try {
		const task = await fx.cluster.createTask({
			nodeId: fx.nodeId,
			spec,
			sourceToolTask,
			chain: [{ type: "session", id: sessionId }],
			actor: { type: "session", id: sessionId, onBehalfOfUserId: fx.owner.userId },
		});
		const controller = new AbortController();
		let calls = 0;
		fx.faux.setResponses([
			() => {
				calls += 1;
				setTimeout(() => controller.abort(new Error("cancelled")), 20);
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
			},
			reviewAnswer("approve", "low", "must not run"),
		]);
		const reviewer = new Reviewer(
			fx.db,
			fx.models,
			fx.runtime.modelPresets,
			{
				history: async () => [],
				toolCall: async () => ({ id: "call_0", name: DEFAULT_CALL.name, arguments: DEFAULT_CALL.arguments }),
				builtinToolDescription: async () => "Run a command.",
				toolDescription: async () => null,
			},
			fx.audit,
		);
		const started = Date.now();
		await reviewer.review(
			taskReviewJob(fx.db, fx.cluster, (await fx.cluster.getTask(task.id)) as TaskView),
			controller.signal,
		);
		expect(Date.now() - started).toBeLessThan(500);
		expect(calls).toBe(1);
		const settled = await fx.cluster.getTask(task.id);
		expect(settled?.approval?.review).toMatchObject({
			decision: "escalate",
			risk: "high",
			reason: "review failed: the model call was aborted",
		});
	} finally {
		fx.cluster.onAwaitingApproval = savedHook;
	}
});

it("retries a real HTTP 503 and mid-stream socket drop end-to-end", async () => {
	const flaky = await startSseServer((_req, res, _body, attempt) => {
		if (attempt === 1) {
			res.writeHead(503, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "upstream overloaded" } }));
			return;
		}
		if (attempt === 2) {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
			res.flushHeaders();
			res.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-drop",
					object: "chat.completion.chunk",
					created: 1,
					model: "m-1",
					choices: [{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }],
				})}\n\n`,
				() => {
					res.socket?.destroy();
				},
			);
			return;
		}
		sendReviewSse(res, { decision: "approve", risk: "low", reason: "only echoes" });
	});
	try {
		const providerId = `flaky-review-${++providerSeq}`;
		await saveModelProvider(fx.db, fx.masterKey, {
			kind: "custom",
			providerId,
			name: providerId,
			baseUrl: flaky.url,
			apiKey: "sk-flaky",
			models: [{ id: "m-1", api: "openai-completions", contextWindow: 4096, maxTokens: 512, input: ["text"] }],
		});
		await fx.models.reload();
		await fx.runtime.modelPresets.update("review", { model: { provider: providerId, modelId: "m-1" } });

		const sessionId = await autoReviewSession("http flaky");
		const reviewed = await runReview(sessionId);
		expect(flaky.attempts()).toBe(3);
		expect(reviewed.approval?.review).toMatchObject({ decision: "approve", risk: "low", reason: "only echoes" });
		expect(reviewed.approval?.decision?.decision).toBe("approved");
	} finally {
		await flaky.close();
	}
});

it("fails fast on a real HTTP 401 without retrying or charging estimated tokens", async () => {
	const unauthorized = await startSseServer((_req, res) => {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "invalid api key" } }));
	});
	try {
		const providerId = `unauth-review-${++providerSeq}`;
		await saveModelProvider(fx.db, fx.masterKey, {
			kind: "custom",
			providerId,
			name: providerId,
			baseUrl: unauthorized.url,
			apiKey: "sk-bad",
			models: [{ id: "m-1", api: "openai-completions", contextWindow: 4096, maxTokens: 512, input: ["text"] }],
		});
		await fx.models.reload();
		await fx.runtime.modelPresets.update("review", { model: { provider: providerId, modelId: "m-1" } });

		const sessionId = await autoReviewSession("http 401");
		const reviewed = await runReview(sessionId);
		expect(unauthorized.attempts()).toBe(1);
		expect(reviewed.approval?.review).toMatchObject({ decision: "escalate", risk: "high" });
		const reviewRecord = reviewed.approval?.review;
		if (!reviewRecord || "status" in reviewRecord) throw new Error("expected settled review");
		expect(reviewRecord.reason).toContain("review failed:");
		expect(reviewRecord.reason).toContain("invalid api key");
		expect(await budgetUsedTokens(fx.db, sessionId)).toBe(0);
		expect(await usageTokens(fx.db, sessionId)).toBe(0);
	} finally {
		await unauthorized.close();
	}
});
