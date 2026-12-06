import { escapeMarkdown } from "./messages.ts";

const CLIP_CHARS = 500;

/** Parses `/command@bot args`; undefined when the text is not a command. */
export function parseCommand(text: string | null): { name: string; args: string[] } | undefined {
	if (!text?.startsWith("/")) return undefined;
	const [head = "", ...rest] = text.trim().split(/\s+/);
	const name = head.slice(1).split("@")[0]?.toLowerCase() ?? "";
	if (name === "") return undefined;
	return { name, args: rest };
}

/**
 * The argument of a list command: none is the first page, `page <n>` is another page, and `<n>` is the n-th item of
 * the whole list, which is numbered across pages. Anything else is refused with the command's hint.
 */
type ListArgs = { kind: "page"; page: number } | { kind: "index"; index: number } | { kind: "invalid" };

function positiveNumber(raw: string | undefined): number | undefined {
	if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function parseListArgs(args: readonly string[]): ListArgs {
	if (args.length === 0) return { kind: "page", page: 1 };
	if (args[0]?.toLowerCase() === "page") {
		const page = positiveNumber(args[1]);
		return page === undefined ? { kind: "invalid" } : { kind: "page", page };
	}
	const index = positiveNumber(args[0]);
	return index === undefined ? { kind: "invalid" } : { kind: "index", index };
}

/** A numbered line of a choice list; the number is global, so page 2 starts at 6. */
export function numberedItem(offset: number, text: string, selected: boolean): string {
	return `${offset + 1}. ${selected ? "✓ " : ""}${escapeMarkdown(text)}`;
}

export function clip(text: string, limit = CLIP_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}
