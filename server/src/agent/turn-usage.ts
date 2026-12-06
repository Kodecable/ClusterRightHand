/**
 * Turn-level usage aggregation (doc/design/webui.md "Message rendering"): the summed model usage of one
 * turn, for the badge beside its final reply's copy and fork buttons. The server computes it while it reads
 * a transcript page; nothing is stored. A subagent session and a turn longer than the cap get no badge.
 */

import type { TurnUsage, Usage } from "@crh/api";
import type { EntryRecord as PiEntryRecord } from "@earendil-works/pi-durable";

/**
 * The most entries one turn may hold and still get a badge. A longer turn is skipped without reading the
 * rest, so a pathological loop cannot turn a transcript page into an unbounded scan; the client hides the
 * badge when the field is absent.
 */
export const MAX_TURN_USAGE_ENTRIES = 512;

/** A user input (with or without attachments) or a job notice starts a turn; everything else belongs to it. */
export function isTurnStart(entry: Pick<PiEntryRecord, "kind" | "data">): boolean {
	if (
		entry.kind !== "pi.user" &&
		entry.kind !== "crh.user_input" &&
		entry.kind !== "crh.notice" &&
		entry.kind !== "crh.goal_round"
	)
		return false;
	const { data } = entry;
	return !(data !== null && typeof data === "object" && !Array.isArray(data) && data.turnStart === false);
}

/** The entry's last assistant message ended without tool calls, so the entry can be a turn's final reply. */
export function isFinalAssistantEntry(entry: PiEntryRecord): boolean {
	const message = [...(entry.model ?? [])].reverse().find((candidate) => candidate.role === "assistant");
	if (message?.role !== "assistant") return false;
	return !message.content.some((block) => block.type === "toolCall") && message.stopReason !== "toolUse";
}

/**
 * The summed usage of one turn's entries, or undefined when no call reported any. `entries` is the turn
 * without its starting user input; more than `MAX_TURN_USAGE_ENTRIES` entries are refused.
 */
export function turnUsageOfEntries(entries: readonly PiEntryRecord[]): TurnUsage | undefined {
	if (entries.length > MAX_TURN_USAGE_ENTRIES) return undefined;
	const usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const models: TurnUsage["models"] = [];
	const seen = new Set<string>();
	let found = false;
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			if (message.role !== "assistant") continue;
			const provider = message.provider;
			const modelId = message.model;
			if (typeof provider === "string" && typeof modelId === "string" && modelId !== "") {
				const key = `${provider}/${modelId}`;
				if (!seen.has(key)) {
					seen.add(key);
					models.push({ provider, modelId });
				}
			}
			const reported = message.usage;
			if (reported === undefined) continue;
			found = true;
			usage.input += reported.input;
			usage.output += reported.output;
			usage.cacheRead += reported.cacheRead;
			usage.cacheWrite += reported.cacheWrite;
			usage.cost.input += reported.cost?.input ?? 0;
			usage.cost.output += reported.cost?.output ?? 0;
			usage.cost.cacheRead += reported.cost?.cacheRead ?? 0;
			usage.cost.cacheWrite += reported.cost?.cacheWrite ?? 0;
			usage.cost.total += reported.cost?.total ?? 0;
		}
	}
	if (!found) return undefined;
	// The same measure the session statistics and the quota use: the input includes both cache kinds.
	usage.totalTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
	return { usage, models };
}
