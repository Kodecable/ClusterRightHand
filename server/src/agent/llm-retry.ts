import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
	DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	isRetryableAssistantError,
	retryDelayMs,
} from "@earendil-works/pi-ai/utils/retry";
import {
	DEFAULT_LLM_TIMEOUTS,
	LlmAbortedError,
	type LlmStreamOptions,
	LlmTimeoutError,
	type LlmTimeoutLimits,
	streamSimpleWithTimeouts,
} from "./llm-timeout.ts";

/**
 * Policy for retrying a direct `streamSimple` call (outside pi-durable's Harness) on transient provider/transport
 * errors and idle stream timeouts: exponential backoff (`baseDelayMs * 2^(attempt - 1)` capped at `maxDelayMs`)
 * within the call's shared `overallMs` timeout budget.
 */
export interface LlmRetryPolicy {
	/** Maximum retries for transient provider/transport errors and idle timeouts (0 disables). */
	maxRetries: number;
	/** Base backoff delay in ms. */
	baseDelayMs: number;
	/** Cap on a single backoff delay in ms; defaults to 60 seconds. */
	maxDelayMs?: number;
	/** Whether to retry an idle stream timeout while overall budget remains; defaults to true. */
	retryOnIdleTimeout?: boolean;
}

/** Matches the Harness default (`maxRetries: 3`, 2s → 4s → 8s, capped at 60s). */
export const DEFAULT_LLM_RETRY: LlmRetryPolicy = {
	maxRetries: 3,
	baseDelayMs: 2_000,
	maxDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	retryOnIdleTimeout: true,
};

/** Caller decision for a non-error, non-aborted answer (`stopReason !== "error" && stopReason !== "aborted"`). */
export type LlmRetryDecision =
	| false
	| {
			/** Human-readable reason passed to `onRetry`. */
			reason: string;
			/** Optional backoff override in ms; defaults to the policy's exponential backoff. */
			delayMs?: number;
	  };

/** Metadata reported right before a scheduled retry's backoff sleep begins. */
export interface LlmRetryEvent {
	/** Whether this retry is for a transient failure/idle timeout or a caller-rejected answer. */
	kind: "transient" | "answer";
	/** 1-indexed retry number within this retry kind. */
	attempt: number;
	/** Maximum retries allowed for this retry kind. */
	maxRetries: number;
	/** Milliseconds slept before starting the retry. */
	delayMs: number;
	/** Why the previous attempt is being retried. */
	reason: string;
}

export interface LlmRetryOptions extends LlmStreamOptions {
	/**
	 * Timeout limits, usually from `ModelConfig.llmTimeouts`. `idleMs` bounds each individual attempt;
	 * `overallMs` is the shared time budget across all attempts and backoff sleeps combined.
	 */
	limits?: LlmTimeoutLimits;
	/** Transient-error retry policy. Omit or set `maxRetries: 0` for no transient retries. */
	retry?: LlmRetryPolicy;
	/**
	 * Maximum retries for caller-rejected non-error answers via `shouldRetryAnswer` (0 disables; defaults to 0).
	 * Tracked independently of `retry.maxRetries` so answer retries neither consume transient retry budget nor
	 * advance transient exponential backoff.
	 */
	maxAnswerRetries?: number;
	/**
	 * Called after each attempt that resolves to an `AssistantMessage` (`attempt` is 1-indexed across all calls),
	 * so callers can account for token usage spent across attempts.
	 */
	onAttempt?: (answer: AssistantMessage, attempt: number) => void | Promise<void>;
	/**
	 * Optional stateless classifier for non-error, non-aborted answers. Returning `{ reason, delayMs? }` schedules
	 * an answer retry if both `maxAnswerRetries` and the remaining `overallMs` budget allow it.
	 */
	shouldRetryAnswer?: (answer: AssistantMessage, attempt: number) => LlmRetryDecision;
	/** Called right before sleeping for a scheduled retry. */
	onRetry?: (event: LlmRetryEvent) => void | Promise<void>;
}

/** Sleeps `ms` milliseconds unless `signal` aborts first, in which case it throws `LlmAbortedError`. */
function sleepWithAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (signal?.aborted) return Promise.reject(new LlmAbortedError(signal.reason));
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new LlmAbortedError(signal?.reason));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Runs a `streamSimple` call with idle/overall timeouts and caller-controlled retries.
 *
 * - `limits.overallMs` is a single budget shared across all attempts and backoff sleeps; no retry is started
 *   unless time remains after its backoff delay, and each attempt's own timeout is clamped to the remaining budget.
 * - Transient provider/transport errors (`isRetryableAssistantError`, excluding context overflow) and, when
 *   enabled, idle timeouts (`LlmTimeoutError("idle")`) are retried up to `retry.maxRetries` with exponential backoff.
 * - Deterministic provider errors (4xx, quota/billing exhaustion, context overflow), overall timeouts, and
 *   caller aborts stop immediately without retrying (abort throws `LlmAbortedError`).
 * - Callers may independently retry semantically unusable non-error answers via `shouldRetryAnswer` and
 *   `maxAnswerRetries`, without affecting the transient retry count or backoff schedule.
 */
export async function streamSimpleWithRetries(
	open: (signal: AbortSignal) => AssistantMessageEventStream,
	options: LlmRetryOptions = {},
): Promise<AssistantMessage> {
	const limits = options.limits ?? DEFAULT_LLM_TIMEOUTS;
	const policy = options.retry;
	const maxTransientRetries = Math.max(0, Math.floor(policy?.maxRetries ?? 0));
	const maxAnswerRetries = Math.max(0, Math.floor(options.maxAnswerRetries ?? 0));
	const baseDelayMs = Math.max(0, policy?.baseDelayMs ?? 0);
	const maxAgentDelayMs = policy?.maxDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS;
	const retryOnIdleTimeout = policy?.retryOnIdleTimeout ?? true;
	const deadline = Date.now() + limits.overallMs;

	const remainingMs = (): number => deadline - Date.now();
	const backoffMs = (retryNumber: number): number => retryDelayMs({ baseDelayMs, maxAgentDelayMs }, retryNumber);

	const waitForRetry = async (
		kind: LlmRetryEvent["kind"],
		retryNumber: number,
		limit: number,
		delayMs: number,
		reason: string,
	): Promise<boolean> => {
		if (options.signal?.aborted) throw new LlmAbortedError(options.signal.reason);
		if (remainingMs() <= delayMs) return false;
		await options.onRetry?.({ kind, attempt: retryNumber, maxRetries: limit, delayMs, reason });
		if (options.signal?.aborted) throw new LlmAbortedError(options.signal.reason);
		if (remainingMs() <= delayMs) return false;
		await sleepWithAbort(delayMs, options.signal);
		return remainingMs() > 0;
	};

	let totalAttempts = 0;
	let transientRetriesUsed = 0;
	let answerRetriesUsed = 0;
	for (;;) {
		if (options.signal?.aborted) throw new LlmAbortedError(options.signal.reason);
		const budgetMs = remainingMs();
		if (budgetMs <= 0) throw new LlmTimeoutError("overall");

		const attemptLimits: LlmTimeoutLimits = {
			idleMs: Math.min(limits.idleMs, budgetMs),
			overallMs: budgetMs,
		};

		let answer: AssistantMessage;
		try {
			answer = await streamSimpleWithTimeouts(open, {
				limits: attemptLimits,
				...(options.signal ? { signal: options.signal } : {}),
				...(options.onEvent ? { onEvent: options.onEvent } : {}),
			});
		} catch (error) {
			if (
				error instanceof LlmTimeoutError &&
				error.kind === "idle" &&
				retryOnIdleTimeout &&
				transientRetriesUsed < maxTransientRetries
			) {
				const nextRetry = transientRetriesUsed + 1;
				if (await waitForRetry("transient", nextRetry, maxTransientRetries, backoffMs(nextRetry), error.message)) {
					transientRetriesUsed = nextRetry;
					continue;
				}
			}
			throw error;
		}

		totalAttempts += 1;
		await options.onAttempt?.(answer, totalAttempts);

		if (answer.stopReason === "aborted") return answer;

		if (answer.stopReason === "error") {
			if (
				transientRetriesUsed >= maxTransientRetries ||
				isContextOverflow(answer) ||
				!isRetryableAssistantError(answer)
			) {
				return answer;
			}
			const nextRetry = transientRetriesUsed + 1;
			const reason = answer.errorMessage?.trim() || "transient provider error";
			if (await waitForRetry("transient", nextRetry, maxTransientRetries, backoffMs(nextRetry), reason)) {
				transientRetriesUsed = nextRetry;
				continue;
			}
			return answer;
		}

		if (options.shouldRetryAnswer && answerRetriesUsed < maxAnswerRetries) {
			const decision = options.shouldRetryAnswer(answer, totalAttempts);
			if (decision !== false) {
				const nextRetry = answerRetriesUsed + 1;
				const delayMs = Math.max(0, decision.delayMs ?? backoffMs(nextRetry));
				if (await waitForRetry("answer", nextRetry, maxAnswerRetries, delayMs, decision.reason)) {
					answerRetriesUsed = nextRetry;
					continue;
				}
			}
		}

		return answer;
	}
}
