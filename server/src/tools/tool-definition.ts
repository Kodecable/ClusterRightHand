import * as z from "zod/v4";
import type { Audit } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import type { Actor, Cluster } from "../cluster/cluster.ts";
import type { TaskGroups } from "../cluster/task-groups.ts";
import type { CallRunner } from "../extensions/call-runner.ts";
import type { SessionExtension } from "../extensions/model.ts";
import type { Jobs } from "../jobs/jobs.ts";
import type { ImageCache } from "../library/image-cache.ts";
import type { RuleRef } from "../policy/store.ts";
import type { Db } from "../storage/db.ts";
import type { RuleApprovalRequest } from "../terminals/approval.ts";
import type { TerminalService } from "../terminals/registry.ts";
import type { Terminal } from "../terminals/types.ts";
import type { TodoLists } from "../todos/todos.ts";
import type { ToolOutput, ToolResult } from "./render.ts";

export interface ToolContext {
	db: Db;
	cluster: Cluster;
	taskGroups: TaskGroups;
	/** The user the caller acts for; node access is theirs. */
	user: SessionUser;
	actor: Actor;
	/** The caller's rule chain, root first. */
	chain: RuleRef[];
	/** Where the user approves a waiting task or task group in the WebUI. */
	approvalUrl: (kind: "task" | "task_group", id: string) => string;
	/** Where the owner sees a waiting task's authorization payload in the WebUI (absolute for MCP). */
	taskUrl?: (id: string) => string;
	/** The task-group page, where a waiting task group is signed (absolute for MCP). */
	taskGroupUrl?: (id: string) => string;
	signal?: AbortSignal;
	/** Stable per tool call: tasks get ids derived from it, so a rerun after a crash reattaches to them. */
	callKey?: string;
	/** The model's call id (the transcript's call id, which providers may reuse); tasks and calls are bound by `callKey`. */
	callId?: string;
	/** Seconds a call waits for its result when the caller gives no `wait` (MCP: 30; agents: 600). */
	defaultWaitS?: number;
	/** Agents keep waiting while a task waits for approval (MCP returns and follows up with job_wait). */
	/** Progress for a UI, e.g. "waiting for approval". */
	onStatus?: (status: Record<string, unknown>) => Promise<void>;
	/** The image cache behind `view_image`; the tool reports that it is not configured without one. */
	imageCache?: ImageCache;
	/** Whether this conversation already had the provider reject a SHA-256 (doc/design/library.md "view_image"). */
	imageRejected?: (sha256: string) => Promise<boolean>;
	/**
	 * The model's image input limits. Absent over MCP, where there is no model: the tool then uses the
	 * defaults (doc/design/library.md "view_image").
	 */
	imageLimits?: ImageLimits;
	/** The audit log, for the library copy `copy_file` records. */
	audit?: Audit;
	/** The extensions this session may use, with its own on/off choice (doc/design/extensions.md). */
	extensions?: SessionExtension[];
	/** The job service behind the job tools and the tools that start jobs (doc/design/jobs.md). */
	jobs?: Jobs;
	/** The change bus behind todo_write (doc/design/todo.md); absent on a surface without a runtime. */
	todos?: TodoLists;
	/** The crhs-owned in-flight extension calls (doc/design/jobs.md "Background extension calls"). */
	callRunner: CallRunner;
	/** The most unsettled jobs this caller may have (`jobs.max_running`); the default without System settings. */
	jobsMaxRunning?: number;
	/** The session tree's root, for grouping external-call approvals. */
	rootSessionId?: string;
	/** The session's organization, for tools that write rules (`subagent`). */
	orgId?: string;
	/** The WebUI page where the owner decides a waiting external call. */
	externalCallUrl?: (id: string) => string;
	/** Auto Review for one waiting external call; settles it before the waiter looks again. */
	reviewExternalCall?: (id: string, signal?: AbortSignal) => Promise<void>;
	/** Whether Auto Review will judge a request on this chain; the call then enters awaiting approval marked reviewing. */
	willReview?: (chain: RuleRef[]) => Promise<boolean>;
	/** The session state may now follow a wait; the runtime refreshes it and the chat notifications. */
	onApprovalChange?: (actorId: string) => void;
	/** Hands a waiting external call to an ancestor's agent; true when one took it. */
	routeExternalCall?: (id: string) => Promise<boolean>;
	/** Whether crhs is shutting down: a running external call then stays `running` for recovery. */
	closing?: () => boolean;
	/** How many files this turn has already offered through `copy_file` (at most 5). */
	deliveryCount?: () => Promise<number>;
	/** The limits of one directory copy (doc/design/library.md "Directory copies"); the defaults without it. */
	directoryCopyLimits?: { files: number; bytes: number };
	/** The terminal subsystem behind the pty tools (doc/design/pty.md); absent when it is off. */
	terminals?: TerminalService;
	/** Auto Review for a terminal wait: the reviewer settles it, or hands it to the user (doc/design/pty.md "Rules"). */
	reviewPty?: (request: RuleApprovalRequest, terminal: Terminal) => Promise<void>;
}

/** How large an image `view_image` accepts. */
export interface ImageLimits {
	/** The model cannot take images at all: the tool refuses and the request hook writes a placeholder. */
	supported: boolean;
	maxWidth: number;
	maxHeight: number;
	/** The largest base64 form the request may carry. */
	maxBase64Bytes: number;
}

/** The limits `view_image` uses when the surface has no model to ask (MCP) or the model declares none. */
export const DEFAULT_IMAGE_LIMITS: ImageLimits = {
	supported: true,
	maxWidth: 2000,
	maxHeight: 2000,
	maxBase64Bytes: 4_500_000,
};

export interface ClusterTool<S extends z.ZodType = z.ZodType> {
	name: string;
	description: string;
	input: S;
	readOnly: boolean;
	/** Text (raw + note blocks) or compact JSON; also picks the expected-error shape. */
	output: ToolOutput;
	/** Only agent sessions: crhs's own MCP endpoint does not forward external tools. */
	agentOnly?: boolean;
	handler: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult>;
}

export const targetsField = z
	.array(z.string())
	.min(1)
	.describe(
		"What to act on: node names or ids, node-group names or ids, or _all (every node you can operate). " +
			"Exactly one entry that names a node runs one task and returns its result; a node-group entry, _all, " +
			"or several entries run a task group and return one result per node",
	);
export const waitField = z
	.number()
	.int()
	.min(0)
	.max(600)
	.optional()
	.describe("Seconds to wait for the result; after that the job keeps running and job_wait follows it up");
export const privilegedField = z
	.boolean()
	.optional()
	.describe(
		"Run with elevated privileges according to the node's privileged mode (forward, native, ignore or " +
			"reject); SSH nodes ignore it and run as the SSH user",
	);
/** The batch parameters; a single task ignores them (doc/design/agent-runtime.md "Tool categories and shared components"). */
export const batchFields = {
	parallel: z.number().int().min(1).max(100).optional().describe("Batch only: nodes run at once (default 10)"),
	fail_fast: z.boolean().optional().describe("Batch only: start no more nodes after one fails"),
};
export function define<S extends z.ZodType>(tool: ClusterTool<S>): ClusterTool<S> {
	return tool;
}

/** The session whose tool call started a job; null for an API token (an MCP client has no session). */
export function jobSessionId(ctx: ToolContext): string | null {
	return ctx.actor.type === "session" || ctx.actor.type === "subagent" ? ctx.actor.id : null;
}
