import type { ExtensionConfigField, Operation } from "@crh/api";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { InternalRequestIdentity } from "../api/context.ts";
import { UserError } from "../util/errors.ts";
import { type ApiDocumentLike, type ApiReference, type ApiRoute, buildApiReference } from "./api-reference.ts";
import { apiRequestOperation, runApiRequest } from "./api-request.ts";
import {
	closeDocumentPaths,
	closeSectionHeadings,
	DOC_PAGE_LINES,
	type DocDocument,
	findDirectory,
	findDocument,
	findSection,
	listDirectory,
	loadDocs,
	outlineLines,
	pageDocument,
	pageLines,
	prepareDocsSearch,
	searchDocs,
} from "./docs.ts";
import { defaultDocsRoot } from "./docs-source.ts";
import { dsSearch } from "./ds-search.ts";
import {
	type ExtensionCallContext,
	type ExtensionTool,
	ExtensionToolError,
	ExtensionUnavailableError,
} from "./model.ts";

/**
 * The built-in extension providers (doc/design/extensions.md "Built-in extensions"). A provider is code
 * that ships with crhs: `crhs-docs` serves the documentation and the API reference, `crhs-api` runs one
 * API request as the session owner. Their rows live in the same `extensions` table as MCP servers, so an
 * administrator can disable one, change its availability or turn "list directly" off like any other
 * extension.
 *
 * A provider states its own rule operations, which is what lets `api_request` become an `api.read`/`api.write`
 * operation on the request's route rather than an `ext.*` one. `createApp` configures the API document and the
 * router here once all routes are mounted; the documentation index is built lazily from the doc tree.
 */

export interface BuiltinExtensionProvider {
	/** The extension's stable name; also the reserved extension name. */
	readonly name: string;
	/** The description shown to the model: a constant, never stored or edited (doc/design/extensions.md "Extensions"). */
	readonly description: string;
	/**
	 * The settings an administrator gives it, such as an API key; none for most. A required setting must be
	 * set before the extension can be enabled, and a secret one is encrypted and never returned.
	 */
	readonly config?: readonly ExtensionConfigField[];
	/** The tools of the running crhs version; recomputed, so it cannot describe another version. */
	tools(): readonly ExtensionTool[];
	call(tool: string, args: Record<string, unknown>, context: ExtensionCallContext): Promise<unknown>;
	/** The rule operation of one call (doc/design/extensions.md "Rules and approvals"). */
	operation(tool: string, args: Record<string, unknown>): Operation;
}

const DOCS_DESCRIPTION = "The documentation and the API reference of this crhs version";
const API_DESCRIPTION = "The crhs API as the session owner, through the same routes and rules as the WebUI";

const SEARCH_DOCS_INPUT = {
	type: "object",
	properties: {
		query: {
			type: "string",
			description: 'Keywords to find, such as "extension approval" or "session rules"',
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: 20,
			description: "How many sections to return (default 5, at most 20)",
		},
	},
	required: ["query"],
};

const READ_DOC_INPUT = {
	type: "object",
	properties: {
		path: {
			type: "string",
			description:
				'A document, directory or text file path such as "design/extensions.md", "guide/" or "api/nodes.md"; ' +
				'"" or "/" is the documentation root',
		},
		section: {
			type: "string",
			description:
				"A heading or its anchor in a Markdown document, read with its subsections; omit for an outline, or to " +
				"read a directory or a text file whole",
		},
		offset: { type: "integer", minimum: 1, description: "Line to start at (1-based; default 1)" },
		limit: {
			type: "integer",
			minimum: 1,
			maximum: DOC_PAGE_LINES,
			description: `Lines to read (default ${DOC_PAGE_LINES})`,
		},
	},
	required: ["path"],
};

const API_REQUEST_INPUT = {
	type: "object",
	properties: {
		method: { type: "string", description: "HTTP method: GET, POST, PUT, PATCH or DELETE" },
		path: { type: "string", description: 'The API path, such as "/api/nodes" or "/api/nodes/<id>"' },
		query: {
			type: "object",
			description: "Query parameters as a JSON object of names to strings, numbers or booleans",
			additionalProperties: { type: ["string", "number", "boolean"] },
		},
		body: {
			type: ["object", "array"],
			description: "The JSON request body as an object (not a string holding JSON); at most 1 MiB",
		},
	},
	required: ["method", "path"],
};

const DOCS_TOOLS: readonly ExtensionTool[] = [
	{
		name: "search_docs",
		title: "Search the documentation",
		description:
			"Search the crhs documentation and API reference by keyword. Returns matching sections and text files " +
			"with their path, heading and a short snippet; read one with read_doc.",
		inputSchema: SEARCH_DOCS_INPUT,
		annotations: { readOnlyHint: true, idempotentHint: true },
	},
	{
		name: "read_doc",
		title: "Read a document",
		description:
			"Read the documentation. A directory path, or the root, lists its documents; a Markdown document without " +
			"a section shows its outline; a section reads with its subsections; a text file is read whole. Long " +
			"output is paged with offset and limit.",
		inputSchema: READ_DOC_INPUT,
		annotations: { readOnlyHint: true, idempotentHint: true },
	},
];

const API_TOOLS: readonly ExtensionTool[] = [
	{
		name: "api_request",
		title: "Make an API request",
		description:
			"Call one crhs API route as the session owner, through the same route definitions, access checks and " +
			"rules as the WebUI. Returns the status and the JSON response, or a description of a binary response. " +
			"Host metrics: GET /api/nodes/{id}/metrics?range=24h&points=24&fields=avg,max; series is optional and " +
			"defaults to an overview (up, uptime, cpu.total, load.1, mem totals, the first filesystem, net rates); " +
			"pass series such as cpu.total, mem.*, disk.* or net.rx_bytes_per_sec. The node id comes from list_nodes or " +
			"node_info; reading metrics needs no approval.",
		inputSchema: API_REQUEST_INPUT,
		annotations: null,
	},
];

/** The API document and router `createApp` hands to the built-in extensions once every route is mounted. */
export interface BuiltinApi {
	document: ApiDocumentLike;
	request: (input: Request, identity: InternalRequestIdentity) => Promise<Response>;
}

export interface BuiltinOptions {
	api?: BuiltinApi;
	/** Overrides the running version's doc tree; tests point at a fixture. */
	docsRoot?: string;
}

interface BuiltinState {
	docsRoot: string;
	api?: { request: BuiltinApi["request"]; reference: ApiReference };
}

let state: BuiltinState = { docsRoot: defaultDocsRoot() };
let documentCache: Promise<DocDocument[]> | undefined;

/** Called by `createApp` once the routes exist, and by tests that need a controlled API or doc tree. */
export function configureBuiltinExtensions(options: BuiltinOptions = {}): void {
	state = {
		docsRoot: options.docsRoot ?? defaultDocsRoot(),
		...(options.api
			? {
					api: {
						request: options.api.request,
						reference: buildApiReference(options.api.document),
					},
				}
			: {}),
	};
	documentCache = undefined;
}

function builtinDocuments(): Promise<DocDocument[]> {
	documentCache ??= loadDocs(state.docsRoot, state.api?.reference)
		.then((documents) => {
			prepareDocsSearch(documents);
			return documents;
		})
		.catch((err: unknown) => {
			documentCache = undefined;
			throw err;
		});
	return documentCache;
}

function textResult(...parts: string[]): CallToolResult {
	return {
		content: parts.filter((part) => part !== "").map((text) => ({ type: "text" as const, text })),
	};
}

function integer(value: unknown, what: string, fallback: number, min: number, max: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
		throw new UserError(`${what} must be an integer of at least ${min}`, "invalid_argument");
	}
	return Math.min(value, max);
}

async function searchDocsCall(args: Record<string, unknown>): Promise<CallToolResult> {
	const query = typeof args.query === "string" ? args.query.trim() : "";
	if (query === "") throw new UserError('search_docs needs a query, such as "extension approval"', "invalid_argument");
	const limit = integer(args.limit, "limit", 5, 1, 20);
	const results = searchDocs(await builtinDocuments(), query, limit);
	if (results.length === 0) {
		return textResult(
			`No documentation section matched ${JSON.stringify(query)}.`,
			"[docs search: no match; try fewer or different keywords]",
		);
	}
	const lines = results.map((result, index) => {
		const location = result.heading === "" ? result.path : `${result.path}#${result.heading}`;
		return `${index + 1}. ${location} — ${result.headingText}\n   ${result.snippet}`;
	});
	const first = results[0] as (typeof results)[number];
	const target =
		first.heading === ""
			? JSON.stringify(first.path)
			: `${JSON.stringify(first.path)}, ${JSON.stringify(first.heading)}`;
	return textResult(
		lines.join("\n\n"),
		`[docs search: ${results.length} section${results.length === 1 ? "" : "s"} for ${JSON.stringify(query)}; ` +
			`read one with read_doc(${target})]`,
	);
}

/** A section argument: omitted and empty mean the same, and a non-string is a caller error. */
function sectionArgument(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new UserError("section must be a string", "invalid_argument");
	const wanted = value.trim();
	return wanted === "" ? undefined : wanted;
}

function missingDoc(path: string, documents: readonly DocDocument[]): never {
	const close = closeDocumentPaths(documents, path);
	throw new UserError(
		`no documentation at ${JSON.stringify(path)}${close.length === 0 ? "" : `; close matches: ${close.join(", ")}`}`,
		"not_found",
	);
}

/** A directory's immediate children: subdirectories first, then documents with their titles. */
function directoryListingLines(documents: readonly DocDocument[], directory: string): string[] {
	const entries = listDirectory(documents, directory);
	return [
		...entries.directories.map((child) => `${child}/`),
		...entries.documents.map((document) => `${document.path} — ${document.title}`),
	];
}

async function readDocCall(args: Record<string, unknown>): Promise<CallToolResult> {
	const path = typeof args.path === "string" ? args.path.trim() : "";
	const section = sectionArgument(args.section);
	const loaded = await builtinDocuments();
	const explicitDirectory = path === "" || path === "/" || /[\\/]$/.test(path);
	let document: DocDocument | undefined;
	let directory: string | undefined;
	if (explicitDirectory) {
		directory = findDirectory(loaded, path);
		if (directory === undefined) missingDoc(path, loaded);
	} else {
		document = findDocument(loaded, path);
		if (!document) {
			directory = findDirectory(loaded, path);
			if (directory === undefined) missingDoc(path, loaded);
		}
	}
	const offset = integer(args.offset, "offset", 1, 1, Number.MAX_SAFE_INTEGER);
	const limit = integer(args.limit, "limit", DOC_PAGE_LINES, 1, DOC_PAGE_LINES);
	if (directory !== undefined) {
		if (section !== undefined) {
			throw new UserError(
				`${JSON.stringify(path)} is a directory; a directory has no sections, call read_doc without one`,
				"invalid_argument",
			);
		}
		const where = directory === "" ? "/" : `${directory}/`;
		const page = pageLines(directoryListingLines(loaded, directory), where, "directory", offset, limit);
		return textResult(page.output, page.note);
	}
	if (!document) missingDoc(path, loaded);
	if (!document.markdown) {
		if (section !== undefined) {
			throw new UserError(
				`${JSON.stringify(path)} is not a Markdown document; read it whole without a section`,
				"invalid_argument",
			);
		}
		const page = pageDocument(document, undefined, offset, limit);
		return textResult(page.output, page.note);
	}
	if (section !== undefined) {
		const found = findSection(document, section);
		if (!found) {
			const close = closeSectionHeadings(document, section);
			throw new UserError(
				`${document.path} has no section ${JSON.stringify(section)}${
					close.length === 0 ? "" : `; close headings: ${close.join("; ")}`
				}`,
				"not_found",
			);
		}
		const page = pageDocument(document, found, offset, limit);
		return textResult(page.output, page.note);
	}
	if (document.sections.length === 0) {
		// A Markdown file without headings has no outline; the document itself is all there is to read.
		const page = pageDocument(document, undefined, offset, limit);
		return textResult(page.output, page.note);
	}
	const page = pageLines(outlineLines(document), `${document.path} (outline)`, "outline", offset, limit);
	const whole = document.sections.find((candidate) => candidate.level === 1) ?? document.sections[0];
	const hint =
		whole === undefined
			? ""
			: `[read the whole document with read_doc(${JSON.stringify(document.path)}, ${JSON.stringify(whole.anchor)})]`;
	return textResult(page.output, page.note, hint);
}

/** The documentation: `search_docs` and `read_doc`. */
const docs: BuiltinExtensionProvider = {
	name: "crhs-docs",
	description: DOCS_DESCRIPTION,
	tools: () => DOCS_TOOLS,
	async call(tool, args) {
		if (tool === "search_docs") return searchDocsCall(args);
		if (tool === "read_doc") return readDocCall(args);
		throw new ExtensionToolError(`the crhs-docs extension has no tool named ${tool}`);
	},
	operation: (tool) => ({ method: "ext.read", target: `crhs-docs/${tool}` }),
};

/** The crhs API: `api_request`, which states its own `api.read`/`api.write` operation on the route. */
const api: BuiltinExtensionProvider = {
	name: "crhs-api",
	description: API_DESCRIPTION,
	tools: () => API_TOOLS,
	async call(tool, args, context) {
		if (tool !== "api_request") throw new ExtensionToolError(`the crhs-api extension has no tool named ${tool}`);
		if (!state.api) throw new ExtensionUnavailableError("the crhs-api extension is not available in this process");
		const actor = context.builtin?.actor;
		if (!actor) throw new ExtensionUnavailableError("the crhs-api extension needs an agent session");
		return runApiRequest(state.api.request, state.api.reference.routes, args, actor);
	},
	operation(tool, args) {
		if (tool !== "api_request") return { method: "ext.write", target: `crhs-api/${tool}` };
		if (!state.api) throw new UserError("the crhs-api extension is not available in this process", "unavailable");
		return apiRequestOperation(state.api.reference.routes, args);
	},
};

/** The built-in extensions this crhs ships; their names are reserved. */
export const BUILTIN_EXTENSIONS: readonly BuiltinExtensionProvider[] = [docs, api, dsSearch];

/**
 * Every name starting with this is kept for crhs's built-in extensions, present and future, so a new built-in
 * can never collide with an MCP extension an administrator already named that way.
 */
export const RESERVED_EXTENSION_PREFIX = "crhs-";

/** Whether an MCP extension may not take this name: it belongs, or may later belong, to a built-in. */
export function isReservedExtensionName(name: string): boolean {
	return name.startsWith(RESERVED_EXTENSION_PREFIX);
}

export function builtinProvider(name: string): BuiltinExtensionProvider | undefined {
	return BUILTIN_EXTENSIONS.find((entry) => entry.name === name);
}

/** The API routes the running app exposes, for callers that describe them outside a tool call (Auto Review). */
export function apiRoutesForReview(): readonly ApiRoute[] {
	return state.api?.reference.routes ?? [];
}
