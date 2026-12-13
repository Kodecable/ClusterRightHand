/**
 * Metering, generation timing, repetition guarding, and provider transport-error decoration (`networkFetch`,
 * `withFailureMessage`, `streamWithNetworkErrors`). Keeping transport-error decoration here lets both the
 * Harness (`meteredModels`) and direct auxiliary streams (Auto Review, title generation) share one fetch
 * wrapper and error format.
 */
import type { SystemSettingsRepetitionDetection } from "@crh/api";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { getServerLogger } from "../logging/logging.ts";
import type { TimingSink } from "./latency.ts";
import { RepetitionDetector } from "./repetition.ts";

const log = getServerLogger("agent");

/** Reports a metered `completeSimple` call so the runtime can charge it to the owning session. */
export type CompleteMeter = (
	providerSessionId: string,
	message: AssistantMessage,
	context: { readonly messages: readonly unknown[]; readonly systemPrompt?: string },
) => Promise<void>;

/** Whether a partial's block already carries output (a started tool call counts: its arguments may be empty). */
function blockHasContent(block: AssistantMessage["content"][number]): boolean {
	switch (block.type) {
		case "text":
			return block.text !== "";
		case "thinking":
			return block.thinking !== "";
		default:
			return true;
	}
}

/**
 * Whether an event is the first output of the response: a text/thinking/tool-call delta, or a start/end event
 * whose partial already has content. The opening `start` event and an empty `text_start` carry none.
 */
function carriesContent(event: AssistantMessageEvent): boolean {
	switch (event.type) {
		case "text_delta":
		case "thinking_delta":
		case "toolcall_delta":
			return true;
		case "done":
		case "error":
			return false;
		default:
			return event.partial.content.some(blockHasContent);
	}
}

/** Records the stream's timing on the sink as its events pass (doc/design/agent-runtime.md "Session statistics"). */
function observe(event: AssistantMessageEvent, providerSessionId: string, timing: TimingSink): void {
	if (event.type === "done" || event.type === "error") {
		timing.finish(providerSessionId);
		return;
	}
	if (carriesContent(event)) timing.noteFirst(providerSessionId);
}

/**
 * Replaces an SDK's opaque wrapper message ("Connection error.") with the transport failure's own. The
 * adapter has already reported the error; only its text changes, and only for a failure this request's fetch saw.
 */
function withFailureMessage(message: AssistantMessage, failure: NetworkFailure): AssistantMessage {
	const error = failure.error;
	if (error === undefined || message.stopReason !== "error" || message.errorMessage?.includes(error.message) === true) {
		return message;
	}
	return { ...message, errorMessage: error.message };
}

/**
 * Forwards a provider stream while observing it. A repetition hit ends this attempt with a recoverable error.
 * The source has already timed its final message (`AssistantMessageEventStream` stamps `durationMs` there), and
 * creating the forwarding stream after the request means it can never overwrite that: its own `#time` skips a
 * message that already has a duration or predates the stream.
 */
function tapStream(
	source: AssistantMessageEventStream,
	timing: { sink: TimingSink; providerSessionId: string } | undefined,
	failure: NetworkFailure,
	guard: { detector: RepetitionDetector; controller: AbortController; signal: AbortSignal } | undefined,
	logLabel = "metering",
): AssistantMessageEventStream {
	const forwarded = createAssistantMessageEventStream();
	void (async () => {
		let terminal = false;
		try {
			for await (const event of source) {
				if (guard !== undefined && !guard.signal.aborted) {
					const error = guard.detector.failure(event);
					if (error !== undefined) {
						if (timing) {
							observe(event, timing.providerSessionId, timing.sink);
							timing.sink.finish(timing.providerSessionId);
						}
						guard.controller.abort();
						forwarded.push({ type: "error", reason: "error", error });
						return;
					}
				}
				if (timing) observe(event, timing.providerSessionId, timing.sink);
				forwarded.push(event.type === "error" ? { ...event, error: withFailureMessage(event.error, failure) } : event);
				if (event.type === "done" || event.type === "error") terminal = true;
			}
		} catch (error) {
			// The protocol reports provider failures as error events, so an iteration error is a broken source.
			// End the forwarded iteration; its result stays pending, as the source's does.
			log.error("{label}: observing a provider stream failed: {error}", { label: logLabel, error });
			forwarded.end();
			return;
		}
		if (terminal) return;
		// A source that ended through `end(result)` without a done/error event: end the forwarded iteration now
		// and let its `result()` resolve with the source's outcome (a source ended through `end()` alone has
		// none, and its result stays pending like this one's).
		forwarded.end();
		void source.result().then((message) => forwarded.end(message));
	})();
	return forwarded;
}

/**
 * The adapters that accept `options.fetch` (node_modules/@earendil-works/pi-ai/dist/api/*.js). The Google
 * adapters throw on a custom fetch and Bedrock does not use fetch, so those keep pi-ai's message.
 */
const CUSTOM_FETCH_APIS = new Set([
	"openai-completions",
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
	"mistral-conversations",
	"pi-messages",
]);

type FetchOptions = { fetch?: typeof fetch; signal?: AbortSignal };

/** Remembers the transport failure of one request, so it can replace an SDK's opaque wrapper message. */
interface NetworkFailure {
	error: Error | undefined;
}

/** The host a fetch is sent to, for naming it in a network error. */
function requestHost(input: Parameters<typeof fetch>[0]): string {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	return new URL(url).host;
}

/** The ` (Cause: message, CODE)` suffix that keeps Node's error class and transport code. */
function causeText(error: unknown): string {
	const cause = (error as { cause?: { name?: string; message?: string; code?: string } }).cause;
	return cause ? ` (${cause.name}: ${cause.message}${cause.code ? `, ${cause.code}` : ""})` : "";
}

/**
 * A transport failure in crhs's words. The original message stays inside the new one, so pi-ai's retry
 * patterns ("terminated", "fetch failed", "socket hang up", ...) still match.
 */
function networkError(host: string, phase: "connecting" | "reading the streamed response", error: unknown): Error {
	const detail = error as { message?: string };
	return new Error(
		`Network error from crhs to ${host} while ${phase}: ${detail?.message ?? String(error)}${causeText(error)}`,
		{ cause: error },
	);
}

/** A user's stop is not a network failure: an AbortError or an aborted request signal passes through. */
function isAbort(error: unknown, signal: AbortSignal | null | undefined): boolean {
	return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

/**
 * Wraps a fetch so a connection or body-stream failure names the host, the phase and the underlying cause
 * (doc/design/agent-runtime.md "Provider network errors"). A successful response's body is forwarded chunk by
 * chunk; an HTTP error response is returned untouched because the provider SDK builds its error from the status.
 */
function networkFetch(fetchFn: typeof fetch, failure: NetworkFailure): typeof fetch {
	return async (input, init) => {
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		const host = requestHost(input);
		let response: Response;
		try {
			response = await fetchFn(input, init);
		} catch (error) {
			if (isAbort(error, signal)) throw error;
			failure.error = networkError(host, "connecting", error);
			throw failure.error;
		}
		const source = response.body;
		if (!response.ok || source === null) return response;
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				const reader = source.getReader();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) {
							controller.close();
							return;
						}
						controller.enqueue(value);
					}
				} catch (error) {
					if (isAbort(error, signal)) {
						controller.error(error);
						return;
					}
					failure.error = networkError(host, "reading the streamed response", error);
					controller.error(failure.error);
				}
			},
		});
		return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
	};
}

/** Adds the network-error fetch to a request's options when its adapter accepts one. */
function withNetworkFetch<O extends FetchOptions | undefined>(
	model: { api: string },
	options: O,
	failure: NetworkFailure,
): O {
	if (!CUSTOM_FETCH_APIS.has(model.api)) return options;
	return { ...options, fetch: networkFetch(options?.fetch ?? globalThis.fetch, failure) } as O;
}

/**
 * Wraps a direct `streamSimple` call (Auto Review, title generation) with the same network-error fetch and
 * error-message replacement that `meteredModels` applies to Harness streams, so transport failures carry the
 * host, phase and cause and remain classifiable by `isRetryableAssistantError`.
 */
export function streamWithNetworkErrors<O extends FetchOptions | undefined>(
	model: { api: string },
	options: O,
	open: (wrappedOptions: O) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	if (!CUSTOM_FETCH_APIS.has(model.api)) return open(options);
	const failure: NetworkFailure = { error: undefined };
	const stream = open(withNetworkFetch(model, options, failure));
	return tapStream(stream, undefined, failure, undefined, "provider stream");
}

/**
 * Wraps the Harness's `Models` so that its model requests are metered. In durable 1.4.0 generation streams
 * (`streamSimple`) while context compaction summarizes with `completeSimple`, and the compaction task is the only
 * caller of `completeSimple` inside a Harness (doc/design/agent-runtime.md "Quota and token accounting"). The request carries the
 * conversation's provider session id, which identifies the session to charge; Auto Review calls its own `Models`
 * and is charged where it runs. The summary is a separate request stream with a different prefix, so its
 * `sessionId` is replaced by `compactionSessionId` (doc/design/agent-runtime.md "Custom providers"); metering still
 * reports the original id, which is the one the session mapping knows.
 *
 * Generation streams are also timed here (doc/design/agent-runtime.md "Session statistics"): `begin` at the call, `noteFirst` on
 * the first event carrying content and `finish` at done/error. Timing therefore needs no viewer and records
 * exactly the generation calls the extension's `afterResponse` sees. `completeSimple` (compaction, and title
 * generation and Auto Review through their own registry) starts no entry, so it can never be read as a step's
 * timing; neither can `streamDeferred`, whose polls produce no new generation.
 */
export function meteredModels(
	models: Models,
	onComplete: CompleteMeter,
	timing: () => TimingSink | undefined,
	compactionSessionId?: (providerSessionId: string) => string,
	repetitionDetection?: () => SystemSettingsRepetitionDetection | undefined,
): Models {
	return new Proxy(models, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			if (property === "completeSimple") {
				return async (...args: Parameters<Models["completeSimple"]>) => {
					const failure: NetworkFailure = { error: undefined };
					const options = withNetworkFetch(args[0], args[2], failure);
					const providerSessionId = options?.sessionId;
					const requestOptions =
						providerSessionId !== undefined && compactionSessionId !== undefined
							? { ...options, sessionId: compactionSessionId(providerSessionId) }
							: options;
					const result = await target.completeSimple(args[0], args[1], requestOptions);
					const message = withFailureMessage(result, failure);
					if (providerSessionId) await onComplete(providerSessionId, message, args[1]);
					return message;
				};
			}
			if (property === "streamSimple" || property === "stream") {
				return (...args: unknown[]) => {
					const failure: NetworkFailure = { error: undefined };
					let options = withNetworkFetch(args[0] as { api: string }, args[2] as FetchOptions | undefined, failure);
					const providerSessionId = (options as { sessionId?: string } | undefined)?.sessionId;
					const sink = timing();
					const observed = sink && providerSessionId ? { sink, providerSessionId } : undefined;
					const settings = repetitionDetection?.();
					let guard: Parameters<typeof tapStream>[3];
					if (settings?.enabled && (settings.checkReasoning || settings.checkText)) {
						const controller = new AbortController();
						const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
						guard = { detector: new RepetitionDetector(settings), controller, signal };
						options = { ...options, signal };
					}
					const callArgs = [args[0], args[1], options];
					if (!observed && !guard) return value.apply(target, callArgs);
					observed?.sink.begin(observed.providerSessionId);
					let stream: AssistantMessageEventStream;
					try {
						stream = value.apply(target, callArgs) as AssistantMessageEventStream;
					} catch (error) {
						// No stream exists to end; the failure signal must not outlive the call.
						observed?.sink.clear(observed.providerSessionId);
						throw error;
					}
					return tapStream(stream, observed, failure, guard);
				};
			}
			return value.bind(target);
		},
	});
}
