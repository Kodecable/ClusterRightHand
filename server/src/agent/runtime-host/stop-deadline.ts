/**
 * A stop's wait for an aborted conversation, bounded. `Conversation.abort()` marks the conversation's tasks and resolves
 * only once it is idle: a tool call that ignores its abort signal would hold the stop (and every request queued behind
 * it on the session) until the call ends on its own. After the deadline the stop warns, naming the calls still running,
 * and goes on; the abort keeps waiting in the background.
 */

import type { Conversation } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import { getServerLogger } from "../../logging/logging.ts";
import type { RuntimeHost } from "../runtime-core.ts";

const log = getServerLogger("agent");

/** The default deadline of a stop's idle wait, in milliseconds. */
export const STOP_IDLE_DEADLINE_MS = 15_000;

/**
 * Aborts `conversation` and waits for it to go idle, at most the deadline. Returns `{}` once it is idle, or
 * `{ late }` with the wait still in flight when the deadline passed first; the caller may await `late` later,
 * and `late` never rejects.
 */
export async function abortWithDeadline(
	host: RuntimeHost,
	sessionId: string,
	conversation: Conversation,
): Promise<{ late?: Promise<void> }> {
	const deadlineMs = host.options.stopIdleDeadlineMs ?? STOP_IDLE_DEADLINE_MS;
	let failed: unknown;
	const idle = conversation.abort(host.context).then(
		() => true as const,
		(err: unknown) => {
			failed = err;
			return true as const;
		},
	);
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), deadlineMs);
	});
	const settled = await Promise.race([idle, late]);
	clearTimeout(timer);
	if (settled) {
		if (failed !== undefined) throw failed;
		return {};
	}
	const startedAt = Date.now();
	log.warn("session {sessionId} did not stop within {deadlineMs} ms of its abort; still running: {runningCalls}", {
		sessionId,
		deadlineMs,
		runningCalls: await runningCalls(host, conversation),
	});
	return {
		late: idle.then(() => {
			if (failed !== undefined) {
				log.warn("aborting session {sessionId} failed after the stop deadline: {error}", {
					sessionId,
					error: failed,
				});
			} else {
				log.warn("session {sessionId} went idle {elapsedMs} ms after the stop deadline", {
					sessionId,
					elapsedMs: Date.now() - startedAt,
				});
			}
		}),
	};
}

/** The tool calls of the conversation's live round that have not finished, for the warning. */
async function runningCalls(host: RuntimeHost, conversation: Conversation): Promise<string> {
	try {
		const live = await host.harness().snapshot(LiveDoc, conversation.id, host.context);
		const calls = [
			...(live?.tools ?? [])
				.filter((slot) => slot.status !== "done")
				.map((slot) => `${slot.name} (${slot.callId}, ${slot.status})`),
			...(live?.nestedTools ?? [])
				.filter((slot) => slot.status !== "done")
				.map((slot) => `${slot.name} (${slot.callId}, nested, ${slot.status})`),
		];
		if (calls.length > 0) return calls.join(", ");
		if (live?.generation) return "no tool call; the model's generation";
		if (live?.compactions?.length) return "no tool call; a compaction";
		if (live?.run?.afterRun) return "no tool call; the run's afterRun tasks";
		return live?.run ? "no tool call; the run" : "nothing visible (the run already ended)";
	} catch (err) {
		return `unknown (reading the live state failed: ${err instanceof Error ? err.message : String(err)})`;
	}
}
