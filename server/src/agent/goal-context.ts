import type { SessionGoal } from "@crh/api";
import type { Message } from "@earendil-works/pi-ai";

export function appendGoalContext(messages: readonly Message[], goal: SessionGoal | null): Message[] | undefined {
	if (!goal || goal.state === "complete") return undefined;
	const index = messages.findLastIndex((message) => message.role === "user");
	const message = messages[index];
	if (message?.role !== "user") return undefined;
	const data = JSON.stringify({
		id: goal.id,
		revision: goal.revision,
		objective: goal.objective,
		state: goal.state,
		reason: goal.reason,
	}).replace(/</g, "\\u003c");
	const block = {
		type: "text" as const,
		text: `\n\n<session-goal>${data}</session-goal>\nWork toward the current goal using the latest user input. Only call goal_update to report a concrete blocker or verified completion. Use your reply and todo list for ordinary progress.`,
	};
	const content =
		typeof message.content === "string"
			? [{ type: "text" as const, text: message.content }, block]
			: [...message.content, block];
	const result = [...messages];
	result[index] = { ...message, content };
	return result;
}
