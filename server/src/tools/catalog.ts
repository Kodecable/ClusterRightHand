import * as z from "zod/v4";
import { listNodesForUser, type PublicNode } from "../cluster/nodes.ts";
import { resolveTargets } from "../cluster/task-groups.ts";
import { JOB_TOOLS } from "../jobs/tools.ts";
import {
	ptyClose,
	ptyList,
	ptyOpen,
	ptyRead,
	ptyResize,
	ptyScanStyle,
	ptyWatch,
	ptyWrite,
} from "../terminals/tools.ts";
import { TODO_TOOLS } from "../todos/tools.ts";
import { UserError } from "../util/errors.ts";
import { newId } from "../util/id.ts";
import { callTool, searchTools } from "./extension-tools.ts";
import { copyFile, editFile, listDir, readFile, stat, viewImage, writeFile } from "./file-tools.ts";
import { nodeInfoFields, readNotes, readNotesBatch } from "./node-info.ts";
import { jsonResult } from "./render.ts";
import { execResult } from "./task-render.ts";
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, runTaskTool } from "./task-tool.ts";
import {
	batchFields,
	type ClusterTool,
	define,
	jobSessionId,
	privilegedField,
	targetsField,
	waitField,
} from "./tool-definition.ts";

export { runExtensionTool } from "./extension-tools.ts";
export {
	type ClusterTool,
	DEFAULT_IMAGE_LIMITS,
	type ImageLimits,
	jobSessionId,
	type ToolContext,
} from "./tool-definition.ts";

/**
 * The cluster tools, defined once and adapted to MCP and to agent sessions; see
 * doc/design/agent-runtime.md "Cluster tools". Handlers return a ToolResult (text or compact JSON plus UI details);
 * the task tools share the component in task-tool.ts and its renderers in task-render.ts.
 */

/** The line that tells any surface whose library is whose (doc/design/library.md "Agent tools"). */
export function actingUserNote(username: string): string {
	return (
		`You act for ${username}. user:${username} is that user's personal library; user_group:<name> is a library of ` +
		"a user group the user belongs to."
	);
}

const withOutputField = z
	.boolean()
	.optional()
	.describe(
		"Return the command's output (default true): the task's tail as text, and for a batch each node's tail under " +
			"one shared budget. false returns one compact JSON status per task or node (exit status, state and the " +
			"path of the full output file on the node) without any output; max_lines/max_bytes are not allowed then",
	);
const maxLinesField = z
	.number()
	.int()
	.min(1)
	.max(MAX_OUTPUT_LINES)
	.optional()
	.describe(
		"Per node, at most 2000: exec keeps the last lines (the tail) of each node's output, for a single task " +
			"and for each node of a batch alike. Not allowed with with_output: false",
	);
const maxBytesField = z
	.number()
	.int()
	.min(1)
	.max(MAX_OUTPUT_BYTES)
	.optional()
	.describe(
		"Per node, at most 51200: exec keeps the last bytes (the tail) of each node's output, for a single task " +
			"and for each node of a batch alike. Not allowed with with_output: false",
	);

// ---- non-task tools ----

const listNodes = define({
	name: "list_nodes",
	description:
		"List the nodes you have been granted access to, with their node groups, status, whether they are online " +
		"and whether you may run tasks on them.",
	input: z.object({}),
	readOnly: true,
	output: "json",
	handler: async (_args, ctx) => {
		const nodes = await listNodesForUser(ctx.db, ctx.user);
		return jsonResult({
			nodes: nodes.map((n) => {
				const connected = n.transport === "ssh" ? null : ctx.cluster.isConnected(n.id);
				return {
					name: n.name,
					id: n.id,
					status: n.status,
					transport: n.transport,
					connected,
					node_groups: n.nodeGroups.map((group) => group.name),
					hostname: n.hostname,
					platform: n.facts?.platform,
					client_version: n.clientVersion,
					last_seen_at: n.lastSeenAt,
					privileged_mode: n.privilegedMode,
					can_run_tasks: n.status === "active" && (n.transport === "ssh" || connected === true),
				};
			}),
		});
	},
});

const nodeInfo = define({
	name: "node_info",
	description:
		"Facts about one or more nodes (targets): status, node groups, the platform (OS and architecture), the shells, " +
		"short hints the node reports for people and agents, and each node's notes, a Markdown file on the node that " +
		"people and agents keep up to date. Exactly " +
		"one node returns one object; a node group, _all or several entries return one entry per node. Edit the " +
		"notes with edit_file/write_file.",
	input: z.object({ targets: targetsField }),
	readOnly: true,
	output: "json",
	handler: async (args, ctx) => {
		const resolved = await resolveTargets(ctx.db, ctx.user, args.targets);
		const byId = new Map((await listNodesForUser(ctx.db, ctx.user)).map((node) => [node.id, node] as const));
		if (resolved.singleNode) {
			const node = byId.get(resolved.nodeIds[0] as string);
			if (!node) throw new UserError("no such node", "no_such_node");
			const path = node.facts?.notesPath;
			const notes = path === undefined || path === "" ? null : await readNotes(ctx, node.id, path);
			return jsonResult(await nodeInfoFields(ctx, node, notes));
		}
		const nodes = resolved.nodeIds.map((id) => byId.get(id)).filter((node): node is PublicNode => node !== undefined);
		const notes = await readNotesBatch(ctx, nodes);
		const entries = await Promise.all(nodes.map((node) => nodeInfoFields(ctx, node, notes.get(node.id) ?? null)));
		return jsonResult({ nodes: entries });
	},
});

// ---- crh task tools ----

const exec = define({
	name: "exec",
	description:
		"Run a command on one node, or on several with targets. Give cmd (run with the node's POSIX sh) or argv. " +
		"Returns the command's output and exit status as text; long-running tasks return a job id to follow with " +
		"job_wait. A batch runs one task per node and returns each node's output tail as text, within one budget " +
		"shared by the batch. When the output is truncated, the note gives its line range and the path of the full " +
		"output on the node; read that path with read_file. with_output: false returns JSON with the status and that " +
		"path instead, for a single task too; max_lines/max_bytes cap each node's output and need with_output: true. " +
		"The task may first need the user's approval.",
	input: z.object({
		targets: targetsField,
		cmd: z
			.string()
			.optional()
			.describe(
				'Shell command, run with sh -c; for bash syntax use argv ["bash", "-c", …] after checking ' +
					"node_info facts.shells.bash",
			),
		argv: z.array(z.string()).min(1).optional().describe("Program and arguments, run without a shell"),
		cwd: z.string().optional().describe("Absolute working directory (default /)"),
		env: z.record(z.string(), z.string()).optional(),
		stdin: z.string().optional(),
		timeout: z.number().int().min(1).optional().describe("Seconds before the command is killed"),
		privileged: privilegedField,
		wait: waitField,
		...batchFields,
		with_output: withOutputField,
		max_lines: maxLinesField,
		max_bytes: maxBytesField,
	}),
	readOnly: false,
	output: "text",
	handler: async (args, ctx) => {
		if ((args.cmd === undefined) === (args.argv === undefined))
			throw new UserError("give either cmd or argv", "invalid_argument");
		const withOutput = args.with_output !== false;
		if (!withOutput && (args.max_lines !== undefined || args.max_bytes !== undefined)) {
			throw new UserError(
				"max_lines and max_bytes need with_output: true (the default); with_output: false returns no output",
				"invalid_argument",
			);
		}
		const callKey = ctx.callKey ?? newId();
		return runTaskTool(
			ctx,
			args,
			{
				spec: {
					kind: "exec",
					command: args.argv !== undefined ? { argv: args.argv } : { shell: args.cmd ?? "" },
					env: args.env ?? {},
					cwd: args.cwd ?? "",
					stdin: null,
				},
				input: args.stdin === undefined ? undefined : Buffer.from(args.stdin),
				wait: args.wait,
				timeoutMs: args.timeout === undefined ? undefined : args.timeout * 1000,
				maxLines: args.max_lines,
				maxBytes: args.max_bytes,
				outputMode: withOutput ? "text" : "status",
			},
			"background",
			(started) => execResult(ctx, started),
			async (started) => {
				if (!ctx.jobs) return undefined;
				const job = await ctx.jobs.ensure({
					kind: "exec",
					callKey,
					...(ctx.orgId === undefined ? {} : { orgId: ctx.orgId }),
					actor: ctx.actor,
					sessionId: jobSessionId(ctx),
					resourceType: started.kind === "task" ? "task" : "task_group",
					resourceId: started.kind === "task" ? started.task.id : started.taskGroup.id,
					action: started.kind === "task" ? started.task.action : started.taskGroup.action,
				});
				return job.id;
			},
			{ ctx, kind: "exec", callKey },
		);
	},
});

const ptySizeField = z
	.object({ rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) })
	.describe("The initial rows and columns (default 24x80)");

const ptyOpenTool = define({
	name: "pty_open",
	description:
		"Open an interactive terminal on a node (specify `node`), or create a temporary guest terminal invite " +
		"(specify `guest: true`, mutually exclusive with `node`) for the user to join locally via `crhu pty <url>`. " +
		"`idle_timeout` (seconds) is required: for a node terminal it starts when open, and for a guest terminal it " +
		"starts counting when `crhu` joins. A guest terminal cannot take `argv` or `privileged: true`. Use a terminal " +
		"only for work that needs a shell kept open; one-off commands are exec.",
	input: z.object({
		node: z.string().optional().describe("A node name or id you have access to (mutually exclusive with guest)"),
		guest: z.boolean().optional().describe("Create a guest terminal invite for local crhu attachment"),
		argv: z
			.array(z.string())
			.max(64)
			.optional()
			.describe("The command to run (node terminals only); omitted starts the identity's login shell"),
		privileged: z
			.boolean()
			.optional()
			.describe("Open it in the node's privileged mode (node terminals only), after its authorization"),
		size: ptySizeField.optional(),
		idle_timeout: z
			.number()
			.int()
			.min(1)
			.describe(
				"Seconds of idleness before the terminal closes (for guest terminals, starts when crhu joins); required",
			),
	}),
	readOnly: false,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => ptyOpen(ctx, args),
});

const ptyListTool = define({
	name: "pty_list",
	description: "List the terminals this session created or is associated with, with their state, size and viewers.",
	input: z.object({}),
	readOnly: true,
	agentOnly: true,
	output: "json",
	handler: async (_args, ctx) => ptyList(ctx),
});

const ptyReadTool = define({
	name: "pty_read",
	description:
		"Read a terminal without blocking: the newest output written since this session's last read, as the " +
		"terminal rendered it (progress bars and other redraws already applied; a line still on screen at the last " +
		"read comes back if it changed since), then the current screen with the cursor position. A reading keeps " +
		"the newest 40 KiB and drops the oldest; while a full-screen program holds the alternate screen there is " +
		"no output to read, so the screen is the whole answer.",
	input: z.object({
		id: z.string().describe("The terminal id pty_open returned"),
	}),
	readOnly: true,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => ptyRead(ctx, args),
});

const ptyScanStyleTool = define({
	name: "pty_scan_style",
	description:
		"Inspect terminal colors and text styles along 1 to 4 visible screen rows (left-to-right) or columns " +
		"(top-to-bottom), returning contiguous style spans with 1-based positions. Inverse is resolved into " +
		"foreground/background; standard 16 colors use names and 256/RGB colors use #rrggbb. Blank cells clear " +
		"foreground and text styles except underline and strikethrough, while preserving background.",
	input: z.object({
		id: z.string().describe("The terminal id pty_open returned"),
		lines: z
			.array(
				z.union([
					z.object({ row: z.number().int().min(1).describe("1-based screen row to scan left-to-right") }),
					z.object({ col: z.number().int().min(1).describe("1-based screen column to scan top-to-bottom") }),
				]),
			)
			.min(1)
			.max(4)
			.describe("1 to 4 rows or columns to scan; each item specifies either row or col"),
	}),
	readOnly: true,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => ptyScanStyle(ctx, args),
});

const ptyWatchTool = define({
	name: "pty_watch",
	description:
		"Block until a terminal's output matches a keyword (plain text as the terminal rendered it, redraws " +
		"applied, so text a program overwrites at once may never match; while a " +
		"full-screen program or a multiplexer such as tmux holds the alternate screen, the keyword is matched " +
		"against the current screen and returns at once when the screen already shows it), rings its " +
		"bell (when bell is true), the timeout passes, the process exits, the terminal closes or the session " +
		"stops. Matching covers the output written since the last watch, including the part a read would drop. " +
		"Returns the reason, the matched keyword, the newest output and the screen, like pty_read.",
	input: z.object({
		id: z.string().describe("The terminal id pty_open returned"),
		timeout: z.number().int().min(1).describe("Seconds to wait at most"),
		keywords: z.array(z.string()).optional().describe("Plain-text keywords to wait for"),
		bell: z.boolean().optional().describe("Also end on a BEL the terminal parser sees on its own"),
	}),
	readOnly: true,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => ptyWatch(ctx, args),
});

const ptyWriteTool = define({
	name: "pty_write",
	description:
		"Write to a terminal: text, named keys (`Enter`, `Tab`, `Escape`, `Up`, `Down`, `Ctrl-C`, …) or both. " +
		"The session's rules judge it under pty.io; an approval may wait for the user.",
	input: z.object({
		id: z.string().describe("The terminal id pty_open returned"),
		text: z.string().optional(),
		keys: z.array(z.string()).optional().describe("Named keys such as Enter, Tab, Escape, Up, Ctrl-C"),
	}),
	readOnly: false,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => ptyWrite(ctx, args),
});

const ptyResizeTool = define({
	name: "pty_resize",
	description: "Resize a terminal explicitly. Attaching a browser never resizes it.",
	input: z.object({
		id: z.string().describe("The terminal id pty_open returned"),
		rows: z.number().int().min(1).max(1000),
		cols: z.number().int().min(1).max(1000),
	}),
	readOnly: false,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => ptyResize(ctx, args),
});

const ptyCloseTool = define({
	name: "pty_close",
	description: "Close a terminal this session created. The process group gets a hangup, then is killed.",
	input: z.object({ id: z.string().describe("The terminal id pty_open returned") }),
	readOnly: false,
	agentOnly: true,
	output: "text",
	handler: async (args, ctx) => ptyClose(ctx, args),
});

/** The pty tools' names, so a surface can leave them out while the subsystem is off. */
export const PTY_TOOL_NAMES: ReadonlySet<string> = new Set([
	"pty_open",
	"pty_list",
	"pty_read",
	"pty_scan_style",
	"pty_watch",
	"pty_write",
	"pty_resize",
	"pty_close",
]);

export const TOOLS: readonly ClusterTool[] = [
	listNodes,
	nodeInfo,
	exec,
	readFile,
	writeFile,
	editFile,
	listDir,
	stat,
	copyFile,
	viewImage,
	searchTools,
	callTool,
	...JOB_TOOLS,
	...TODO_TOOLS,
	ptyOpenTool,
	ptyListTool,
	ptyReadTool,
	ptyScanStyleTool,
	ptyWatchTool,
	ptyWriteTool,
	ptyResizeTool,
	ptyCloseTool,
] as unknown as ClusterTool[];
