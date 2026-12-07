import { copyJson } from "@earendil-works/chord/json";
import {
	type Conversation,
	defineDoc,
	InboxDoc,
	type InboxItem,
	LiveDoc,
	placeInput,
	prepareBoundary,
	startRun,
	type UserInput,
} from "@earendil-works/pi-durable";
import type { RuntimeHost } from "./runtime-core.ts";
import { skillInputSettings } from "./skill-input.ts";

type QueuedMessage = Exclude<InboxItem, { mode: "write" }>;

/** The inbox is set aside durably while the old run and its work are being stopped. */
const Interruptions = defineDoc<{ queues: Record<string, QueuedMessage[]> }>({
	kind: "crh.interruptions",
	version: 1,
	scope: "session",
	checkpointWhen: (state) => Object.keys(state.queues).length === 0,
	initial: () => ({ queues: {} }),
});

/** Reserve the clicked input and the rest of the queue on the same mutation line as boundary placement. */
export async function reserveInterruption(
	host: RuntimeHost,
	conversation: Conversation,
	sessionId: string,
	submissionId: string,
): Promise<boolean> {
	return conversation.commit(async (tx) => {
		const interruptions = await tx.doc(Interruptions);
		const reserved = interruptions.queues[sessionId];
		if (reserved) {
			if (String(reserved[0]?.id) !== submissionId) return false;
			host.sessionFlags.beginStop(sessionId);
			return true;
		}
		const live = await tx.doc(LiveDoc, conversation.id);
		if (!live.run) return false;
		const inbox = await tx.doc(InboxDoc, conversation.id);
		const items = copyJson(inbox.items) as InboxItem[];
		const clicked = items.find((item) => item.mode === "steer" && String(item.id) === submissionId);
		if (clicked?.mode !== "steer" || !(await tx.requestTaskAbort(live.run.taskId))) return false;
		host.sessionFlags.beginStop(sessionId);
		interruptions.queues[sessionId] = [
			clicked,
			...items.filter((item): item is QueuedMessage => item.mode !== "write" && item.id !== clicked.id),
		];
		inbox.items = items.filter((item) => item.mode === "write");
		return true;
	}, host.context);
}

/** Place the original submission first, restore the queue and start its run in one commit. */
export async function finishInterruption(
	host: RuntimeHost,
	conversation: Conversation,
	sessionId: string,
): Promise<void> {
	await conversation.commit(async (tx) => {
		const interruptions = await tx.doc(Interruptions);
		const [first, ...rest] = copyJson(interruptions.queues[sessionId] ?? []) as QueuedMessage[];
		if (!first) return;
		const inbox = await tx.doc(InboxDoc, conversation.id);
		const live = await tx.doc(LiveDoc, conversation.id);
		if (live.run) throw new Error("cannot resume an interrupted conversation before its run stops");
		const boundary = await prepareBoundary(
			tx,
			conversation.id,
			{
				steeringMode: "all",
				followUpMode: "one-at-a-time",
				resolveInput: skillInputSettings(host.db, host.cluster.libraryBackend).resolveInput,
			},
			first.entry,
		);
		const entry = await placeInput(tx, boundary, first.content as UserInput, first.entry, Date.now());
		tx.placeSubmission(first.id, entry.id);
		inbox.items = [...rest, ...(copyJson(inbox.items) as InboxItem[])];
		await startRun(tx, conversation.id, live, { inputs: [first.id], first: entry.id });
		delete interruptions.queues[sessionId];
	}, host.context);
}

export async function outstandingInterruptions(host: RuntimeHost): Promise<string[]> {
	return Object.keys((await host.harness().snapshot(Interruptions, host.context))?.queues ?? {});
}

export async function interruptionReserved(host: RuntimeHost, sessionId: string): Promise<boolean> {
	const state = await host.harness().snapshot(Interruptions, host.context);
	return state?.queues[sessionId] !== undefined;
}

/** A later explicit Stop also withdraws inputs reserved by a failed interruption. */
export async function cancelInterruption(host: RuntimeHost, sessionId: string): Promise<void> {
	await host.harness().commit(async (tx) => {
		const interruptions = await tx.doc(Interruptions);
		for (const item of interruptions.queues[sessionId] ?? []) {
			tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
		}
		delete interruptions.queues[sessionId];
	}, host.context);
}
