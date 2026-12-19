/**
 * The agent tools of terminals (doc/design/pty.md "Agent tools"): `pty_open`, `pty_list`,
 * `pty_read`, `pty_scan_style`, `pty_watch`, `pty_write`, `pty_resize` and `pty_close`. They are
 * offered to agent sessions only while the subsystem is on; MCP clients do not get them.
 *
 * Rules: `pty_open` is judged under `pty.create` (the argv as target, the privileged matcher), and
 * `pty_write`/`pty_resize` under `pty.io` (no target, the terminal's privileged flag). Reads need
 * no decision. An approval waits in memory with the terminal; Auto Review sees the screen.
 */

import type { SessionUser } from "../auth/sessions.ts";
import type { Actor } from "../cluster/cluster.ts";
import { nodeGroupIdsForNodes } from "../cluster/node-groups.ts";
import { evaluate } from "../policy/rules.ts";
import type { RuleRef } from "../policy/store.ts";
import { loadChain } from "../policy/store.ts";
import type { Db } from "../storage/db.ts";
import { UserError } from "../util/errors.ts";
import {
	APPROVAL_REJECTED_MESSAGE,
	AUTHORIZATION_DECLINED_MESSAGE,
	formatRejectionReason,
	jsonResult,
	reviewerRoleOf,
	type ToolResult,
	textResult,
} from "../util/tool-result.ts";
import type { RuleApprovalRequest } from "./approval.ts";
import type { StyleScanResult, StyleScanTarget, StyleSpan } from "./emulator.ts";
import type { TerminalService } from "./registry.ts";
import { type ApprovalOutcome, type Terminal, TerminalError, type TerminalRead } from "./types.ts";

/** What the pty tools need from the tool context; the catalog's ToolContext satisfies it. */
export interface PtyToolContext {
	db: Db;
	user: SessionUser;
	actor: Actor;
	chain: RuleRef[];
	terminals?: TerminalService;
	/** Stable durable call key for in-process replay deduplication of `pty_open`. */
	callKey?: string;
	/** The tool call's abort signal: a watch ends when the session stops. */
	signal?: AbortSignal;
	/** Whether Auto Review will judge a request on this chain (doc/design/access-control.md "Auto Review"). */
	willReview?: (chain: RuleRef[]) => Promise<boolean>;
	/** Auto Review for one terminal request; it settles the wait itself. Absent when no review runs. */
	reviewPty?: (request: RuleApprovalRequest, terminal: Terminal) => Promise<void>;
	/** Progress for the transcript while a wait is reviewing or waiting. */
	onStatus?: (status: Record<string, unknown>) => Promise<void>;
}

/** Named keys `pty_write` accepts, as the bytes a terminal sends for them. */
export const NAMED_KEYS: Readonly<Record<string, string>> = {
	enter: "\r",
	return: "\r",
	tab: "\t",
	escape: "\u001b",
	esc: "\u001b",
	backspace: "\u007f",
	space: " ",
	up: "\u001b[A",
	down: "\u001b[B",
	right: "\u001b[C",
	left: "\u001b[D",
	home: "\u001b[H",
	end: "\u001b[F",
	pageup: "\u001b[5~",
	pagedown: "\u001b[6~",
	insert: "\u001b[2~",
	delete: "\u001b[3~",
	"ctrl-a": "\u0001",
	"ctrl-c": "\u0003",
	"ctrl-d": "\u0004",
	"ctrl-e": "\u0005",
	"ctrl-k": "\u000b",
	"ctrl-l": "\u000c",
	"ctrl-r": "\u0012",
	"ctrl-u": "\u0015",
	"ctrl-w": "\u0017",
	"ctrl-z": "\u001a",
	f1: "\u001bOP",
	f2: "\u001bOQ",
	f3: "\u001bOR",
	f4: "\u001bOS",
	f5: "\u001b[15~",
	f6: "\u001b[17~",
	f7: "\u001b[18~",
	f8: "\u001b[19~",
	f9: "\u001b[20~",
	f10: "\u001b[21~",
	f11: "\u001b[23~",
	f12: "\u001b[24~",
};

/**
 * The keys whose bytes differ while the terminal is in application cursor keys mode. The program
 * asked for SS3 (`ESC O …`) forms; a terminal in that mode sends them (doc/design/pty.md "Agent tools").
 */
export const APPLICATION_CURSOR_KEYS: Readonly<Record<string, string>> = {
	up: "\u001bOA",
	down: "\u001bOB",
	right: "\u001bOC",
	left: "\u001bOD",
	home: "\u001bOH",
	end: "\u001bOF",
};

/** Resolves the named keys to bytes; an unknown name is a user error that names the key. */
export function keysToBytes(
	keys: readonly string[],
	applicationCursorKeys: boolean | { applicationCursorKeysMode?: boolean } = false,
): Uint8Array {
	const application =
		typeof applicationCursorKeys === "boolean"
			? applicationCursorKeys
			: applicationCursorKeys.applicationCursorKeysMode === true;
	let text = "";
	for (const key of keys) {
		const name = key.toLowerCase();
		const bytes = (application ? APPLICATION_CURSOR_KEYS[name] : undefined) ?? NAMED_KEYS[name];
		if (bytes === undefined) {
			throw new UserError(
				`unknown key "${key}"; use names such as Enter, Tab, Escape, Up, Down, Ctrl-C`,
				"invalid_key",
			);
		}
		text += bytes;
	}
	return new TextEncoder().encode(text);
}

/** Like the WebUI, use the registry after grant-change cleanup to avoid a query per tool call. */
function terminalFor(ctx: PtyToolContext, id: string): Terminal {
	if (!ctx.terminals) throw new UserError("the terminal subsystem is not available", "pty_disabled");
	const terminal = ctx.terminals.get(id);
	if (!terminal) throw new UserError(`no terminal ${id}; it was closed or never existed`, "not_found");
	if (!ctx.terminals.accessForSession(terminal, ctx.actor.id)) {
		throw new UserError(`this session may not use terminal ${id}`, "forbidden");
	}
	return terminal;
}

function requireService(ctx: PtyToolContext): TerminalService {
	if (!ctx.terminals) throw new UserError("the terminal subsystem is turned off", "pty_disabled");
	return ctx.terminals;
}

/** Rejects operations on a guest terminal before crhu has joined; never exposes the invite URL. */
function requireJoined(terminal: Terminal): void {
	if (terminal.state !== "awaiting_guest") return;
	const detail =
		terminal.host.kind === "guest"
			? `phase=${terminal.host.phase}, invite expires at ${new Date(terminal.host.inviteExpiresAt).toISOString()}`
			: "awaiting_guest";
	throw new TerminalError(
		"guest_not_joined",
		`Guest terminal ${terminal.id} has not joined yet (${detail}). ` +
			"The one-time invite URL was returned by pty_open; if it was lost, ask the user to reissue it in the WebUI, or call pty_close and open a new guest terminal.",
	);
}

/** `pty_open`: rules judge the open; a privileged terminal additionally gets its authorization. */
export async function ptyOpen(
	ctx: PtyToolContext,
	args: {
		node?: string;
		guest?: boolean;
		argv?: string[];
		privileged?: boolean;
		size?: { rows: number; cols: number };
		idle_timeout: number;
	},
): Promise<ToolResult> {
	const service = requireService(ctx);
	const isGuest = args.guest === true;
	const hasNode = args.node !== undefined && args.node !== "";
	if (isGuest && hasNode) {
		throw new UserError("node and guest are mutually exclusive", "invalid_argument");
	}
	if (!isGuest && !hasNode) {
		throw new UserError("specify either node or guest: true", "invalid_argument");
	}
	if (isGuest) {
		if (args.argv !== undefined && args.argv.length > 0) {
			throw new UserError("argv cannot be specified for a guest terminal", "invalid_argument");
		}
		if (args.privileged === true) {
			throw new UserError("privileged cannot be true for a guest terminal", "invalid_argument");
		}
		let created: { terminal: Terminal; inviteUrl: string | null; inviteExpiresAt: string };
		try {
			created = await service.openGuestForAgent({
				user: ctx.user,
				sessionId: ctx.actor.id,
				chain: ctx.chain,
				...(args.size === undefined ? {} : { rows: args.size.rows, cols: args.size.cols }),
				idleTimeoutMs: args.idle_timeout * 1000,
				...(ctx.callKey === undefined ? {} : { callKey: ctx.callKey }),
				...(ctx.signal ? { signal: ctx.signal } : {}),
				authorize: (opening: Terminal, request: RuleApprovalRequest) => authorizePty(ctx, opening, request),
			});
		} catch (err) {
			if (err instanceof TerminalError && err.rejection !== undefined) {
				throw new TerminalError(
					err.code,
					formatRejectionReason(
						err.rejection.reason,
						reviewerRoleOf(err.rejection.by?.type),
						APPROVAL_REJECTED_MESSAGE,
					),
				);
			}
			throw err;
		}
		const { terminal, inviteUrl, inviteExpiresAt } = created;
		const sizeText = terminal.rows !== null && terminal.cols !== null ? ` (${terminal.rows}x${terminal.cols})` : "";
		const output =
			inviteUrl !== null
				? `Guest terminal ${terminal.id}${sizeText} is ${terminal.state}.\n` +
					`One-time invite URL (expires ${inviteExpiresAt}):\n` +
					`${inviteUrl}\n` +
					`Ask the user to run:\n` +
					`  crhu pty '${inviteUrl}'\n` +
					`This URL is returned only once. The idle_timeout (${args.idle_timeout}s) starts counting when crhu joins. ` +
					"End this turn and hand the invite link to the user."
				: `Guest terminal ${terminal.id}${sizeText} already exists for this tool call (state: ${terminal.state}). ` +
					"The one-time invite URL is not stored in plaintext and is not repeated on replay; " +
					"if the user lost the invite link, ask them to reissue it from the WebUI.";
		return textResult([{ output }], {
			details: {
				pty_id: terminal.id,
				host_kind: "guest",
				guest_id: terminal.host.kind === "guest" ? terminal.host.guestId : undefined,
				state: terminal.state,
				...(inviteUrl === null ? {} : { invite_url: inviteUrl }),
				invite_expires_at: inviteExpiresAt,
				rows: terminal.rows,
				cols: terminal.cols,
				creating_session_id: terminal.createdBySessionId,
			},
		});
	}
	let terminal: Terminal;
	try {
		terminal = await service.openForAgent({
			user: ctx.user,
			sessionId: ctx.actor.id,
			chain: ctx.chain,
			node: args.node as string,
			...(args.argv === undefined ? {} : { argv: args.argv }),
			...(args.privileged === undefined ? {} : { privileged: args.privileged }),
			...(args.size === undefined ? {} : { rows: args.size.rows, cols: args.size.cols }),
			idleTimeoutMs: args.idle_timeout * 1000,
			...(ctx.callKey === undefined ? {} : { callKey: ctx.callKey }),
			...(ctx.signal ? { signal: ctx.signal } : {}),
			authorize: (opening: Terminal, request: RuleApprovalRequest) => authorizePty(ctx, opening, request),
		});
	} catch (err) {
		if (err instanceof TerminalError && err.rejection !== undefined) {
			const fallback =
				err.code === "authorization_declined" ? AUTHORIZATION_DECLINED_MESSAGE : APPROVAL_REJECTED_MESSAGE;
			throw new TerminalError(
				err.code,
				formatRejectionReason(err.rejection.reason, reviewerRoleOf(err.rejection.by?.type), fallback),
			);
		}
		throw err;
	}
	const hostLabel =
		terminal.host.kind === "node" ? (terminal.host.nodeName ?? terminal.host.nodeId) : `guest ${terminal.host.guestId}`;
	return textResult(
		[
			{
				output:
					`Terminal ${terminal.id} on ${hostLabel} ` +
					`(${terminal.rows}x${terminal.cols}, ${terminal.privileged ? "privileged" : "ordinary"}) ` +
					`is ${terminal.state}. Use pty_read, pty_write, pty_watch and pty_close with this id.`,
			},
		],
		{
			details: {
				pty_id: terminal.id,
				...(terminal.host.kind === "node" ? { node_id: terminal.host.nodeId } : { guest_id: terminal.host.guestId }),
				host_kind: terminal.host.kind,
				state: terminal.state,
				privileged: terminal.privileged,
				rows: terminal.rows,
				cols: terminal.cols,
				creating_session_id: terminal.createdBySessionId,
			},
		},
	);
}

/** `pty_list`: the terminals this session created or is associated with. */
export async function ptyList(ctx: PtyToolContext): Promise<ToolResult> {
	const service = requireService(ctx);
	const terminals = [...(await service.list(ctx.user)).terminals].filter(
		(terminal) => terminal.creatingSessionId === ctx.actor.id || terminal.sessionIds.includes(ctx.actor.id),
	);
	return jsonResult({
		terminals: terminals.map((terminal) => ({
			id: terminal.id,
			host:
				terminal.host.kind === "node"
					? { kind: "node" as const, node: terminal.host.nodeName ?? terminal.host.nodeId }
					: {
							kind: "guest" as const,
							guest_id: terminal.host.guestId,
							phase: terminal.host.phase,
							connected: terminal.host.connected,
							hostname: terminal.host.hostname,
							hostname_untrusted: true,
						},
			state: terminal.state,
			privileged: terminal.privileged,
			argv: terminal.argv,
			size: terminal.size,
			title: terminal.title,
			title_untrusted: true,
			exit_code: terminal.exitCode,
			idle_timeout_ms: terminal.idleTimeoutMs,
			viewers: terminal.viewers.length,
			creating_session: terminal.creatingSessionId,
			sessions: terminal.sessionIds,
		})),
	});
}

/** The details and text note that carry a program-set title to an agent, marked untrusted. */
function titleParts(terminal: Terminal): { details: Record<string, unknown>; note?: string } {
	if (terminal.title === "") return { details: { title: "", title_untrusted: true } };
	return {
		details: { title: terminal.title, title_untrusted: true },
		note: `[title set by the program in the terminal (untrusted): ${terminal.title}]`,
	};
}

/** `pty_read`: the newest output since this session's last reading, then the screen. */
export async function ptyRead(ctx: PtyToolContext, args: { id: string }): Promise<ToolResult> {
	const service = requireService(ctx);
	const terminal = terminalFor(ctx, args.id);
	requireJoined(terminal);
	const title = titleParts(terminal);
	const read = await service.read(terminal, ctx.actor.id);
	return textResult([{ output: readingText(read) }, ...readingNotes(read), ...titleNote(title)], {
		details: {
			pty_id: terminal.id,
			rows: read.screen.rows,
			cols: read.screen.cols,
			state: terminal.state,
			truncated: read.truncated,
			dropped_bytes: read.droppedBytes,
			lost: read.lost,
			alternate: read.alternate,
			...title.details,
		},
	});
}

/** `pty_scan_style`: scans 1 to 4 visible rows or columns and returns merged terminal style spans. */
export async function ptyScanStyle(
	ctx: PtyToolContext,
	args: { id: string; lines: Array<{ row?: number; col?: number }> },
): Promise<ToolResult> {
	const service = requireService(ctx);
	const terminal = terminalFor(ctx, args.id);
	requireJoined(terminal);
	if (args.lines.length < 1 || args.lines.length > 4) {
		throw new UserError("specify between 1 and 4 lines to scan", "invalid_argument");
	}
	const targets: StyleScanTarget[] = args.lines.map((entry) => {
		const hasRow = entry.row !== undefined;
		const hasCol = entry.col !== undefined;
		if (hasRow === hasCol) {
			throw new UserError("each line must specify either row or col, not both", "invalid_argument");
		}
		if (entry.row !== undefined) return { axis: "row", index: entry.row };
		return { axis: "col", index: entry.col as number };
	});
	const result = await service.scanStyle(terminal, targets);
	return textResult([{ output: formatStyleScan(result) }], {
		details: {
			pty_id: terminal.id,
			rows: result.rows,
			cols: result.cols,
			state: terminal.state,
		},
	});
}

function formatStyleTag(span: StyleSpan): string {
	const parts: string[] = [];
	if (span.fg !== undefined) parts.push(`fg=${span.fg}`);
	if (span.bg !== undefined) parts.push(`bg=${span.bg}`);
	for (const style of span.styles) parts.push(style);
	return parts.length === 0 ? "[default]" : `[${parts.join(" ")}]`;
}

function formatStyleScan(result: StyleScanResult): string {
	const out: string[] = [];
	for (const line of result.lines) {
		out.push(`${line.axis} ${line.index}:`);
		if (line.spans.length === 0) {
			out.push("  (empty)");
			continue;
		}
		for (const span of line.spans) {
			const range = span.start === span.end ? `${span.start}` : `${span.start}-${span.end}`;
			out.push(`  ${range} ${formatStyleTag(span)} ${JSON.stringify(span.text)}`);
		}
	}
	return out.join("\n");
}

/** The text shape `pty_read` uses for the screen: the text, then the cursor and the size. */
function screenText(screen: {
	text: string;
	cursor: { row: number; col: number };
	rows: number;
	cols: number;
}): string {
	return `${screen.text}\n[cursor row ${screen.cursor.row + 1}, column ${screen.cursor.col + 1}; ${screen.rows}x${screen.cols}]`;
}

/**
 * The one payload a read and a watch share (doc/design/pty.md "Agent tools"): the newest output, then the screen.
 * A full-screen program has no output to read back, so its reading is the screen alone.
 */
function readingText(read: TerminalRead): string {
	const parts: string[] = [];
	if (!read.alternate) parts.push(read.output === "" ? "(no new output)" : read.output);
	parts.push("[screen]", screenText(read.screen));
	return parts.join("\n");
}

/** The note blocks that explain a reading: a dropped tail, lost output, a full-screen program. */
function readingNotes(read: TerminalRead): { note: string }[] {
	const notes: { note: string }[] = [];
	if (read.alternate) {
		notes.push({
			note: "[no output is readable while a full-screen program runs on the alternate screen; this is its current screen]",
		});
	}
	if (read.truncated) {
		const dropped = Math.max(1, Math.ceil(read.droppedBytes / 1024));
		notes.push({ note: `[older output was dropped (${dropped} KiB): this is the newest output]` });
	}
	if (read.lost) notes.push({ note: "[output written before this reading was lost from the terminal's log]" });
	return notes;
}

/** The title note as its own block, when the program set one. */
function titleNote(title: { note?: string }): { note: string }[] {
	return title.note === undefined ? [] : [{ note: title.note }];
}

/** `pty_watch`: blocks until a keyword, a bell, the timeout, the exit or the session's stop. */
export async function ptyWatch(
	ctx: PtyToolContext,
	args: { id: string; timeout: number; keywords?: string[]; bell?: boolean },
): Promise<ToolResult> {
	const service = requireService(ctx);
	const terminal = terminalFor(ctx, args.id);
	requireJoined(terminal);
	const max = Math.floor(service.watchTimeoutMaxMs / 1000);
	if (!Number.isFinite(args.timeout) || args.timeout <= 0) {
		throw new UserError("timeout must be a positive number of seconds", "invalid_timeout");
	}
	if (args.timeout > max) throw new UserError(`timeout must be at most ${max} seconds`, "timeout_too_large");
	const result = await service.watch(terminal, ctx.actor.id, {
		timeoutMs: args.timeout * 1000,
		keywords: args.keywords ?? [],
		bell: args.bell === true,
		// A stop or an insert-now aborts the call: the watch must end, or the stop waits out its timeout.
		...(ctx.signal ? { signal: ctx.signal } : {}),
	});
	const reason =
		result.reason === "keyword"
			? `keyword "${result.keyword ?? ""}" appeared`
			: result.reason === "bell"
				? "the terminal rang its bell"
				: result.reason === "timeout"
					? "the timeout passed"
					: result.reason === "exited"
						? "the process exited"
						: result.reason === "closed"
							? "the terminal closed"
							: "the session stopped";
	const title = titleParts(terminal);
	const read = result.read;
	return textResult(
		[
			{ output: read === undefined ? `${reason}.` : `${reason}.\n${readingText(read)}` },
			...(read === undefined ? [{ note: "[the terminal is gone; there is no screen to return]" }] : readingNotes(read)),
			...titleNote(title),
		],
		{
			details: {
				pty_id: terminal.id,
				reason: result.reason,
				...(result.keyword === undefined ? {} : { keyword: result.keyword }),
				exit_code: terminal.exitCode,
				...(read === undefined
					? {}
					: {
							rows: read.screen.rows,
							cols: read.screen.cols,
							truncated: read.truncated,
							dropped_bytes: read.droppedBytes,
							lost: read.lost,
							alternate: read.alternate,
						}),
				...title.details,
			},
		},
	);
}

/** `pty_write`: text and named keys, under the `pty.io` rule. */
export async function ptyWrite(
	ctx: PtyToolContext,
	args: { id: string; text?: string; keys?: string[] },
): Promise<ToolResult> {
	const service = requireService(ctx);
	const terminal = terminalFor(ctx, args.id);
	requireJoined(terminal);
	if ((args.text === undefined || args.text === "") && (args.keys === undefined || args.keys.length === 0)) {
		throw new UserError("give text, keys or both", "invalid_argument");
	}
	await requireIoDecision(ctx, terminal, args.text ?? "", args.keys ?? []);
	if (terminal.closing) throw new UserError("the terminal is closed", "closed");
	const chunks: Uint8Array[] = [];
	if (args.text !== undefined && args.text !== "") chunks.push(new TextEncoder().encode(args.text));
	if (args.keys !== undefined && args.keys.length > 0) {
		const applicationCursorKeys = terminal.screen?.terminal.modes.applicationCursorKeysMode === true;
		chunks.push(keysToBytes(args.keys, applicationCursorKeys));
	}
	const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
	let offset = 0;
	for (const chunk of chunks) {
		all.set(chunk, offset);
		offset += chunk.length;
	}
	await service.write(terminal, all);
	return textResult([{ output: `Wrote ${all.length} bytes to terminal ${terminal.id}.` }], {
		details: { pty_id: terminal.id, bytes: all.length },
	});
}

/** `pty_resize`: under the `pty.io` rule too. */
export async function ptyResize(
	ctx: PtyToolContext,
	args: { id: string; rows: number; cols: number },
): Promise<ToolResult> {
	const service = requireService(ctx);
	const terminal = terminalFor(ctx, args.id);
	requireJoined(terminal);
	await requireIoDecision(ctx, terminal, "", []);
	if (terminal.closing) throw new UserError("the terminal is closed", "closed");
	await service.resize(terminal, args.rows, args.cols);
	return textResult([{ output: `Terminal ${terminal.id} is now ${args.rows}x${args.cols}.` }], {
		details: { pty_id: terminal.id, rows: args.rows, cols: args.cols },
	});
}

/** `pty_close`: only the session that created the terminal may close it. */
export async function ptyClose(ctx: PtyToolContext, args: { id: string }): Promise<ToolResult> {
	const service = requireService(ctx);
	const terminal = terminalFor(ctx, args.id);
	if (terminal.createdBySessionId !== ctx.actor.id) {
		throw new UserError("only the session that created this terminal may close it", "forbidden");
	}
	await service.close(terminal, "manual");
	return textResult([{ output: `Terminal ${terminal.id} is closed.` }], {
		details: { pty_id: terminal.id },
	});
}

/** The `pty.io` / `guest.pty.io` decision: allow, deny, or an approval by Auto Review or the user. */
async function requireIoDecision(
	ctx: PtyToolContext,
	terminal: Terminal,
	text: string,
	keys: readonly string[],
): Promise<void> {
	const service = requireService(ctx);
	if (terminal.state !== "running") throw new TerminalError("not_running", `the terminal is ${terminal.state}`);
	const chain = await loadChain(ctx.db, ctx.chain);
	const host = terminal.host;
	const method = host.kind === "guest" ? ("guest.pty.io" as const) : ("pty.io" as const);
	const evaluation =
		host.kind === "guest"
			? evaluate(chain, {
					method,
					target: "",
					privileged: false,
				})
			: evaluate(chain, {
					method,
					target: "",
					node: {
						id: host.nodeId,
						groupIds: (await nodeGroupIdsForNodes(ctx.db, [host.nodeId])).get(host.nodeId) ?? [],
					},
					privileged: terminal.privileged,
				});
	if (evaluation.result === "deny")
		throw new UserError("the session's rules deny writing to this terminal", "rule_denied");
	if (evaluation.result === "allow") return;
	// `require-approval`: Auto Review sees the screen first; an escalated request waits for the user.
	const screen = (await service.screen(terminal)).text;
	const request: RuleApprovalRequest = {
		method,
		privileged: host.kind === "guest" ? false : terminal.privileged,
		host:
			host.kind === "guest"
				? { kind: "guest", guestId: host.guestId, hostname: host.hostname }
				: { kind: "node", nodeId: host.nodeId, nodeName: host.nodeName },
		sessionId: ctx.actor.id,
		argv: [],
		input: text === "" ? null : text,
		keys: [...keys],
		screen,
		chain: [...ctx.chain],
	};
	const outcome = await authorizePty(ctx, terminal, request);
	if (outcome.decision !== "approved") {
		throw new UserError(
			formatRejectionReason(outcome.reason, reviewerRoleOf(outcome.by?.type), APPROVAL_REJECTED_MESSAGE),
			"approval_rejected",
		);
	}
}

/**
 * The one gate of a terminal rule request (doc/design/pty.md "Rules"): the wait is created first — `reviewing`
 * when Auto Review will judge it, so no surface shows it as the user's — then the reviewer runs on it, then the
 * tool waits for the decision. The reviewer settles an approval; an escalation opens the wait to the user.
 */
async function authorizePty(
	ctx: PtyToolContext,
	terminal: Terminal,
	request: RuleApprovalRequest,
): Promise<ApprovalOutcome> {
	const service = requireService(ctx);
	const reviewing = ctx.reviewPty !== undefined && (await ctx.willReview?.(request.chain)) === true;
	const approval = await service.beginRuleApproval(terminal, request, reviewing ? "reviewing" : "awaiting_user");
	if (reviewing) {
		// While Auto Review judges the request the call keeps its in-progress look and has no approval link.
		await ctx.onStatus?.({ pty_id: terminal.id, state: "awaiting_approval", phase: "reviewing" });
		try {
			await ctx.reviewPty?.(request, terminal);
		} finally {
			// A review that ended without a verdict must not leave the wait invisible and undecidable.
			service.publishWait(terminal, approval);
		}
	}
	return service.waitForDecision(terminal, approval, ctx.signal);
}
