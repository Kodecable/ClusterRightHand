import { editDistance } from "../util/text.ts";

/**
 * The argument names a tool call uses, checked before the Harness validates its arguments
 * (doc/design/agent-runtime.md "Cluster tools"). The Harness validates against the tool's JSON Schema and reports
 * the engine's verdict, where an undeclared name becomes `command: schema is false` (the `additionalProperties`
 * sub-schema is literally `false`) plus `root: must not have additional properties`: neither names what the tool
 * accepts, and a model cannot tell what to change. A tool's `prepareArguments` runs first and its throw is the
 * call's `invalid_arguments` diagnostic, so this replaces that message with one the model can act on.
 *
 * Only names are checked here; types, ranges and the rest stay the Harness's. Names are checked at the top level
 * only, and a schema that accepts free-form objects (`additionalProperties` other than `false`) is left alone.
 */

/** A schema as the model receives it, reduced to what naming an argument needs. */
interface Shape {
	readonly properties: Record<string, unknown>;
	readonly required: ReadonlySet<string>;
	readonly patterns: readonly RegExp[];
	/** `additionalProperties: false`: a name outside the shape is an error. */
	readonly closed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shapeOf(parameters: unknown): Shape | undefined {
	if (!isRecord(parameters) || parameters.type !== "object") return undefined;
	const properties = isRecord(parameters.properties) ? parameters.properties : {};
	const required = new Set(
		Array.isArray(parameters.required)
			? parameters.required.filter((key): key is string => typeof key === "string")
			: [],
	);
	const patterns = isRecord(parameters.patternProperties)
		? Object.keys(parameters.patternProperties).flatMap((pattern) => {
				try {
					return [new RegExp(pattern)];
				} catch {
					return [];
				}
			})
		: [];
	return { properties, required, patterns, closed: parameters.additionalProperties === false };
}

/**
 * Throws when `args` names an argument the tool's schema does not declare, with the accepted names and, for a name
 * that looks like a typo or an abbreviation, the closest accepted one. Returns otherwise; never touches `args`.
 */
export function assertArgumentNames(tool: string, parameters: unknown, args: unknown): void {
	const shape = shapeOf(parameters);
	if (shape === undefined || !shape.closed || !isRecord(args)) return;
	const accepted = Object.keys(shape.properties);
	const unknown = Object.keys(args).filter(
		(key) => !Object.hasOwn(shape.properties, key) && !shape.patterns.some((pattern) => pattern.test(key)),
	);
	if (unknown.length === 0) return;
	const names = unknown.map((name) => named(name, accepted)).join(", ");
	const takes =
		accepted.length > 0
			? `The tool takes: ${accepted.map((key) => (shape.required.has(key) ? `${key} (required)` : key)).join(", ")}.`
			: shape.patterns.length > 0
				? "The tool accepts only names matching its declared patterns."
				: "The tool takes no arguments.";
	throw new Error(`${tool}: unknown ${unknown.length === 1 ? "argument" : "arguments"} ${names}. ${takes}`);
}

/** One name as the model wrote it, with the accepted name it most looks like. */
function named(name: string, accepted: readonly string[]): string {
	const close = closestName(name, accepted);
	return close === undefined ? `\`${name}\`` : `\`${name}\` (did you mean \`${close}\`?)`;
}

/** The accepted name an undeclared one looks like: a typo, a different case or separator, or an abbreviation. */
function closestName(name: string, accepted: readonly string[]): string | undefined {
	const needle = normalizeName(name);
	let best: { name: string; rank: number } | undefined;
	for (const candidate of accepted) {
		const normalized = normalizeName(candidate);
		if (normalized === "") continue;
		if (normalized === needle) return candidate;
		const distance = editDistance(needle, normalized);
		// One edit per three characters catches a typo without matching unrelated names.
		const typos = distance <= Math.max(1, Math.floor(Math.min(needle.length, normalized.length) / 3));
		// An abbreviation ("cmd" for "command") is only caught by its letters, in order, from the same first letter.
		const abbreviated =
			normalized.length >= 2 &&
			normalized.length < needle.length &&
			normalized[0] === needle[0] &&
			isSubsequence(normalized, needle);
		if (!typos && !abbreviated) continue;
		const rank = typos ? distance : Number.MAX_SAFE_INTEGER;
		if (best === undefined || rank < best.rank) best = { name: candidate, rank };
	}
	return best?.name;
}

function normalizeName(name: string): string {
	return name.toLowerCase().replace(/[-_]/g, "");
}

/** Whether `short`'s characters appear in `long` in order. */
function isSubsequence(short: string, long: string): boolean {
	let index = 0;
	for (const character of long) {
		if (character === short[index]) index += 1;
		if (index === short.length) return true;
	}
	return short.length === 0;
}
