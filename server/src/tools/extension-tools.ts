import type { Evaluation, Operation } from "@crh/api";
import type { CallToolResult } from "@modelcontextprotocol/client";
import * as z from "zod/v4";
import { isPendingReview, pendingReview } from "../cluster/approval.ts";
import {
	callRunningResult,
	callWaitingResult,
	type RunningCall,
	settledCallResult,
} from "../extensions/call-runner.ts";
import {
	createExternalCall,
	type ExternalCallRow,
	externalCallApproval,
	externalCallId,
	externalCallTaskAction,
	finishExternalCall,
	getExternalCall,
} from "../extensions/external-calls.ts";
import type { ExtensionTool, SessionExtension } from "../extensions/model.ts";
import { buildSearchIndex, searchIndexRecord, searchQueryTerms } from "../extensions/search-index.ts";
import { sameInputSchema } from "../extensions/store.ts";
import { parseCallResult } from "../jobs/call.ts";
import { jobLimitResult, withJobLimit } from "../jobs/limits.ts";
import type { JobRow } from "../jobs/types.ts";
import { getServerLogger } from "../logging/logging.ts";
import { evaluate } from "../policy/rules.ts";
import { loadChain } from "../policy/store.ts";
import { defaultOrgId } from "../storage/org.ts";
import { UserError } from "../util/errors.ts";
import { newId } from "../util/id.ts";
import { convertExternalResult } from "./external-results.ts";
import { errorResult, jsonResult, type ToolResult, textResult } from "./render.ts";

import { define, jobSessionId, type ToolContext, waitField } from "./tool-definition.ts";

const log = getServerLogger("tools");

/** How much of a call's arguments the audit log keeps. */
const AUDIT_ARGUMENTS_MAX = 2000;
const DEFAULT_SEARCH_RESULTS = 8;
const MAX_SEARCH_RESULTS = 25;
const MAX_LISTED_TOOLS = 100;

function auditArguments(args: unknown): string {
	const text = JSON.stringify(args ?? {});
	return text.length > AUDIT_ARGUMENTS_MAX ? `${text.slice(0, AUDIT_ARGUMENTS_MAX)}…` : text;
}

function auditExternal(ctx: ToolContext, action: string, id: string, detail: Record<string, unknown>): void {
	if (!ctx.audit) return;
	void ctx.audit.record({
		actor: { type: ctx.actor.type, id: ctx.actor.id, onBehalfOfUserId: ctx.actor.onBehalfOfUserId },
		action,
		target: { type: "external_call", id },
		detail,
	});
}

/** One indexed tool: the fields MiniSearch ranks, plus the tool the result names. */
interface ToolSearchRecord {
	id: string;
	extension: string;
	name: string;
	title: string;
	description: string;
	tool: ExtensionTool;
}

const TOOL_SEARCH_FIELDS = ["name", "title", "description", "extension"] as const;
const TOOL_SEARCH_BOOST = { name: 3, title: 2, description: 1, extension: 1 } as const;

/** BM25 search over the tools of `entries` (name, title, description and extension name). */
function searchExtensionTools(
	entries: readonly SessionExtension[],
	query: string,
): { extension: string; score: number; tool: ExtensionTool }[] {
	if (searchQueryTerms(query).length === 0) return [];
	const records: ToolSearchRecord[] = [];
	for (const entry of entries) {
		for (const tool of entry.extension.tools()) {
			records.push({
				id: JSON.stringify([entry.extension.name, tool.name]),
				extension: entry.extension.name,
				name: tool.name,
				title: tool.title ?? "",
				description: tool.description ?? "",
				tool,
			});
		}
	}
	const search = buildSearchIndex(records, {
		fields: TOOL_SEARCH_FIELDS,
		storeFields: ["extension", "name"],
		boost: TOOL_SEARCH_BOOST,
	});
	const matches: { extension: string; score: number; tool: ExtensionTool }[] = [];
	for (const result of search.index.search(query)) {
		const record = searchIndexRecord(search, result);
		if (record) matches.push({ extension: record.extension, score: result.score, tool: record.tool });
	}
	matches.sort(
		(a, b) => b.score - a.score || a.extension.localeCompare(b.extension) || a.tool.name.localeCompare(b.tool.name),
	);
	return matches;
}

/** The session's extension list, with the owner's on/off choice. */
function sessionExtensions(ctx: ToolContext): SessionExtension[] {
	return ctx.extensions ?? [];
}

function extensionOf(ctx: ToolContext, name: string): SessionExtension {
	const entry = sessionExtensions(ctx).find((candidate) => candidate.extension.name === name);
	if (!entry) throw new UserError(`no extension named ${name} is available to this session`, "not_found");
	if (!entry.enabled) throw new UserError(`the extension ${name} is turned off for this session`, "unavailable");
	return entry;
}

/** Lists the extensions a search may use that were never listed; a cached list is searched without connecting. */
async function prepareSearchExtensions(entries: readonly SessionExtension[]): Promise<void> {
	const available = entries.filter((entry) => entry.extension.status().state !== "unavailable");
	await Promise.allSettled(available.map((entry) => entry.extension.ensureAvailable()));
}

/** The rule operation of one extension call and its evaluation along the caller's chain. */
async function evaluateExtension(
	ctx: ToolContext,
	entry: SessionExtension,
	tool: string,
	args: Record<string, unknown>,
): Promise<{ operation: Operation; evaluation: Evaluation }> {
	const operation = entry.extension.operation(tool, args);
	let chain: Awaited<ReturnType<typeof loadChain>>;
	try {
		chain = await loadChain(ctx.db, ctx.chain);
	} catch {
		return { operation, evaluation: { result: "deny", levels: [] } };
	}
	const evaluation = evaluate(chain, { ...operation, privileged: false });
	return { operation, evaluation };
}

export const searchTools = define({
	name: "search_tools",
	description:
		"Search the tools of the extensions available to this session by keyword over their names, titles and " +
		"descriptions. Returns the best matches with their full input schema and annotations. Give extension to search " +
		"one extension; with extension and no query it lists that extension's tools by name and summary, paged with " +
		"offset. Call a result with call_tool.",
	input: z.object({
		query: z.string().optional().describe('Keywords, e.g. "create issue" or "query database"'),
		extension: z.string().optional().describe("Restrict the search to one extension"),
		offset: z.number().int().min(0).optional().describe("Listing mode only: skip this many tools (default 0)"),
		limit: z
			.number()
			.int()
			.min(1)
			.max(MAX_LISTED_TOOLS)
			.optional()
			.describe("How many results (default 8, at most 25 for a search)"),
	}),
	readOnly: true,
	agentOnly: true,
	output: "json",
	handler: async (args, ctx) => {
		if (!ctx.extensions) throw new UserError("extensions are not configured", "unavailable");
		const entries = sessionExtensions(ctx);
		const query = args.query?.trim() ?? "";
		if (query === "" && args.extension === undefined) {
			// Nothing to search: show what exists, so the model can pick an extension or write a query.
			return jsonResult({
				extensions: entries.map((entry) => ({
					name: entry.extension.name,
					kind: entry.extension.kind,
					description: entry.extension.description,
					enabled: entry.enabled,
					available: entry.extension.status().state !== "unavailable",
					tool_count: entry.extension.status().toolCount,
				})),
				hint: "Give query, or extension with no query to list that extension's tools.",
			});
		}
		if (args.extension !== undefined) {
			const entry = extensionOf(ctx, args.extension);
			await prepareSearchExtensions([entry]);
			const name = entry.extension.name;
			const state = entry.extension.status();
			if (query === "") {
				const all = entry.extension.tools();
				const offset = Math.min(args.offset ?? 0, all.length);
				const limit = Math.min(args.limit ?? 25, MAX_LISTED_TOOLS);
				const page = all.slice(offset, offset + limit);
				return jsonResult({
					extension: name,
					total: all.length,
					offset,
					next_offset: offset + page.length < all.length ? offset + page.length : null,
					stale: state.state === "unavailable",
					tools: page.map((tool) => ({
						name: tool.name,
						title: tool.title,
						summary: tool.description === null ? null : tool.description.slice(0, 200),
					})),
				});
			}
			const matches = searchExtensionTools([entry], query).slice(
				0,
				Math.min(args.limit ?? DEFAULT_SEARCH_RESULTS, MAX_SEARCH_RESULTS),
			);
			return jsonResult({
				extension: name,
				stale: state.state === "unavailable",
				results: matches.map(({ tool }) => ({
					extension: name,
					tool: tool.name,
					title: tool.title,
					description: tool.description,
					annotations: tool.annotations,
					input_schema: tool.inputSchema,
				})),
			});
		}
		await prepareSearchExtensions(entries.filter((entry) => entry.enabled));
		const matches = searchExtensionTools(
			entries.filter((entry) => entry.enabled),
			query,
		);
		const staleExtensions = entries
			.filter((entry) => entry.extension.status().state === "unavailable")
			.map((entry) => entry.extension.name);
		return jsonResult({
			// The tool list is the last one listed: when an extension is unavailable, its results may be stale.
			...(staleExtensions.length > 0 ? { stale: true, stale_extensions: staleExtensions } : {}),
			results: matches
				.slice(0, Math.min(args.limit ?? DEFAULT_SEARCH_RESULTS, MAX_SEARCH_RESULTS))
				.map(({ extension, tool }) => ({
					extension,
					tool: tool.name,
					title: tool.title,
					description: tool.description,
					annotations: tool.annotations,
					input_schema: tool.inputSchema,
				})),
		});
	},
});

/**
 * The result of a tool call whose row is already terminal: the first attempt ended before this one, and its
 * result was never kept. The call is not made again. An unknown outcome keeps its own wording.
 */
function replayedResult(row: ExternalCallRow, extension: string, tool: string): ToolResult {
	const details = { extension, tool };
	switch (row.state) {
		case "running":
			return errorResult(
				"text",
				"unknown",
				"an earlier attempt of this call is still marked in flight; its outcome is unknown and it was not sent again",
				details,
			);
		case "unknown":
			return errorResult(
				"text",
				"unknown",
				"crhs stopped while the call was in flight; its outcome is unknown and it was not sent again",
				details,
			);
		default:
			return textResult(
				[
					{
						note: `[${extension}/${tool}: the call finished before a restart; its result could not be kept, and the extension was not called again]`,
					},
				],
				{ details },
			);
	}
}

/** Finishes a call and records it; every terminal path goes through here so the audit cannot be forgotten. */
async function finishCall(
	ctx: ToolContext,
	id: string,
	extension: string,
	tool: string,
	state: "succeeded" | "failed" | "rejected" | "cancelled" | "unknown",
): Promise<void> {
	await finishExternalCall(ctx.db, id, { state });
	auditExternal(ctx, "external_call.finished", id, { extension, tool, state });
}

/**
 * Ends the earlier attempt of a replayed call that cannot run now, so its row does not stay on the approvals
 * page without a waiter. The arguments go like any terminal row.
 */
async function finishOrphanedCall(
	ctx: ToolContext,
	existing: ExternalCallRow | undefined,
	extension: string,
	tool: string,
	state: "failed" | "rejected",
): Promise<void> {
	if (!existing) return;
	await finishCall(ctx, existing.id, extension, tool, state);
}

/** Ends an orphaned replay on a failure path; a failed finish is logged instead of hiding the original error. */
async function finishOrphanedCallQuietly(
	ctx: ToolContext,
	existing: ExternalCallRow | undefined,
	extension: string,
	tool: string,
	state: "failed" | "rejected",
): Promise<void> {
	try {
		await finishOrphanedCall(ctx, existing, extension, tool, state);
	} catch (err) {
		log.error("finishing an orphaned extension call failed: {error}", { error: err });
	}
}

/** Ends a waiting replay that cannot run, keeping the text the caller receives in its job (doc/design/jobs.md "Background extension calls"). */
async function finishOrphanedWithResult(
	ctx: ToolContext,
	existing: ExternalCallRow | undefined,
	extension: string,
	tool: string,
	callKey: string,
	state: "failed" | "rejected",
	result: ToolResult,
): Promise<ToolResult> {
	await finishOrphanedCallQuietly(ctx, existing, extension, tool, state);
	await ctx.jobs?.callResult(callKey, result);
	return result;
}

/** Whether a tool changed since the call was judged: its rev moved. A built-in's tools carry no rev. */
function toolChangedSince(row: ExternalCallRow, tool: ExtensionTool): boolean {
	return row.tool_rev !== null && tool.rev !== undefined && tool.rev !== row.tool_rev;
}

/** The answer to a call made against a tool definition that changed: the current schema, to build the call again. */
function toolChangedResult(extension: string, tool: ExtensionTool): ToolResult {
	return errorResult(
		"text",
		"tool_changed",
		`the tool ${extension}/${tool.name} changed since the call was made, so it was not run; check its current input ` +
			`schema and call it again: ${JSON.stringify(tool.inputSchema)}`,
		{ extension, tool: tool.name },
	);
}

/**
 * Creates the `call` job for an external call, idempotently: a replayed tool call finds the same job. The action
 * is the one the call's approval shows.
 */
async function ensureCallJob(ctx: ToolContext, row: ExternalCallRow, callKey: string): Promise<JobRow | undefined> {
	if (!ctx.jobs) return undefined;
	return ctx.jobs.ensure({
		kind: "call",
		callKey,
		...(ctx.orgId === undefined ? {} : { orgId: ctx.orgId }),
		actor: ctx.actor,
		sessionId: jobSessionId(ctx),
		resourceType: "external_call",
		resourceId: row.id,
		action: externalCallTaskAction(row.extension_name, row.tool_name, row.arguments),
	});
}

/** The kept result of a call's job, or today's replay note when none was kept (a replay after a restart). */
async function replayCallResult(
	ctx: ToolContext,
	existing: ExternalCallRow,
	extension: string,
	tool: string,
	callKey: string,
): Promise<ToolResult> {
	const job = await ensureCallJob(ctx, existing, callKey);
	// A replayed invocation reads the settled call's result (or its terminal note): that collects the job's
	// completion notice instead of leaving it for a wake (doc/design/jobs.md "Completion notices").
	if (job) await ctx.jobs?.collect(job.id);
	const stored = parseCallResult(job?.result ?? null);
	if (stored) {
		return {
			content: stored.content,
			isError: stored.isError,
			details: { ...(stored.details ?? {}), external_call_id: existing.id },
		};
	}
	return replayedResult(existing, extension, tool);
}

/** The note of a call that has not settled: its approval link while it waits, else the job id to follow. */
function callNoteResult(row: ExternalCallRow, jobId: string | undefined, ctx: ToolContext): ToolResult {
	if (row.state === "awaiting_approval") {
		return callWaitingResult(row, jobId, ctx.externalCallUrl ?? ((id) => `/approvals/external-calls/${id}`));
	}
	if (row.state === "running") return callRunningResult(row, jobId);
	return settledCallResult(row);
}

/**
 * Starts the call in the crhs-owned runner and waits up to `waitMs` for it (doc/design/jobs.md "Background
 * extension calls"). The invocation's abort signal only ends the wait: the runner holds the request, so a call
 * that outlives the tool call still finishes and keeps its result in the job.
 */
async function startAndWaitCall(
	ctx: ToolContext,
	input: {
		row: ExternalCallRow;
		entry: SessionExtension;
		tool: ExtensionTool;
		arguments: Record<string, unknown>;
		callKey: string;
		waitMs: number;
	},
): Promise<ToolResult> {
	const { row, entry, tool, arguments: callArguments, callKey, waitMs } = input;
	const ensured = await ensureCallJob(ctx, row, callKey);
	const jobs = ctx.jobs;
	// The job may have been created under the limit lock while the call still looked like Auto Review; project
	// it again now that routing decided whether it is a user-facing approval wait.
	const job = ensured && jobs ? ((await jobs.project(ensured)) ?? ensured) : ensured;
	const running = ctx.callRunner.start({
		db: ctx.db,
		callKey,
		row,
		extension: entry.extension,
		tool: tool.name,
		arguments: callArguments,
		userId: ctx.user.userId,
		...(ctx.audit ? { audit: ctx.audit } : {}),
		...(ctx.imageCache ? { imageCache: ctx.imageCache } : {}),
		...(jobs
			? {
					jobs: {
						callResult: (key: string, result: ToolResult) => jobs.callResult(key, result),
						callChanged: (key: string) => jobs.callChanged(key),
					},
				}
			: {}),
		identity: { username: ctx.user.username, sessionId: ctx.actor.id },
		convert: (value, options) => convertExternalResult(value as CallToolResult, options),
	});
	const release = job === undefined ? undefined : jobs?.beginWait(job.id);
	let settled = false;
	try {
		settled = await running.wait(waitMs, ctx.signal);
	} finally {
		release?.();
	}
	if (settled) {
		const outcome = await running.done;
		if (outcome.error !== undefined) throw outcome.error;
		if (outcome.result !== undefined) {
			if (jobs && job) await jobs.collect(job.id);
			return outcome.result;
		}
	}
	const current = (await getExternalCall(ctx.db, row.id)) ?? row;
	if (jobs && job) {
		const projected = await jobs.get(job.id);
		// The call settled at the deadline: return what a settled job returns, not a stale running note.
		if (projected?.state === "settled") {
			await jobs.collect(job.id);
			return jobs.render((await jobs.get(job.id)) ?? projected, ctx);
		}
	}
	if (settled && jobs && job) await jobs.collect(job.id);
	return callNoteResult(current, job?.id, ctx);
}

/**
 * Runs one extension call under the rules and approvals (doc/design/extensions.md "Rules and approvals" and
 * "External calls"): a denied call never starts, an approval waits in the WebUI (or Auto Review settles it), and
 * the call itself is never repeated after a connection loss or a restart. The extension supplies its own rule
 * operation, so an MCP tool and a built-in API request are judged the same way.
 */
export async function runExtensionTool(
	ctx: ToolContext,
	extensionName: string,
	toolName: string,
	arguments_: Record<string, unknown>,
	waitSeconds?: number,
): Promise<ToolResult> {
	if (!ctx.extensions) throw new UserError("extensions are not configured", "unavailable");
	// An MCP request has no durable call, so it gets a fresh key and a retried request is a new call and job
	// (doc/design/jobs.md "Job model").
	const callKey = ctx.callKey ?? newId();
	const limited = await jobLimitResult(ctx, "call", callKey);
	if (limited) return limited;
	const waitMs = Math.min(Math.max(0, waitSeconds ?? ctx.defaultWaitS ?? 30), 600) * 1000;
	// The row id derives from durable's tool call key, which is unique; the same key is recorded
	// (source_tool_task) for Auto Review to find exactly this call in the transcript.
	const id = externalCallId(callKey);
	// A replayed tool call finds its row and returns what the first attempt produced, without connecting again.
	const existing = await getExternalCall(ctx.db, id);
	// A replayed tool call finds its row: a running one is followed when this process holds it, a terminal one
	// already ran and is never sent again.
	if (existing && existing.state !== "awaiting_approval") {
		const running = ctx.callRunner.get(id);
		if (running && existing.state === "running") {
			const job = await ensureCallJob(ctx, existing, callKey);
			const result = await startAndWaitOnCall(ctx, running, job, waitMs);
			return { ...result, details: { ...(result.details ?? {}), external_call_id: id } };
		}
		return replayCallResult(ctx, existing, extensionName, toolName, callKey);
	}
	let entry: SessionExtension;
	try {
		entry = extensionOf(ctx, extensionName);
	} catch (err) {
		// The extension was disabled, deleted or ungranted since the first attempt, so its waiting row has
		// nobody left to run it.
		await finishOrphanedCallQuietly(ctx, existing, extensionName, toolName, "failed");
		await ctx.jobs?.callChanged(callKey);
		throw err;
	}
	const extension = entry.extension;
	// The definition the model most likely built its arguments from: the one it could have found before this call.
	const seen = extension.tools().find((candidate) => candidate.name === toolName);
	try {
		// Connects now and brings the tool list up to date, so the call is judged on the server's current
		// definitions (doc/design/extensions.md "MCP connections").
		await extension.prepareCall();
	} catch (err) {
		return finishOrphanedWithResult(
			ctx,
			existing,
			extensionName,
			toolName,
			callKey,
			"failed",
			errorResult("text", "unavailable", `the extension ${extensionName} is unavailable: ${(err as Error).message}`, {
				extension: extensionName,
			}),
		);
	}
	let tool = extension.tools().find((candidate) => candidate.name === toolName);
	if (!tool) {
		// A tool can be new since the last listing; one refresh makes a just-added tool callable.
		try {
			await extension.refreshTools();
			tool = extension.tools().find((candidate) => candidate.name === toolName);
		} catch {
			// The listing failed; the original "no such tool" is the useful answer.
		}
	}
	if (!tool) {
		return finishOrphanedWithResult(
			ctx,
			existing,
			extensionName,
			toolName,
			callKey,
			"failed",
			errorResult("text", "unknown_tool", `the extension ${extensionName} has no tool named ${toolName}`, {
				extension: extensionName,
				tool: toolName,
			}),
		);
	}
	// A waiting call from an earlier attempt was judged on the tool as it was then; a changed tool ends it.
	if (existing && toolChangedSince(existing, tool)) {
		return finishOrphanedWithResult(
			ctx,
			existing,
			extensionName,
			toolName,
			callKey,
			"failed",
			toolChangedResult(extensionName, tool),
		);
	}
	// Arguments built for an input schema the server no longer has would be read differently: ask again.
	if (!existing && seen !== undefined && !sameInputSchema(seen, tool)) return toolChangedResult(extensionName, tool);
	let operation: Operation;
	let evaluation: Evaluation;
	try {
		({ operation, evaluation } = await evaluateExtension(ctx, entry, toolName, arguments_));
	} catch (err) {
		// A built-in extension refuses a call in its operation before any rule or external call exists, e.g. an
		// API route its document marks deny (doc/design/extensions.md "API requests").
		if (!(err instanceof UserError)) throw err;
		return finishOrphanedWithResult(
			ctx,
			existing,
			extensionName,
			toolName,
			callKey,
			"failed",
			errorResult("text", err.code ?? "invalid_argument", err.message, {
				extension: extensionName,
				tool: toolName,
			}),
		);
	}
	if (evaluation.result === "deny") {
		return finishOrphanedWithResult(
			ctx,
			existing,
			extensionName,
			toolName,
			callKey,
			"rejected",
			errorResult("text", "policy_denied", "denied by the authorization rules", {
				extension: extensionName,
				tool: toolName,
			}),
		);
	}
	let row: ExternalCallRow;
	if (existing) {
		row = existing;
	} else {
		// Auto Review judging this call must not look like a user-facing approval: the pending marker is
		// written with the row, and only a routing to an agent or the final verdict replaces it.
		// Auto Review judges tool calls, so a call without a durable tool task is the user's from the start.
		const reviewPlanned =
			evaluation.result === "require-approval" &&
			ctx.callKey !== undefined &&
			(await ctx.willReview?.(ctx.chain)) === true;
		// The count and the creation of the row and its job are one step under the session's job lock, so two
		// parallel calls cannot both start when only one slot is left (doc/design/jobs.md "Lifecycle and retention").
		const started = await withJobLimit(ctx, "call", callKey, async () => {
			const created = await createExternalCall(ctx.db, {
				callKey,
				sourceToolTask: ctx.callKey ?? null,
				orgId: await defaultOrgId(ctx.db),
				actorType: ctx.actor.type,
				actorId: ctx.actor.id,
				onBehalfOfUserId: ctx.actor.onBehalfOfUserId,
				extension: extensionName,
				tool: toolName,
				arguments: arguments_,
				operation,
				annotations: tool.annotations,
				toolRev: tool.rev ?? null,
				ruleChain: ctx.chain,
				rootSessionId: ctx.rootSessionId ?? null,
				approval: { evaluation, ...(reviewPlanned ? { review: pendingReview(new Date().toISOString()) } : {}) },
				state: evaluation.result === "allow" ? "running" : "awaiting_approval",
			});
			if (created.created) {
				auditExternal(ctx, "external_call.started", id, {
					extension: extensionName,
					tool: toolName,
					arguments: auditArguments(arguments_),
					state: created.row.state,
				});
			}
			// The job exists before the lock is released, so the slot is counted for the next start.
			await ensureCallJob(ctx, created.row, callKey);
			return created;
		});
		if ("refused" in started) return started.refused;
		row = started.value.row;
	}
	if (row.state === "awaiting_approval") {
		// Up the chain first, like a task: an ancestor's agent decides; only when none takes it does Auto
		// Review judge it (once), then the owner in the WebUI (doc/design/access-control.md "Approvals").
		// A call that is not being reviewed is a user-facing wait, so the session may now follow it.
		const reviewPending = isPendingReview(externalCallApproval(row)?.review);
		const routed = row.handler_type === "agent" || (await ctx.routeExternalCall?.(id)) === true;
		const existingReview = externalCallApproval(row)?.review;
		// While Auto Review judges the call the transcript keeps its in-progress look: the phase says so, and
		// there is no approval link yet. The status that follows the verdict replaces these details.
		if (!routed && reviewPending) {
			await ctx.onStatus?.({ external_call_id: id, state: "awaiting_approval", phase: "reviewing" });
		}
		// A pending marker is a review the last process did not finish: run it again (the reviewer is single-flight).
		if (!routed && (existingReview === undefined || isPendingReview(existingReview))) {
			await ctx.reviewExternalCall?.(id, ctx.signal);
		}
		if (!routed && !reviewPending) ctx.onApprovalChange?.(ctx.actor.id);
		row = (await getExternalCall(ctx.db, id)) ?? row;
		// The invocation no longer waits for the decision here: the runner waits in the background and starts
		// the request when it is approved. The approval link is announced while the call still waits.
		if (row.state === "awaiting_approval") {
			await ctx.onStatus?.({
				external_call_id: id,
				state: "awaiting_approval",
				approval_url: ctx.externalCallUrl?.(id) ?? `/approvals/external-calls/${id}`,
			});
		} else {
			// The review settled it: the live details no longer carry the approval link.
			await ctx.onStatus?.({ external_call_id: id, state: row.state });
			ctx.onApprovalChange?.(ctx.actor.id);
		}
	}
	if (row.state !== "running" && row.state !== "awaiting_approval") {
		await ensureCallJob(ctx, row, callKey);
		return settledCallResult(row);
	}
	const result = await startAndWaitCall(ctx, { row, entry, tool, arguments: arguments_, callKey, waitMs });
	const finalRow = (await getExternalCall(ctx.db, id)) ?? row;
	if (finalRow.state !== "awaiting_approval" && finalRow.state !== "running") {
		// The call ended while this invocation waited: drop the approval link from the live details and let the
		// session state follow the now settled call.
		await ctx.onStatus?.({ external_call_id: id, state: finalRow.state });
		ctx.onApprovalChange?.(ctx.actor.id);
	}
	return result;
}

/** Waits on an in-flight call a replay found; the result is the same text the starting invocation would get. */
async function startAndWaitOnCall(
	ctx: ToolContext,
	running: RunningCall,
	job: JobRow | undefined,
	waitMs: number,
): Promise<ToolResult> {
	const release = job === undefined ? undefined : ctx.jobs?.beginWait(job.id);
	let settled = false;
	try {
		if (await running.wait(waitMs, ctx.signal)) {
			const outcome = await running.done;
			if (outcome.error !== undefined) throw outcome.error;
			settled = true;
			if (outcome.result !== undefined) return outcome.result;
		}
	} finally {
		release?.();
	}
	const current = (await getExternalCall(ctx.db, running.callId)) ?? undefined;
	if (ctx.jobs && job) {
		const projected = await ctx.jobs.get(job.id);
		if (projected?.state === "settled") {
			await ctx.jobs.collect(job.id);
			return ctx.jobs.render((await ctx.jobs.get(job.id)) ?? projected, ctx);
		}
	}
	if (settled && job) await ctx.jobs?.collect(job.id);
	return current === undefined
		? textResult([{ note: "[the record behind this job is no longer kept]" }])
		: callNoteResult(current, job?.id, ctx);
}
export const callTool = define({
	name: "call_tool",
	description:
		"Call a tool of an extension with arguments (a JSON object matching the tool's input schema, as search_tools " +
		"returns it). The call runs in the background after `wait`: a call that settles in time returns its result, " +
		"otherwise the waiting or still-running note with its job id. The call may wait for the user's approval. A " +
		"call that ends unknown may have run on the extension; it is not retried.",
	input: z.object({
		extension: z.string().describe("The extension's name, as search_tools lists it"),
		tool: z.string().describe("The tool's name on that extension"),
		arguments: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments; omit for no arguments"),
		wait: waitField,
	}),
	readOnly: false,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => runExtensionTool(ctx, args.extension, args.tool, args.arguments ?? {}, args.wait),
});
