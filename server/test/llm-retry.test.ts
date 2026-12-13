import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { DEFAULT_RETRY_POLICY } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { DEFAULT_LLM_RETRY, type LlmRetryEvent, streamSimpleWithRetries } from "../src/agent/llm-retry.ts";
import { LlmAbortedError } from "../src/agent/llm-timeout.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function streamOf(
	produce: (signal: AbortSignal) => Promise<AssistantMessage> | AssistantMessage,
): (signal: AbortSignal) => ReturnType<typeof createAssistantMessageEventStream> {
	return (signal) => {
		const stream = createAssistantMessageEventStream();
		void Promise.resolve(produce(signal))
			.then((message) => {
				if (message.stopReason === "error") {
					stream.push({ type: "error", reason: "error", error: message });
				} else if (message.stopReason === "aborted") {
					stream.push({ type: "error", reason: "aborted", error: message });
				} else {
					stream.push({ type: "done", reason: "stop", message });
				}
				stream.end(message);
			})
			.catch((err: unknown) => {
				const message = fauxAssistantMessage([], { stopReason: "error", errorMessage: String(err) });
				stream.push({ type: "error", reason: "error", error: message });
				stream.end(message);
			});
		return stream;
	};
}

function stalledStream(): (signal: AbortSignal) => ReturnType<typeof createAssistantMessageEventStream> {
	return (signal) => {
		const stream = createAssistantMessageEventStream();
		const onAbort = () => {
			const message = fauxAssistantMessage([], { stopReason: "aborted" });
			stream.push({ type: "error", reason: "aborted", error: message });
			stream.end(message);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		return stream;
	};
}

function streamingForever(): (signal: AbortSignal) => ReturnType<typeof createAssistantMessageEventStream> {
	return (signal) => {
		const stream = createAssistantMessageEventStream();
		const partial = fauxAssistantMessage([]);
		const delta: AssistantMessageEvent = { type: "text_delta", contentIndex: 0, delta: "x", partial };
		void (async () => {
			while (!signal.aborted) {
				stream.push(delta);
				await sleep(5);
			}
		})();
		return stream;
	};
}

describe("streamSimpleWithRetries", () => {
	it("keeps DEFAULT_LLM_RETRY aligned with pi-durable's DEFAULT_RETRY_POLICY", () => {
		expect(DEFAULT_LLM_RETRY).toMatchObject({
			maxRetries: DEFAULT_RETRY_POLICY.maxRetries,
			baseDelayMs: DEFAULT_RETRY_POLICY.baseDelayMs,
			maxDelayMs: DEFAULT_RETRY_POLICY.maxAgentDelayMs,
		});
	});

	it("runs once without retrying when retry policy is omitted or maxRetries is 0", async () => {
		let calls = 0;
		const error = fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 503 service unavailable" });
		const open = streamOf(() => {
			calls += 1;
			return error;
		});

		const first = await streamSimpleWithRetries(open, { limits: { idleMs: 1_000, overallMs: 5_000 } });
		expect(first.stopReason).toBe("error");
		expect(calls).toBe(1);

		const second = await streamSimpleWithRetries(open, {
			limits: { idleMs: 1_000, overallMs: 5_000 },
			retry: { maxRetries: 0, baseDelayMs: 10 },
		});
		expect(second.stopReason).toBe("error");
		expect(calls).toBe(2);
	});

	it("retries transient provider errors with exponential backoff and reports attempts", async () => {
		const responses: AssistantMessage[] = [
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service temporarily unavailable" }),
			fauxAssistantMessage([fauxText("ok")]),
		];
		const attempts: number[] = [];
		const retries: LlmRetryEvent[] = [];
		const open = streamOf(() => responses.shift() ?? fauxAssistantMessage([fauxText("unexpected")]));

		const answer = await streamSimpleWithRetries(open, {
			limits: { idleMs: 1_000, overallMs: 5_000 },
			retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100 },
			onAttempt: (_msg, attempt) => {
				attempts.push(attempt);
			},
			onRetry: (event) => {
				retries.push(event);
			},
		});

		expect(answer.stopReason).toBe("stop");
		expect(attempts).toEqual([1, 2, 3]);
		expect(retries).toEqual([
			{ kind: "transient", attempt: 1, maxRetries: 3, delayMs: 10, reason: "429 too many requests" },
			{ kind: "transient", attempt: 2, maxRetries: 3, delayMs: 20, reason: "503 service temporarily unavailable" },
		]);
	});

	it("fails fast without retrying deterministic errors, quota limits, context overflow, or aborts", async () => {
		const cases: AssistantMessage[] = [
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized: invalid api key" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 insufficient_quota" }),
			fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage: "prompt is too long: 210000 tokens > 200000 maximum",
			}),
			fauxAssistantMessage([], { stopReason: "aborted" }),
		];

		for (const item of cases) {
			let calls = 0;
			const retries: LlmRetryEvent[] = [];
			const answer = await streamSimpleWithRetries(
				streamOf(() => {
					calls += 1;
					return item;
				}),
				{
					limits: { idleMs: 1_000, overallMs: 5_000 },
					retry: { maxRetries: 3, baseDelayMs: 10 },
					onRetry: (event) => {
						retries.push(event);
					},
				},
			);
			expect(answer.stopReason).toBe(item.stopReason);
			expect(calls).toBe(1);
			expect(retries).toHaveLength(0);
		}
	});

	it("retries idle timeouts while overall budget remains, and respects retryOnIdleTimeout: false", async () => {
		let calls = 0;
		const retries: LlmRetryEvent[] = [];
		const ok = streamOf(() => fauxAssistantMessage([fauxText("recovered")]));
		const stall = stalledStream();

		const answer = await streamSimpleWithRetries(
			(signal) => {
				calls += 1;
				return calls === 1 ? stall(signal) : ok(signal);
			},
			{
				limits: { idleMs: 25, overallMs: 500 },
				retry: { maxRetries: 2, baseDelayMs: 10 },
				onRetry: (event) => {
					retries.push(event);
				},
			},
		);

		expect(answer.stopReason).toBe("stop");
		expect(calls).toBe(2);
		expect(retries).toHaveLength(1);
		expect(retries[0]?.kind).toBe("transient");
		expect(retries[0]?.reason).toContain("stalled");

		let disabledCalls = 0;
		await expect(
			streamSimpleWithRetries(
				(signal) => {
					disabledCalls += 1;
					return stall(signal);
				},
				{
					limits: { idleMs: 25, overallMs: 500 },
					retry: { maxRetries: 2, baseDelayMs: 10, retryOnIdleTimeout: false },
				},
			),
		).rejects.toMatchObject({ name: "LlmTimeoutError", kind: "idle" });
		expect(disabledCalls).toBe(1);
	});

	it("shares overallMs across attempts and skips retries when remaining budget cannot cover backoff", async () => {
		let calls = 0;
		const retries: LlmRetryEvent[] = [];
		const open = streamOf(async () => {
			calls += 1;
			await sleep(25);
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
		});

		const started = Date.now();
		const answer = await streamSimpleWithRetries(open, {
			limits: { idleMs: 500, overallMs: 60 },
			retry: { maxRetries: 3, baseDelayMs: 50 },
			onRetry: (event) => {
				retries.push(event);
			},
		});
		const elapsed = Date.now() - started;

		expect(answer.stopReason).toBe("error");
		// Attempt 1 took ~25ms; remaining ~35ms <= delayMs 50ms, so no sleep or retry is scheduled.
		expect(calls).toBe(1);
		expect(retries).toHaveLength(0);
		expect(elapsed).toBeLessThan(80);
	});

	it("never retries an overall timeout", async () => {
		let calls = 0;
		const forever = streamingForever();
		await expect(
			streamSimpleWithRetries(
				(signal) => {
					calls += 1;
					return forever(signal);
				},
				{
					limits: { idleMs: 200, overallMs: 35 },
					retry: { maxRetries: 3, baseDelayMs: 5 },
				},
			),
		).rejects.toMatchObject({ name: "LlmTimeoutError", kind: "overall" });
		expect(calls).toBe(1);
	});

	it("tracks answer retries independently from transient retries and backoff schedule", async () => {
		const responses: AssistantMessage[] = [
			fauxAssistantMessage([fauxText("plain text instead of tool")]),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage([fauxText("valid answer")]),
		];
		const seenAttempts: number[] = [];
		const retries: LlmRetryEvent[] = [];

		const answer = await streamSimpleWithRetries(
			streamOf(() => responses.shift() ?? fauxAssistantMessage([fauxText("extra")])),
			{
				limits: { idleMs: 1_000, overallMs: 5_000 },
				retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100 },
				maxAnswerRetries: 1,
				onAttempt: (_msg, attempt) => {
					seenAttempts.push(attempt);
				},
				shouldRetryAnswer: (msg) => {
					const text = msg.content[0]?.type === "text" ? msg.content[0].text : "";
					return text === "valid answer" ? false : { reason: "unexpected format", delayMs: 0 };
				},
				onRetry: (event) => {
					retries.push(event);
				},
			},
		);

		expect(answer.content[0]).toMatchObject({ type: "text", text: "valid answer" });
		expect(seenAttempts).toEqual([1, 2, 3, 4]);
		// Answer retry did not consume transient retry slots or advance transient backoff past 10ms -> 20ms.
		expect(retries).toEqual([
			{ kind: "answer", attempt: 1, maxRetries: 1, delayMs: 0, reason: "unexpected format" },
			{ kind: "transient", attempt: 1, maxRetries: 2, delayMs: 10, reason: "429 too many requests" },
			{ kind: "transient", attempt: 2, maxRetries: 2, delayMs: 20, reason: "503 service unavailable" },
		]);
	});

	it("aborts immediately during backoff sleep with LlmAbortedError", async () => {
		const controller = new AbortController();
		let calls = 0;
		const open = streamOf(() => {
			calls += 1;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
		});

		const pending = streamSimpleWithRetries(open, {
			limits: { idleMs: 1_000, overallMs: 5_000 },
			retry: { maxRetries: 3, baseDelayMs: 500 },
			signal: controller.signal,
			onRetry: () => {
				setTimeout(() => controller.abort(new Error("user stopped")), 15);
			},
		});

		await expect(pending).rejects.toBeInstanceOf(LlmAbortedError);
		expect(calls).toBe(1);
	});
});
