#!/usr/bin/env node
// Rejects imports that cross the WebUI's layer boundaries.
//
// Shared layers (components/, lib/, hooks/, markdown/) may be used by any feature but must not
// import features/ or app/; features may import each other (without file-level cycles or new
// bidirectional feature pairs) but must not import app/. Type imports count for layer boundaries
// because they still couple the layers. Tests are skipped: they may render shell pieces.
//
// Plain Node TypeScript, no dependencies.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { blankComments, bracketDepth } from "./lib/ts-imports.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = join(root, "web", "src");
const TEST_DIRS = new Set(["test", "tests", "__tests__"]);
const SHARED_LAYERS = new Set(["components", "lib", "hooks", "markdown"]);
/**
 * Known bidirectional feature-directory pairs caused by mutual domain presentation (not file-level
 * cycles). Shared query keys and cache invalidation belong in `lib/api/query-keys.ts`; introducing
 * a new bidirectional feature pair fails this check.
 */
const ALLOWED_FEATURE_BIDIRECTIONAL_PAIRS = new Set([
	"authorizations<->terminals",
	"node-groups<->nodes",
	"nodes<->tasks",
	"session-tools<->sessions",
	"tasks<->users",
]);

interface ImportRef {
	/** The import specifier as written. */
	specifier: string;
	/** The 1-based line the statement starts on. */
	line: number;
}

interface Violation {
	file: string;
	line: number;
	specifier: string;
	reason: string;
}

/** The line a character index falls on, counting from 1. */
function lineAt(source: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i += 1) {
		if (source.charAt(i) === "\n") line += 1;
	}
	return line;
}

/** Static `import ... from`, `export ... from` and side-effect imports, with line numbers. */
function parseStaticImports(source: string): ImportRef[] {
	const lines = blankComments(source).split("\n");
	const parsed: ImportRef[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined || !/^[ \t]*(import|export)\b/.test(line)) continue;
		const lineNumber = index + 1;
		// A multi-line named list keeps the statement open until its brackets close.
		let text = line;
		let depth = bracketDepth(text);
		while (depth > 0 && index + 1 < lines.length) {
			index += 1;
			const next = lines[index];
			if (next === undefined) break;
			text += `\n${next}`;
			depth += bracketDepth(next);
		}
		const statement = text.trim();
		const sideEffect = /^import\s+["']([^"']+)["']\s*;?$/.exec(statement);
		const sideEffectSpecifier = sideEffect?.[1];
		if (sideEffectSpecifier !== undefined) {
			parsed.push({ specifier: sideEffectSpecifier, line: lineNumber });
			continue;
		}
		const match = /^(import|export)\s+(?:type\s+)?([\s\S]+?)\s+from\s*["']([^"']+)["']\s*;?$/.exec(statement);
		const specifier = match?.[3];
		if (specifier !== undefined) parsed.push({ specifier, line: lineNumber });
	}
	return parsed;
}

/** All imports, including `import("...")` expressions. */
function parseImports(source: string): ImportRef[] {
	const parsed = parseStaticImports(source);
	const blanked = blankComments(source);
	for (const match of blanked.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
		const specifier = match[1];
		if (specifier === undefined || match.index === undefined) continue;
		parsed.push({ specifier, line: lineAt(blanked, match.index) });
	}
	return parsed;
}

/** The layer of a source-relative path: its first directory, or "" for a root file. */
function layerOf(relativePath: string): string {
	return relativePath.split(sep)[0] ?? "";
}

/** Resolves a local import specifier to a source-relative path, or undefined for external packages. */
function targetRelativePath(file: string, specifier: string): string | undefined {
	let target: string;
	if (specifier.startsWith("@/")) target = resolve(sourceRoot, specifier.slice(2));
	else if (specifier.startsWith(".")) target = resolve(dirname(file), specifier);
	else return undefined;
	const relativePath = relative(sourceRoot, target);
	if (relativePath === "" || relativePath.startsWith("..") || relativePath.includes(`..${sep}`)) return undefined;
	return relativePath;
}

/** The feature directory name of a `features/<name>/...` path, or undefined outside `features/`. */
function featureOf(relativePath: string): string | undefined {
	const parts = relativePath.split(sep);
	if (parts[0] !== "features") return undefined;
	return parts[1];
}

/** Resolves a local import specifier to an actual file in `knownFiles`, or undefined if unresolved. */
function resolveFileTarget(file: string, specifier: string, knownFiles: ReadonlySet<string>): string | undefined {
	const rel = targetRelativePath(file, specifier);
	if (rel === undefined) return undefined;
	const base = resolve(sourceRoot, rel);
	const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
	for (const candidate of candidates) {
		if (knownFiles.has(candidate)) return candidate;
	}
	return undefined;
}

/** Strongly connected components with more than one node (Tarjan). */
function findFileCycles(graph: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
	let nextIndex = 0;
	const indexOf = new Map<string, number>();
	const lowlinkOf = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const cycles: string[][] = [];

	const visit = (node: string): void => {
		indexOf.set(node, nextIndex);
		lowlinkOf.set(node, nextIndex);
		nextIndex += 1;
		stack.push(node);
		onStack.add(node);

		for (const next of graph.get(node) ?? []) {
			if (!indexOf.has(next)) {
				visit(next);
				lowlinkOf.set(node, Math.min(lowlinkOf.get(node) ?? 0, lowlinkOf.get(next) ?? 0));
			} else if (onStack.has(next)) {
				lowlinkOf.set(node, Math.min(lowlinkOf.get(node) ?? 0, indexOf.get(next) ?? 0));
			}
		}

		if (lowlinkOf.get(node) === indexOf.get(node)) {
			const component: string[] = [];
			while (true) {
				const top = stack.pop();
				if (top === undefined) break;
				onStack.delete(top);
				component.push(top);
				if (top === node) break;
			}
			if (component.length > 1) cycles.push(component.sort());
		}
	};

	for (const node of graph.keys()) {
		if (!indexOf.has(node)) visit(node);
	}
	return cycles;
}

/** Why an edge is forbidden, or undefined when it is allowed. */
function violationReason(fromLayer: string, toLayer: string): string | undefined {
	if (SHARED_LAYERS.has(fromLayer) && (toLayer === "features" || toLayer === "app")) {
		return `${fromLayer}/ must not import ${toLayer}/`;
	}
	if (fromLayer === "features" && toLayer === "app") return "features/ must not import app/";
	return undefined;
}

async function typescriptFiles(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (TEST_DIRS.has(entry.name)) continue;
			out.push(...(await typescriptFiles(path)));
		} else if (
			entry.isFile() &&
			(entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
			!entry.name.endsWith(".d.ts") &&
			!/\.(test|spec)\.tsx?$/.test(entry.name)
		) {
			out.push(path);
		}
	}
	return out;
}

async function main(): Promise<void> {
	let files: string[];
	try {
		files = (await typescriptFiles(sourceRoot)).sort();
	} catch (err) {
		console.error(`check-web-layers: cannot read ${sourceRoot}: ${(err as Error).message}`);
		process.exitCode = 1;
		return;
	}

	const knownFiles = new Set(files);
	const fileGraph = new Map<string, Set<string>>();
	const featureEdges = new Map<string, Set<string>>();
	const violations: Violation[] = [];
	for (const file of files) {
		const fromRel = relative(sourceRoot, file);
		const fromLayer = layerOf(fromRel);
		const fromFeature = featureOf(fromRel);
		const fileTargets = new Set<string>();
		fileGraph.set(file, fileTargets);
		for (const parsed of parseImports(await readFile(file, "utf8"))) {
			const toRel = targetRelativePath(file, parsed.specifier);
			if (toRel === undefined) continue;
			const toLayer = layerOf(toRel);
			const reason = violationReason(fromLayer, toLayer);
			if (reason !== undefined) {
				violations.push({ file: relative(root, file), line: parsed.line, specifier: parsed.specifier, reason });
			}
			const resolvedFile = resolveFileTarget(file, parsed.specifier, knownFiles);
			if (resolvedFile !== undefined && resolvedFile !== file) {
				fileTargets.add(resolvedFile);
			}
			const toFeature = featureOf(toRel);
			if (fromFeature !== undefined && toFeature !== undefined && fromFeature !== toFeature) {
				let targets = featureEdges.get(fromFeature);
				if (targets === undefined) {
					targets = new Set();
					featureEdges.set(fromFeature, targets);
				}
				targets.add(toFeature);
			}
		}
	}

	const fileCycles = findFileCycles(fileGraph);
	const bidirectionalPairs = new Set<string>();
	for (const [fromFeature, targets] of featureEdges) {
		for (const toFeature of targets) {
			if (fromFeature < toFeature && featureEdges.get(toFeature)?.has(fromFeature)) {
				bidirectionalPairs.add(`${fromFeature}<->${toFeature}`);
			}
		}
	}
	const unexpectedPairs = [...bidirectionalPairs]
		.filter((pair) => !ALLOWED_FEATURE_BIDIRECTIONAL_PAIRS.has(pair))
		.sort();
	const stalePairs = [...ALLOWED_FEATURE_BIDIRECTIONAL_PAIRS].filter((pair) => !bidirectionalPairs.has(pair)).sort();

	if (violations.length > 0 || fileCycles.length > 0 || unexpectedPairs.length > 0 || stalePairs.length > 0) {
		if (violations.length > 0) {
			console.error(
				`check-web-layers: ${violations.length} import${violations.length === 1 ? "" : "s"} violate the WebUI layer rules:`,
			);
			for (const violation of violations) {
				console.error(`  ${violation.file}:${violation.line} → ${violation.specifier} (${violation.reason})`);
			}
		}
		if (fileCycles.length > 0) {
			console.error(`check-web-layers: found ${fileCycles.length} file-level import cycle(s):`);
			for (const cycle of fileCycles) {
				console.error(`  ${cycle.map((f) => relative(root, f)).join(" <-> ")}`);
			}
		}
		if (unexpectedPairs.length > 0) {
			console.error(
				`check-web-layers: ${unexpectedPairs.length} new bidirectional feature pair(s) (move shared keys/helpers to lib/):`,
			);
			for (const pair of unexpectedPairs) console.error(`  ${pair}`);
		}
		if (stalePairs.length > 0) {
			console.error(
				`check-web-layers: ${stalePairs.length} resolved pair(s) can be removed from ALLOWED_FEATURE_BIDIRECTIONAL_PAIRS:`,
			);
			for (const pair of stalePairs) console.error(`  ${pair}`);
		}
		process.exitCode = 1;
		return;
	}

	console.log(
		`check-web-layers: ${files.length} files respect the WebUI layer boundaries (0 file cycles, ${bidirectionalPairs.size} allowed feature pairs)`,
	);
}

await main();
