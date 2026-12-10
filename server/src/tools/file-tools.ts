import { createHash } from "node:crypto";
import type { TaskSpec } from "@crh/protocol";
import * as z from "zod/v4";
import { EMPTY_INPUT_REF } from "../cluster/cluster.ts";
import { resolveTargets } from "../cluster/task-groups.ts";
import { copyLibraryFile } from "../library/files.ts";
import { REJECTED_IMAGE_TEXT } from "../library/image-cache.ts";
import { readImageHeader } from "../library/image-header.ts";
import { findUserLibrary, libraryRef } from "../library/library.ts";
import { validateLibraryPath, validateLibraryPrefix } from "../library/paths.ts";
import { openTransferLocation, type TransferLocationJson } from "../library/transfer-location.ts";
import { getServerLogger } from "../logging/logging.ts";
import { UserError } from "../util/errors.ts";
import { derivedId } from "../util/id.ts";
import { copyDirectory } from "./directory-copy.ts";
import { listToolLibrary, statToolLibrary, toolLibrary } from "./library-access.ts";
import { readLibraryFile } from "./library-read.ts";
import { errorResult, jsonResult, type ToolResult, textResult } from "./render.ts";
import { fileJsonGroupResult, fileJsonResult, readGroupResult, readTaskResult, taskError } from "./task-render.ts";
import {
	GROUP_READ_LINES,
	MAX_OUTPUT_BYTES,
	READ_PAGE_LINES,
	runTaskTool,
	waitBlockingGroup,
	waitBlockingTask,
} from "./task-tool.ts";

import {
	batchFields,
	DEFAULT_IMAGE_LIMITS,
	define,
	privilegedField,
	type ToolContext,
	targetsField,
} from "./tool-definition.ts";

const log = getServerLogger("tools");

/** The optional `targets` of a tool that also takes `library`: omit it when the library is used. */
const libraryTargetsField = targetsField
	.optional()
	.describe(`${targetsField.description}. Omit it when library is given.`);
/** The batch parameters of the file tools; they never take a `wait`. */
const fileBatchFields = { ...batchFields };

export const readFile = define({
	name: "read_file",
	description:
		"Read a file on a node, or the same file on several nodes with targets, or a library file with `library` " +
		"instead of targets. Lines are 1-based: read " +
		`${READ_PAGE_LINES} lines from \`offset\` (default 1), whole lines only, at most 50 KB per call. The page is ` +
		"returned exactly as it is in the file; its bracketed note gives the line range, and only a page that reached " +
		"the end of the file reports the total. Use offset to continue. In a batch, limit (default 128) is each node's " +
		"line budget and max_bytes its byte budget; each node keeps its own page and offset. The call blocks until " +
		"the task ends, approval included, and returns no task id.",
	input: z.object({
		targets: libraryTargetsField,
		library: z
			.string()
			.optional()
			.describe("A library to read from instead of nodes: user:<username> or user_group:<user group name>"),
		path: z
			.string()
			.describe("A node's absolute path, or a library path relative to the library root (a leading / is optional)"),
		offset: z.number().int().min(1).optional().describe("Line to start at (1-based; default 1)"),
		limit: z
			.number()
			.int()
			.min(1)
			.max(READ_PAGE_LINES)
			.optional()
			.describe(`Lines to read (default ${READ_PAGE_LINES}; a page also stops at 50 KB)`),
		max_bytes: z
			.number()
			.int()
			.min(1)
			.max(MAX_OUTPUT_BYTES)
			.optional()
			.describe("Per-node byte budget for the page, at most 51200"),
		privileged: privilegedField,
		...fileBatchFields,
	}),
	readOnly: true,
	output: "text",
	handler: async (args, ctx) => {
		const startLine = args.offset ?? 1;
		if (args.library !== undefined) {
			if (args.targets !== undefined) throw new UserError("give targets or library, not both", "invalid_argument");
			return readLibraryFile(ctx, {
				library: args.library,
				path: args.path,
				startLine,
				lineCount: args.limit ?? READ_PAGE_LINES,
				...(args.max_bytes === undefined ? {} : { maxBytes: args.max_bytes }),
			});
		}
		if (args.targets === undefined) throw new UserError("give targets or library", "invalid_argument");
		const spec: TaskSpec = { kind: "file.read", path: args.path, startLine, lineCount: args.limit ?? READ_PAGE_LINES };
		return runTaskTool(
			ctx,
			args,
			{
				spec,
				// In a group `limit` is also the per-node line budget; without it the batch default applies.
				maxLines: args.limit ?? GROUP_READ_LINES,
				maxBytes: args.max_bytes,
			},
			"blocking",
			(started) =>
				started.kind === "task"
					? readTaskResult(ctx, started.task, started.nodeName, args.path, startLine, args.max_bytes, started.privilege)
					: readGroupResult(
							ctx,
							started.taskGroup,
							started.names,
							args.path,
							startLine,
							args.max_bytes,
							started.privileges,
						),
		);
	},
});

/** `mode` is an octal permission string such as "0644"; a leading 0 is optional. */
const MODE_PATTERN = /^0?[0-7]{3,4}$/;

/** The permission bits of a write_file mode; invalid_argument when it is not an octal string. */
function modeBits(mode: unknown): number {
	if (mode === undefined) return 0;
	if (typeof mode !== "string" || !MODE_PATTERN.test(mode)) {
		throw new UserError(
			`mode must be an octal permission string such as "0644" (three or four octal digits, leading 0 optional)`,
			"invalid_argument",
		);
	}
	const bits = Number.parseInt(mode, 8);
	// Setuid, setgid and sticky are not permission bits a file task may set; an exec chmod under a
	// spec authorization is the only way (doc/design/execution.md "File tasks").
	if (bits > 0o777) {
		throw new UserError("mode must be at most 0777", "invalid_argument");
	}
	return bits;
}

export const writeFile = define({
	name: "write_file",
	description:
		"Create a file on one node, or the same file on several with targets. Fails if the file exists unless " +
		'overwrite is true. mode is an octal string such as "0644"; create_parent_dirs creates missing parent ' +
		"directories first (like mkdir -p). To change part of a file, use edit_file. The call blocks until the task " +
		"ends, approval included, and returns no task id.",
	input: z.object({
		targets: targetsField,
		path: z.string().describe("Absolute path"),
		content: z.string(),
		overwrite: z.boolean().optional(),
		mode: z
			.string()
			.optional()
			.describe('Permission bits for a new file as an octal string, e.g. "0644" (a leading 0 is optional)'),
		create_parent_dirs: z
			.boolean()
			.optional()
			.describe("Create missing parent directories first, like mkdir -p (default false)"),
		privileged: privilegedField,
		...fileBatchFields,
	}),
	readOnly: false,
	output: "json",
	handler: async (args, ctx) => {
		const mode = modeBits(args.mode);
		return runTaskTool(
			ctx,
			args,
			{
				spec: {
					kind: "file.write",
					path: args.path,
					content: EMPTY_INPUT_REF,
					overwrite: args.overwrite === true,
					mode,
					owner: "",
					group: "",
					createParentDirs: args.create_parent_dirs === true,
				},
				input: Buffer.from(args.content),
			},
			"blocking",
			(started) =>
				started.kind === "task"
					? fileJsonResult(ctx, started.task, started.nodeName)
					: fileJsonGroupResult(ctx, started.taskGroup, started.names),
		);
	},
});

export const editFile = define({
	name: "edit_file",
	description:
		"Edit a file on one node, or the same file on several with targets, by replacing text. Each old_text must " +
		"occur exactly once in each node's file; on one node all edits apply together or not at all. A node where an " +
		"old_text is missing or not unique fails on its own; the other nodes still complete. The call blocks until " +
		"the task ends, approval included, and returns no task id.",
	input: z.object({
		targets: targetsField,
		path: z.string().describe("Absolute path"),
		edits: z
			.array(z.object({ old_text: z.string().min(1), new_text: z.string() }))
			.min(1)
			.describe("Replacements, applied together or not at all on each node; old_text must be unique in the file"),
		privileged: privilegedField,
		...fileBatchFields,
	}),
	readOnly: false,
	output: "json",
	handler: async (args, ctx) =>
		runTaskTool(
			ctx,
			args,
			{
				spec: {
					kind: "file.edit",
					path: args.path,
					edits: args.edits.map((edit) => ({ oldText: edit.old_text, newText: edit.new_text })),
				},
			},
			"blocking",
			(started) =>
				started.kind === "task"
					? fileJsonResult(ctx, started.task, started.nodeName)
					: fileJsonGroupResult(ctx, started.taskGroup, started.names),
		),
});

export const listDir = define({
	name: "list_dir",
	description:
		"List a directory on a node (or on several with targets), or a directory of a library with `library` " +
		"instead of targets. A library is user:<username> or user_group:<user group name>; you reach the libraries " +
		"of the user you act for. A library directory exists only while some file is under it, so a library has no " +
		"empty directories and none need creating. The call blocks until the task ends, approval included, " +
		"and returns no task id.",
	input: z.object({
		targets: libraryTargetsField,
		library: z
			.string()
			.optional()
			.describe("A library to list instead of nodes: user:<username> or user_group:<user group name>"),
		path: z
			.string()
			.describe("A node's absolute path, or a library path relative to the library root (a leading / is optional)"),
		limit: z.number().int().min(1).max(10_000).optional(),
		privileged: privilegedField,
		...fileBatchFields,
	}),
	readOnly: true,
	output: "json",
	handler: async (args, ctx) => {
		if (args.library !== undefined) {
			if (args.targets !== undefined) throw new UserError("give targets or library, not both", "invalid_argument");
			const prefix = validateLibraryPrefix(args.path);
			return jsonResult(await listToolLibrary(ctx, args.library, prefix));
		}
		if (args.targets === undefined) throw new UserError("give targets or library", "invalid_argument");
		return runTaskTool(
			ctx,
			{ ...args, targets: args.targets },
			{ spec: { kind: "file.list", path: args.path, limit: args.limit ?? 0 } },
			"blocking",
			(started) =>
				started.kind === "task"
					? fileJsonResult(ctx, started.task, started.nodeName)
					: fileJsonGroupResult(ctx, started.taskGroup, started.names),
		);
	},
});

export const stat = define({
	name: "stat",
	description:
		"Show a file's attributes on a node (or the same path on several with targets): type, size, mode, owner, " +
		"group, modification time and link target. With `library` instead of targets, show a library file's size, " +
		"SHA-256, media type and times. The call blocks until the task ends, approval included, and returns no task id.",
	input: z.object({
		targets: libraryTargetsField,
		library: z
			.string()
			.optional()
			.describe("A library to stat instead of nodes: user:<username> or user_group:<user group name>"),
		path: z
			.string()
			.describe("A node's absolute path, or a library path relative to the library root (a leading / is optional)"),
		privileged: privilegedField,
		...fileBatchFields,
	}),
	readOnly: true,
	output: "json",
	handler: async (args, ctx) => {
		if (args.library !== undefined) {
			if (args.targets !== undefined) throw new UserError("give targets or library, not both", "invalid_argument");
			const path = validateLibraryPath(args.path);
			const row = await statToolLibrary(ctx, args.library, path);
			return jsonResult({
				library: args.library,
				path: row.path,
				size: row.size,
				sha256: row.sha256,
				media_type: row.media_type,
				created_at: row.created_at,
				updated_at: row.updated_at,
			});
		}
		if (args.targets === undefined) throw new UserError("give targets or library", "invalid_argument");
		return runTaskTool(
			ctx,
			{ ...args, targets: args.targets },
			{ spec: { kind: "file.stat", path: args.path } },
			"blocking",
			(started) =>
				started.kind === "task"
					? fileJsonResult(ctx, started.task, started.nodeName)
					: fileJsonGroupResult(ctx, started.taskGroup, started.names),
		);
	},
});

// ---- copies and images ----

/** Collects a byte stream; image and cache reads are bounded well below memory concerns. */
async function readAll(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const chunk of stream) parts.push(Buffer.from(chunk));
	return Buffer.concat(parts);
}

/** One synthesized note line: fields inside square brackets, separated by ", ". */
function noteLine(fields: readonly string[]): string {
	return `[${fields.join(", ")}]`;
}

/** One source file of a copy: a node path, or a library path. */
const sourceLocation = z
	.union([
		z
			.object({
				node: z.string().describe("A node name or id"),
				path: z.string().describe("Absolute path on the node"),
			})
			.strict(),
		z
			.object({
				library: z.string().describe("A library: user:<username> or user_group:<user group name>"),
				path: z.string().describe("Path in the library relative to its root (a leading / is optional)"),
			})
			.strict(),
	])
	.describe("One source file: { node, path } or { library, path }");

/** A node destination; its options apply only here, so the schema says where they are allowed. */
const nodeDestination = z
	.object({
		targets: z
			.array(z.string())
			.min(1)
			.describe("Destination nodes: node names or ids, node-group names or ids, or _all"),
		path: z.string().describe("Absolute destination path on each node"),
		create_parent_dirs: z
			.boolean()
			.optional()
			.describe("Create missing parent directories first, like mkdir -p (default false)"),
		mode: z
			.string()
			.optional()
			.describe('Permission bits for a new file as an octal string, e.g. "0644" (a leading 0 is optional)'),
		owner: z.string().optional().describe("Owning user name"),
		group: z.string().optional().describe("Owning group name"),
		privileged: privilegedField,
	})
	.strict();

/** A library destination: no directories and no node-only options. */
const libraryDestination = z
	.object({
		library: z.string().describe("Destination library: user:<username> or user_group:<user group name>"),
		path: z.string().describe("Destination path in the library relative to its root (a leading / is optional)"),
	})
	.strict();

/** The no-copy destination: offer the source to the people in the session and download it at click time. */
const userInterfaceDestination = z
	.object({
		user_interface: z
			.literal(true)
			.describe(
				"Offer the file to the people in the session; nothing is copied, and the source is read only when someone downloads it, so it must stay in place",
			),
	})
	.strict();

/**
 * Removes staged transfer data without hiding the result the caller is returning: a discard failure is
 * logged, because it must not turn a finished copy into an error or replace the error that caused it.
 */
async function discardStaged(ctx: ToolContext, location: TransferLocationJson): Promise<void> {
	try {
		await openTransferLocation(ctx.cluster.transferContext(), location).discard();
	} catch (err) {
		log.error("discarding staged transfer data failed: {error}", { error: err });
	}
}

const destinationLocation = z
	.union([nodeDestination, libraryDestination, userInterfaceDestination])
	.describe(
		"Where the file goes: a node destination { targets, path, create_parent_dirs?, mode?, owner?, group?, " +
			"privileged? }, a library destination { library, path }, or { user_interface: true }",
	);

export const copyFile = define({
	name: "copy_file",
	description:
		"Copy one file, or with recursive: true one directory into a library. The source is { node, path } or " +
		"{ library, path }. The destination is a node " +
		"{ targets, path } (one or more nodes, with create_parent_dirs, mode, owner, group and privileged), a " +
		"library { library, path }, or { user_interface: true }. Node destinations create missing parent " +
		"directories only with create_parent_dirs: true; a library has no directories, so any library path " +
		"works. With user_interface nothing is copied: the file is offered to the people in the session and " +
		"read from its source only when someone clicks to download it, which may be long after this call " +
		"returns, and each click reads the file as it is then. So do not offer a temporary file, or delete, " +
		"move or change the source afterwards; to offer a temporary result, first copy it to a library and " +
		"offer the library copy. At most 5 files can be offered in one turn, and the sixth is refused. An " +
		"existing destination is refused unless overwrite is true; overwrite " +
		"applies to node and library destinations and has no effect with user_interface. A library path reaches " +
		"the libraries of the user you act for. The call blocks until every destination task ends, approval included. " +
		"recursive: true copies a whole directory, only into a library (from a node or a library), for example to " +
		"install a skill under skills/<name>. It copies file by file and is not atomic: a failure stops it, leaves the " +
		"files already copied and lists them, and copying again with overwrite replaces the directory. Symbolic links " +
		"and other non-regular files are skipped, and overwrite replaces the whole destination directory; a refused " +
		"copy changes nothing. A directory to nodes or to the user, or " +
		"one past the size limits, is refused; pack it into one archive (tar on a node) and copy that file instead.",
	input: z.object({
		source: sourceLocation,
		destination: destinationLocation,
		overwrite: z.boolean().optional(),
		recursive: z
			.boolean()
			.optional()
			.describe("Copy the directory at source.path into a library destination (default false)"),
		parallel: z.number().int().min(1).max(100).optional().describe("Nodes copied at once (default 10)"),
	}),
	readOnly: false,
	output: "json",
	handler: async (args, ctx) => {
		const { source, destination } = args;
		const overwrite = args.overwrite === true;
		const actor = ctx.actor;
		const chain = ctx.chain;

		if (args.recursive === true) return copyDirectory(ctx, source, destination, overwrite);
		if ("user_interface" in destination) return offerToUser(source, ctx);

		// The node destination is the only one with node-only options and several targets.
		const toNodes = "targets" in destination;
		const destinationPath = "library" in destination ? validateLibraryPath(destination.path) : destination.path;
		const mode = toNodes ? modeBits(destination.mode) : 0;
		const createParentDirs = toNodes && destination.create_parent_dirs === true;
		const privileged = toNodes && destination.privileged === true;

		if ("library" in source) {
			const sourcePath = validateLibraryPath(source.path);
			const record = await toolLibrary(ctx, source.library);
			if (!toNodes) {
				const destinationLibrary = await toolLibrary(ctx, destination.library);
				const backend = ctx.cluster.libraryBackend;
				if (!backend) throw new UserError("this crhs has no library backend");
				const file = await copyLibraryFile(
					ctx.db,
					backend,
					record.row.id,
					sourcePath,
					{ libraryId: destinationLibrary.row.id, library: destinationLibrary.row },
					destinationPath,
					overwrite,
					ctx.user.userId,
				);
				void ctx.audit?.record({
					actor: { type: actor.type, id: actor.id, onBehalfOfUserId: actor.onBehalfOfUserId },
					action: "library.file.copied",
					target: { type: "library", id: libraryRef(destinationLibrary.row, destinationLibrary.ownerName) },
					detail: {
						from_library: libraryRef(record.row, record.ownerName),
						from_path: sourcePath,
						library: libraryRef(destinationLibrary.row, destinationLibrary.ownerName),
						path: file.path,
						size: file.size,
						sha256: file.sha256,
					},
				});
				return jsonResult(
					{
						library: libraryRef(destinationLibrary.row, destinationLibrary.ownerName),
						path: file.path,
						size: file.size,
						sha256: file.sha256,
					},
					{ details: { library: libraryRef(destinationLibrary.row, destinationLibrary.ownerName), path: file.path } },
				);
			}
			const resolved = await resolveTargets(ctx.db, ctx.user, destination.targets);
			const names = await nodeNames(ctx, resolved.nodeIds);
			if (resolved.singleNode) {
				const nodeId = resolved.nodeIds[0] as string;
				const id = ctx.callKey ? derivedId(`copy:${ctx.callKey}:${nodeId}`) : undefined;
				const task = await ctx.cluster.pushLibraryFile({
					nodeId,
					libraryId: record.row.id,
					libraryPath: sourcePath,
					path: destinationPath,
					overwrite,
					mode,
					owner: destination.owner ?? "",
					group: destination.group ?? "",
					createParentDirs,
					actor,
					chain,
					privileged,
					sourceToolTask: ctx.callKey ?? null,
					...(id ? { id } : {}),
				});
				const done = (await waitBlockingTask(ctx, task.id)) ?? task;
				return fileJsonResult(ctx, done, names.get(nodeId) ?? nodeId);
			}
			const location = await ctx.cluster.stageLibrarySource(record.row.id, sourcePath);
			const id = ctx.callKey ? derivedId(`copy-group:${ctx.callKey}`) : undefined;
			let groupId: string;
			try {
				groupId = await ctx.taskGroups.create({
					spec: pushSpec(
						destinationPath,
						location,
						overwrite,
						mode,
						destination.owner ?? "",
						destination.group ?? "",
						createParentDirs,
					),
					targets: resolved.targets,
					nodeIds: resolved.nodeIds,
					transferLocation: location,
					...(args.parallel === undefined ? {} : { parallel: args.parallel }),
					actor,
					chain,
					privileged,
					sourceToolTask: ctx.callKey ?? null,
					...(id ? { id } : {}),
				});
			} catch (err) {
				// The group takes over the staged source once it exists; a failed create leaves it to discard.
				await discardStaged(ctx, location);
				throw err;
			}
			return fileJsonGroupResult(ctx, await waitBlockingGroup(ctx, groupId), names);
		}

		const sourceResolved = await resolveTargets(ctx.db, ctx.user, [source.node]);
		if (!sourceResolved.singleNode) {
			throw new UserError("source.node must name one node", "invalid_argument");
		}
		const sourceNodeId = sourceResolved.nodeIds[0] as string;
		const sourceName = (await nodeNames(ctx, [sourceNodeId])).get(sourceNodeId) ?? sourceNodeId;

		if (!toNodes) {
			const destinationLibrary = await toolLibrary(ctx, destination.library);
			const id = ctx.callKey ? derivedId(`copy:${ctx.callKey}:library`) : undefined;
			const task = await ctx.cluster.pullLibraryFile({
				nodeId: sourceNodeId,
				path: source.path,
				libraryId: destinationLibrary.row.id,
				libraryPath: destinationPath,
				overwrite,
				createdBy: ctx.user.userId,
				actor,
				chain,
				sourceToolTask: ctx.callKey ?? null,
				...(id ? { id } : {}),
			});
			const done = (await waitBlockingTask(ctx, task.id)) ?? task;
			return fileJsonResult(ctx, done, sourceName);
		}

		const resolved = await resolveTargets(ctx.db, ctx.user, destination.targets);
		const names = await nodeNames(ctx, resolved.nodeIds);
		const own = await findUserLibrary(ctx.db, ctx.user.userId);
		if (!own) throw new UserError("the acting user has no library");
		const location = ctx.cluster.stagingLocation();
		const pullId = ctx.callKey ? derivedId(`copy-pull:${ctx.callKey}`) : undefined;
		const pull = await ctx.cluster.pullFile({
			nodeId: sourceNodeId,
			path: source.path,
			maxBytes: own.row.max_file_bytes,
			location,
			actor,
			chain,
			privileged,
			sourceToolTask: ctx.callKey ?? null,
			...(pullId ? { id: pullId } : {}),
		});
		const pulled = (await waitBlockingTask(ctx, pull.id)) ?? pull;
		if (pulled.result?.kind !== "file.pull" || pulled.state !== "exited") {
			// The pull kept whatever it staged; the failed copy is over and nothing else will read it.
			await discardStaged(ctx, location);
			return fileJsonResult(ctx, pulled, sourceName);
		}
		const staged = {
			...location,
			size: pulled.result.size,
			sha256: pulled.result.sha256,
		};
		if (resolved.singleNode) {
			const nodeId = resolved.nodeIds[0] as string;
			const id = ctx.callKey ? derivedId(`copy:${ctx.callKey}:${nodeId}`) : undefined;
			try {
				const task = await ctx.cluster.pushFile({
					nodeId,
					path: destinationPath,
					location: staged,
					overwrite,
					mode,
					owner: destination.owner ?? "",
					group: destination.group ?? "",
					createParentDirs,
					actor,
					chain,
					privileged,
					sourceToolTask: ctx.callKey ?? null,
					...(id ? { id } : {}),
				});
				const done = (await waitBlockingTask(ctx, task.id)) ?? task;
				return fileJsonResult(ctx, done, names.get(nodeId) ?? nodeId);
			} finally {
				await discardStaged(ctx, location);
			}
		}
		// One group, one approval: every member streams from the same staged file, and the group
		// discards it when it ends (doc/design/library.md "Copies").
		const id = ctx.callKey ? derivedId(`copy-group:${ctx.callKey}`) : undefined;
		const groupId = await ctx.taskGroups.create({
			spec: pushSpec(
				destinationPath,
				staged,
				overwrite,
				mode,
				destination.owner ?? "",
				destination.group ?? "",
				createParentDirs,
			),
			targets: resolved.targets,
			nodeIds: resolved.nodeIds,
			transferLocation: staged,
			...(args.parallel === undefined ? {} : { parallel: args.parallel }),
			actor,
			chain,
			privileged,
			sourceToolTask: ctx.callKey ?? null,
			...(id ? { id } : {}),
		});
		return fileJsonGroupResult(ctx, await waitBlockingGroup(ctx, groupId), names);
	},
});

/** Where an offered file came from, as the WebUI resolves it when the user downloads (doc/design/library.md "Agent tools"). */
type DeliverySource =
	| { library: string; libraryId: string; path: string }
	| { node: string; nodeId: string; path: string };

/**
 * `copy_file` with a user_interface destination: stat the source so the model learns whether it exists, then
 * record it as offered. Nothing is transferred; the WebUI's download runs the ordinary download at click
 * time, under the clicking user's library or node access.
 */
async function offerToUser(
	source: { node: string; path: string } | { library: string; path: string },
	ctx: ToolContext,
): Promise<ToolResult> {
	// At most five offers per turn: a turn starts at the last user input. The sixth is refused with the limit,
	// so a model cannot flood the session with download boxes (doc/design/library.md "Deliveries").
	if (ctx.deliveryCount !== undefined && (await ctx.deliveryCount()) >= 5) {
		throw new UserError("at most 5 files can be offered to the user in one turn", "delivery_limit");
	}
	if ("library" in source) {
		const path = validateLibraryPath(source.path);
		const record = await toolLibrary(ctx, source.library);
		const row = await statToolLibrary(ctx, source.library, path);
		return deliveryResult(
			{ library: libraryRef(record.row, record.ownerName), libraryId: record.row.id, path: row.path },
			row.path.slice(row.path.lastIndexOf("/") + 1),
			row.size,
		);
	}
	const resolved = await resolveTargets(ctx.db, ctx.user, [source.node]);
	if (!resolved.singleNode) throw new UserError("source.node must name one node", "invalid_argument");
	const nodeId = resolved.nodeIds[0] as string;
	const nodeName = (await nodeNames(ctx, [nodeId])).get(nodeId) ?? nodeId;
	const id = ctx.callKey ? derivedId(`offer:${ctx.callKey}:${nodeId}`) : undefined;
	const task = await ctx.cluster.createTask({
		nodeId,
		spec: { kind: "file.stat", path: source.path },
		actor: ctx.actor,
		chain: ctx.chain,
		privileged: false,
		sourceToolTask: ctx.callKey ?? null,
		...(id ? { id } : {}),
	});
	const done = (await waitBlockingTask(ctx, task.id)) ?? task;
	if (done.state !== "exited" || done.result?.kind !== "file.stat") {
		return fileJsonResult(ctx, done, nodeName);
	}
	return deliveryResult(
		{ node: nodeName, nodeId, path: source.path },
		source.path.slice(source.path.lastIndexOf("/") + 1),
		done.result.size,
	);
}

/** The model-facing note and the `details.delivery` of an offer; the WebUI shows the delivered file from it. */
function deliveryResult(source: DeliverySource, name: string, bytes: number): ToolResult {
	const where = "library" in source ? `${source.library} at ${source.path}` : `${source.node} at ${source.path}`;
	return textResult(
		[{ note: noteLine([`copy_file offered ${name}`, `${bytes} bytes`, "to the user for download", `from ${where}`]) }],
		{ details: { delivery: { source, name, bytes } } },
	);
}

/** Node names for a set of ids, for the labels of copy results. */
async function nodeNames(ctx: ToolContext, ids: readonly string[]): Promise<Map<string, string>> {
	if (ids.length === 0) return new Map();
	const rows = await ctx.db
		.selectFrom("nodes")
		.select(["id", "name"])
		.where("id", "in", [...ids])
		.execute();
	return new Map(rows.map((row) => [row.id, row.name] as const));
}

/** The spec of a copy group; its endpoint is a placeholder that each member replaces with its own transfer id. */
function pushSpec(
	path: string,
	location: TransferLocationJson,
	overwrite: boolean,
	mode: number,
	owner: string,
	group: string,
	createParentDirs: boolean,
): TaskSpec {
	if (location.size === null || location.sha256 === null) throw new UserError("the copy source has no size and sha256");
	return {
		kind: "file.push",
		path,
		size: location.size,
		sha256: Buffer.from(location.sha256, "hex"),
		overwrite,
		mode,
		owner,
		group,
		createParentDirs,
		endpoint: { kind: "crhs", transferId: "" },
	};
}

export const viewImage = define({
	name: "view_image",
	description:
		"Look at one image from { node, path } or { library, path }. PNG, JPEG, GIF and WebP work, within the " +
		"model's image size limits; the image becomes visible to you for the rest of this conversation. A larger " +
		"image or another format is refused with the limits, so shrink it on a node first. The call blocks until " +
		"a node task ends, approval included.",
	input: z.object({
		node: z.string().optional().describe("A node name or id"),
		library: z.string().optional().describe("A library: user:<username> or user_group:<user group name>"),
		path: z
			.string()
			.describe("Absolute on a node; relative to the library root in a library (a leading / is optional)"),
	}),
	readOnly: true,
	output: "text",
	handler: async (args, ctx) => {
		if ((args.node === undefined) === (args.library === undefined)) {
			throw new UserError("give node or library, one of them", "invalid_argument");
		}
		const limits = ctx.imageLimits ?? DEFAULT_IMAGE_LIMITS;
		if (!limits.supported) {
			return errorResult(
				"text",
				"image_input_unavailable",
				"this model cannot take images; tell the user what the image is and where it is instead",
			);
		}
		if (!ctx.imageCache) {
			return errorResult("text", "image_cache_unavailable", "the image cache is not configured on this server");
		}
		let bytes: Buffer;
		let source: { library: string; path: string } | { node: string; path: string };
		let label: string;
		if (args.library !== undefined) {
			const path = validateLibraryPath(args.path);
			const record = await toolLibrary(ctx, args.library);
			const row = await statToolLibrary(ctx, args.library, path);
			const backend = ctx.cluster.libraryBackend;
			if (!backend) throw new UserError("this crhs has no library backend");
			// Check the stored size before reading the object: a large one must not be loaded only
			// to be refused below.
			const base64Bytes = Math.ceil(row.size / 3) * 4;
			if (base64Bytes > limits.maxBase64Bytes) {
				return errorResult(
					"text",
					"image_too_large",
					`the image is ${row.size} bytes, ${base64Bytes} bytes as base64; the model accepts at most ` +
						`${limits.maxBase64Bytes} bytes as base64`,
				);
			}
			bytes = await readAll(backend.get(row.object_key));
			source = { library: libraryRef(record.row, record.ownerName), path: row.path };
			label = row.path.slice(row.path.lastIndexOf("/") + 1);
		} else {
			const resolved = await resolveTargets(ctx.db, ctx.user, [args.node as string]);
			if (!resolved.singleNode) throw new UserError("node must name one node", "invalid_argument");
			const nodeId = resolved.nodeIds[0] as string;
			const name = (await nodeNames(ctx, [nodeId])).get(nodeId) ?? nodeId;
			const own = await findUserLibrary(ctx.db, ctx.user.userId);
			if (!own) throw new UserError("the acting user has no library");
			const location = ctx.cluster.stagingLocation();
			const task = await ctx.cluster.pullFile({
				nodeId,
				path: args.path,
				maxBytes: own.row.max_file_bytes,
				location,
				actor: ctx.actor,
				chain: ctx.chain,
				sourceToolTask: ctx.callKey ?? null,
				...(ctx.callKey ? { id: derivedId(`image:${ctx.callKey}`) } : {}),
			});
			const done = (await waitBlockingTask(ctx, task.id)) ?? task;
			const opened = openTransferLocation(ctx.cluster.transferContext(), location);
			try {
				if (done.result?.kind !== "file.pull" || done.state !== "exited") {
					const error = taskError(done);
					return errorResult("text", error?.code ?? "pull_failed", error?.message ?? "the file could not be read");
				}
				bytes = await readAll(opened.openRead());
			} finally {
				// A discard failure must not replace the image result or the read error.
				try {
					await opened.discard();
				} catch (err) {
					log.error("discarding staged transfer data failed: {error}", { error: err });
				}
			}
			source = { node: name, path: args.path };
			label = args.path.slice(args.path.lastIndexOf("/") + 1);
		}
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		if (ctx.imageRejected && (await ctx.imageRejected(sha256))) {
			return textResult([{ note: REJECTED_IMAGE_TEXT }]);
		}
		const header = readImageHeader(bytes);
		if (!header) {
			return errorResult(
				"text",
				"unsupported_image",
				"only PNG, JPEG, GIF and WebP images can be viewed; convert the file first",
			);
		}
		const base64Bytes = Math.ceil(bytes.length / 3) * 4;
		if (header.width > limits.maxWidth || header.height > limits.maxHeight || base64Bytes > limits.maxBase64Bytes) {
			return errorResult(
				"text",
				"image_too_large",
				`the image is ${header.width}x${header.height}, ${base64Bytes} bytes as base64; the model accepts at most ` +
					`${limits.maxWidth}x${limits.maxHeight} and ${limits.maxBase64Bytes} bytes as base64`,
			);
		}
		await ctx.imageCache.put(sha256, header.mime, bytes);
		const image = {
			sha256,
			mime: header.mime,
			width: header.width,
			height: header.height,
			bytes: bytes.length,
			source,
		};
		return textResult(
			[
				{
					note: noteLine([
						`view_image ${label}`,
						header.mime,
						`${header.width}x${header.height}`,
						`${bytes.length} bytes`,
						`sha256 ${sha256}`,
					]),
				},
			],
			{ details: { image } },
		);
	},
});
