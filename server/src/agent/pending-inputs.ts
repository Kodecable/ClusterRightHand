import type { PendingInput } from "@crh/api";
import { type Conversation, InboxDoc } from "@earendil-works/pi-durable";
import type { RuntimeHost } from "./runtime-core.ts";

/** The owner's steers shown in the transcript until the next boundary places them. */
export async function pendingInputs(host: RuntimeHost, conversation: Conversation): Promise<PendingInput[]> {
	const inbox = await host.harness().snapshot(InboxDoc, conversation.id, host.context);
	const pending: PendingInput[] = [];
	for (const input of inbox?.items ?? []) {
		if (input.mode !== "steer") continue;
		const submissionId = String(input.id);
		const data = input.entry?.data as { clientId?: unknown; attachments?: unknown } | undefined;
		pending.push({
			submissionId,
			clientId: typeof data?.clientId === "string" ? data.clientId : submissionId,
			text: firstText(input.content),
			attachmentCount: Array.isArray(data?.attachments) ? data.attachments.length : 0,
		});
	}
	return pending;
}

/** The first text block of a user message: the typed text, before attachment notes and the sent time. */
function firstText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const { type, text } = block as { type?: unknown; text?: unknown };
		if (type === "text" && typeof text === "string") return text;
	}
	return "";
}
