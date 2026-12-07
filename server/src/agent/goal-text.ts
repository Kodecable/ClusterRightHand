import { replaceInvalidText } from "../util/text.ts";

export const GOAL_MAX_CHARS = 4000;

/** What a `/goal …` message asks for: a new objective, or a pause. */
export type GoalMessage = { kind: "set"; objective: string } | { kind: "pause" };

/**
 * Parse a `/goal …` message typed into a session (doc/design/agent-runtime.md "Session goals"): the
 * objective of `/goal <objective>`, or a pause for `/goal pause`. A bare `/goal`, and every other text,
 * is not a goal message. The rules match the WebUI's `parseSlashCommand`: the name is case-sensitive and
 * the argument is trimmed.
 */
export function parseGoalMessage(text: string): GoalMessage | undefined {
	const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (match === null) return undefined;
	const args = (match[1] ?? "").trim();
	if (args === "") return undefined;
	if (args === "pause") return { kind: "pause" };
	return { kind: "set", objective: replaceInvalidText(args) };
}
