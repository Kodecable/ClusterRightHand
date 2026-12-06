import { editDistance } from "../util/text.ts";

/**
 * The argument names a tool call uses, checked before the Harness validates its arguments
 * (doc/design/agent-runtime.md "Cluster tools"). The Harness validates against the tool's JSON Schema and reports
 * the engine's verdict, where an undeclared name becomes `command: schema is false` (the `additionalProperties`
 * sub-schema is literally `false`) plus `root: must not have additional properties`: neither names what the tool
 * accepts, and a model cannot tell what to change. A tool's `prepareArguments` runs first and its throw is the
 * call's `invalid_arguments` diagnostic, so this replaces that message with one the model can act on.
 *
 * The check walks the whole argument tree: a nested object (`size.col`), an array of objects
 * (`edits[0].newText`) and a union of object shapes (`source.patj` versus `node`+`path` or `library`+`path`) each
 * report the names that shape accepts. A union reports a name only when every variant rejects it, an open object
 * (`additionalProperties` not `false`) reports nothing, and a `$ref` is followed into the document's own
 * definitions. Types, ranges and constraints stay the Harness's.
 */

/** How deep the walk follows an argument tree; a recursive schema stops being useful long before this. */
const MAX_DEPTH = 12;

/** The names one object shape accepts, with the required ones marked. */
interface Accepted {
	readonly names: readonly string[];
	readonly required: ReadonlySet<string>;
	/** The shape names further arguments by pattern, not by name. */
	readonly patterns: boolean;
	/** Set for a union of shapes: each variant's names, reported as "takes one of". */
	readonly variants?: readonly Accepted[];
}

/** One name the schema does not declare, at the object that does not declare it. */
interface Violation {
	/** The path of the object in the arguments; empty at the root. */
	readonly parent: readonly string[];
	readonly name: string;
	readonly accepted: Accepted;
}

type Schema = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize the session exec alias before validating against the published schema. */
export function normalizeExecArguments(args: unknown): unknown {
	if (!isRecord(args) || Object.hasOwn(args, "cmd") || Object.hasOwn(args, "argv") || !Object.hasOwn(args, "command")) {
		return args;
	}
	const { command, ...rest } = args;
	return { ...rest, cmd: command };
}

function isSchema(value: unknown): value is Schema {
	return isRecord(value) || value === true || value === false;
}

function schemaOf(value: unknown): Schema | undefined {
	return isRecord(value) ? value : undefined;
}

function requiredOf(schema: Schema): ReadonlySet<string> {
	return new Set(
		Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [],
	);
}

/** The names an object schema declares, or undefined where it is not an object shape at all. */
function acceptedOf(schema: Schema): Accepted | undefined {
	if (schema.type !== "object" && !isRecord(schema.properties)) return undefined;
	return {
		names: Object.keys(isRecord(schema.properties) ? schema.properties : {}),
		required: requiredOf(schema),
		patterns: isRecord(schema.patternProperties) && Object.keys(schema.patternProperties).length > 0,
	};
}

/** Resolves a local `$ref` (`#/definitions/x` or `#/$defs/x`) against the document's root. */
function resolve(schema: Schema, root: Schema): Schema {
	const reference = schema.$ref;
	if (typeof reference !== "string" || !reference.startsWith("#/")) return schema;
	let node: unknown = root;
	for (const segment of reference.slice(2).split("/")) {
		if (!isRecord(node)) return schema;
		node = node[segment.replaceAll("~1", "/").replaceAll("~0", "~")];
	}
	return isRecord(node) ? node : schema;
}

/** The union's object variants, if this is a union of object shapes. */
function unionVariants(schema: Schema): Schema[] | undefined {
	const variants = schema.anyOf ?? schema.oneOf;
	if (!Array.isArray(variants)) return undefined;
	const objects = variants.flatMap((variant) => {
		const resolved = schemaOf(variant);
		return resolved !== undefined && acceptedOf(resolved) !== undefined ? [resolved] : [];
	});
	return objects.length === 0 ? undefined : objects;
}

/**
 * Throws when `args` names an argument its schema does not declare, anywhere in the tree, with the accepted names
 * and, for a name that looks like a typo or an abbreviation, the closest accepted one. Returns otherwise; never
 * touches `args`.
 */
export function assertArgumentNames(tool: string, parameters: unknown, args: unknown): void {
	const root = schemaOf(parameters);
	if (root === undefined || !isRecord(args)) return;
	const violations: Violation[] = [];
	walk(root, args, [], root, 0, new Set(), violations);
	if (violations.length === 0) return;
	throw new Error(describe(tool, violations));
}

/** Collects the undeclared names under `value`, following the schemas that apply to it. */
function walk(
	schemaValue: unknown,
	value: unknown,
	parent: readonly string[],
	root: Schema,
	depth: number,
	seen: ReadonlySet<Schema>,
	violations: Violation[],
): void {
	if (depth > MAX_DEPTH || !isSchema(schemaValue)) return;
	const schema = resolve(schemaOf(schemaValue) ?? {}, root);
	if (seen.has(schema)) return;
	const variants = unionVariants(schema);
	if (variants !== undefined) {
		walkUnion(variants, value, parent, root, depth, new Set([...seen, schema]), violations);
		return;
	}
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const patterns = patternsOf(schema);
	if (Array.isArray(value)) {
		walkItems(schema.items, value, parent, root, depth, seen, violations);
		return;
	}
	if (!isRecord(value)) return;
	const accepted = acceptedOf(schema);
	const additional = schema.additionalProperties;
	for (const [name, child] of Object.entries(value)) {
		const declared = Object.hasOwn(properties, name) ? properties[name] : undefined;
		const pattern = declared === undefined ? patterns.find((entry) => entry.pattern.test(name)) : undefined;
		if (declared !== undefined) walk(declared, child, [...parent, name], root, depth + 1, seen, violations);
		else if (pattern !== undefined) walk(pattern.schema, child, [...parent, name], root, depth + 1, seen, violations);
		else if (additional === false && accepted !== undefined)
			violations.push({
				parent,
				name,
				accepted: { names: accepted.names, required: accepted.required, patterns: accepted.patterns },
			});
		else if (isRecord(additional)) walk(additional, child, [...parent, name], root, depth + 1, seen, violations);
	}
}

/** An array: each element against the item schema, at its own path (`edits[0]`). */
function walkItems(
	items: unknown,
	value: readonly unknown[],
	parent: readonly string[],
	root: Schema,
	depth: number,
	seen: ReadonlySet<Schema>,
	violations: Violation[],
): void {
	for (const [index, child] of value.entries()) {
		const schema = Array.isArray(items) ? items[index] : items;
		walk(schema, child, indexed(parent, index), root, depth + 1, seen, violations);
	}
}

/**
 * A union of object shapes: a name is undeclared only where every variant rejects it, and the message then names
 * the shapes rather than one flat list, because no single list describes them.
 */
function walkUnion(
	variants: readonly Schema[],
	value: unknown,
	parent: readonly string[],
	root: Schema,
	depth: number,
	seen: ReadonlySet<Schema>,
	violations: Violation[],
): void {
	if (!isRecord(value)) return;
	const rejected = variants.map((variant) => {
		const found: Violation[] = [];
		walk(variant, value, parent, root, depth + 1, seen, found);
		return new Set(found.map((violation) => violation.name));
	});
	const first = rejected[0];
	if (first === undefined) return;
	const everywhere = [...first.keys()].filter((name) => rejected.every((names) => names.has(name)));
	if (everywhere.length === 0) return;
	const shapes = variants.flatMap((variant) => {
		const accepted = acceptedOf(variant);
		return accepted === undefined ? [] : [accepted];
	});
	const names = [...new Set(shapes.flatMap((shape) => shape.names))];
	for (const name of everywhere) {
		violations.push({ parent, name, accepted: { names, required: new Set(), patterns: false, variants: shapes } });
	}
}

function patternsOf(schema: Schema): { pattern: RegExp; schema: unknown }[] {
	if (!isRecord(schema.patternProperties)) return [];
	return Object.entries(schema.patternProperties).flatMap(([pattern, value]) => {
		try {
			return [{ pattern: new RegExp(pattern), schema: value }];
		} catch {
			return [];
		}
	});
}

/** `parent[i]`: the path of an array element. */
function indexed(parent: readonly string[], index: number): string[] {
	if (parent.length === 0) return [`[${index}]`];
	return [...parent.slice(0, -1), `${parent.at(-1) ?? ""}[${index}]`];
}

/** The message the model reads: the undeclared names, the accepted ones, and the closest match. */
function describe(tool: string, violations: readonly Violation[]): string {
	// Names at different objects cannot share one "takes" sentence: one line each.
	const first = violations[0];
	if (first === undefined) return `${tool}: unknown argument`;
	const parents = new Set(violations.map((violation) => violation.parent.join(".")));
	if (parents.size > 1) return violations.map((violation) => `${tool}: ${sentence(violation)}`).join("\n");
	const names = violations.map((violation) => named(violation)).join(", ");
	const head =
		first.parent.length === 0
			? `${tool}: unknown ${violations.length === 1 ? "argument" : "arguments"} ${names}.`
			: `${tool}: unknown argument ${names}.`;
	return `${head} ${takes(first.parent, first.accepted)}`;
}

/** One undeclared name, with the full path and the accepted name it looks like. */
function named(violation: Violation): string {
	const path = [...violation.parent, violation.name].join(".");
	const close = closestName(violation.name, violation.accepted.names);
	if (close === undefined) return `\`${path}\``;
	const suggestion = [...violation.parent, close].join(".");
	return `\`${path}\` (did you mean \`${suggestion}\`?)`;
}

/** What the object at `parent` accepts. */
function takes(parent: readonly string[], accepted: Accepted): string {
	const head = parent.length === 0 ? "The tool" : `\`${parent.join(".")}\``;
	if (accepted.variants !== undefined) {
		const shapes = accepted.variants.map((shape) => `{${nameList(shape)}}`).join(" or ");
		return `${head} takes one of: ${shapes}.`;
	}
	if (accepted.names.length === 0 && accepted.patterns)
		return `${head} accepts only names matching its declared patterns.`;
	if (accepted.names.length === 0) return `${head} takes no arguments.`;
	return `${head} takes: ${nameList(accepted)}.`;
}

/** `rows (required), cols`: the names, marking the required ones. */
function nameList(shape: Accepted): string {
	return shape.names.map((name) => (shape.required.has(name) ? `${name} (required)` : name)).join(", ");
}

/** One undeclared name at an object of its own, for the per-line form. */
function sentence(violation: Violation): string {
	return `unknown argument ${named(violation)}. ${takes(violation.parent, violation.accepted)}`;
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
