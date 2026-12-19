/**
 * Read-only wire projections of terminals (doc/design/pty.md): `PtyView`, `awaitingSignature`,
 * and pending approval/authorization queries.
 */
import type { PtyView } from "@crh/api";
import { approvalRequestForPty } from "../approvals/request.ts";
import type { TaskAuthorizationRecord } from "../cluster/authorization.ts";
import { pendingAuthorizationOptions } from "../cluster/pending.ts";
import type { Db } from "../storage/db.ts";
import { storedApproval } from "./approval.ts";
import type { Terminal } from "./types.ts";

/**
 * Whether a terminal is currently waiting on a signature authorization (doc/design/pty.md "Approvals").
 * `authorization` is created only after rule approval passes, and `authorization.path` is set once an
 * authorization is taken and `pty.open` is sent.
 */
export function awaitingSignature(terminal: Terminal): boolean {
	return (
		terminal.state === "pending" &&
		terminal.host.kind === "node" &&
		terminal.approval === null &&
		terminal.authorization !== null &&
		terminal.authorization.path === null
	);
}

export interface TerminalViewContext {
	db: Db;
	usernameOf: (userId: string) => Promise<string | null>;
	nodeNameOf: (nodeId: string) => Promise<string | null>;
}

/** Projects one in-memory terminal into its API wire view. */
export async function buildTerminalView(terminal: Terminal, ctx: TerminalViewContext): Promise<PtyView> {
	const username = await ctx.usernameOf(terminal.userId);
	const host: PtyView["host"] =
		terminal.host.kind === "node"
			? {
					kind: "node",
					nodeId: terminal.host.nodeId,
					nodeName: await ctx.nodeNameOf(terminal.host.nodeId),
				}
			: {
					kind: "guest",
					guestId: terminal.host.guestId,
					phase: terminal.host.phase,
					inviteExpiresAt: new Date(terminal.host.inviteExpiresAt).toISOString(),
					claimDeadline:
						terminal.host.claimDeadline === null ? null : new Date(terminal.host.claimDeadline).toISOString(),
					connected: terminal.host.connected,
					hostname: terminal.host.hostname,
					clientAddress: terminal.host.clientAddress,
					crhuVersion: terminal.host.crhuVersion,
					claimConflict: terminal.host.claimConflict,
				};
	let authorization: PtyView["authorization"] = null;
	let authorizationPhase: PtyView["authorizationPhase"] = null;
	if (awaitingSignature(terminal) && terminal.authorization !== null && terminal.host.kind === "node") {
		const record: TaskAuthorizationRecord = {
			options: terminal.authorization.options,
			crhsRejected: terminal.authorization.crhsRejected,
			rejectedBefore: terminal.authorization.rejectedBefore,
			dispatchedPath: terminal.authorization.path,
			payloadId: null,
			attempt: terminal.authorization.attempt,
			trustDigest: null,
			lastRejection: terminal.authorization.lastRejection,
			updatedAt: terminal.authorization.updatedAt,
		};
		const options = await pendingAuthorizationOptions(ctx.db, terminal.userId, terminal.host.nodeId, record);
		if (options.length > 0) {
			authorization = { options, lastRejection: terminal.authorization.lastRejection };
			authorizationPhase = "waiting";
		} else {
			authorizationPhase = "preparing";
		}
	} else if (
		terminal.authorization !== null &&
		(terminal.authorization.path !== null || terminal.state !== "pending")
	) {
		authorizationPhase = "ended";
	}
	const approval = terminal.approval;
	const waiting = approval !== null && approval.phase === "awaiting_user";
	const approvalView = waiting ? storedApproval(approval) : null;
	const approvalRequest = waiting ? await approvalRequestForPty(ctx.db, terminal, approval) : null;
	return {
		id: terminal.id,
		host,
		userId: terminal.userId,
		username,
		privileged: terminal.privileged,
		argv: [...terminal.argv],
		size: terminal.rows !== null && terminal.cols !== null ? { rows: terminal.rows, cols: terminal.cols } : null,
		title: terminal.title,
		state: terminal.state,
		exitCode: terminal.exitCode,
		creatingSessionId: terminal.createdBySessionId,
		sessionIds: [...terminal.sessionIds],
		idleTimeoutMs: terminal.idleTimeoutMs,
		openedAt: new Date(terminal.openedAt).toISOString(),
		endedAt: terminal.endedAt === null ? null : new Date(terminal.endedAt).toISOString(),
		lastActivityAt: new Date(terminal.lastActivityAt).toISOString(),
		viewers: [...terminal.viewers.values()].map((viewer) => ({
			id: viewer.id,
			userId: viewer.userId,
			username: viewer.username,
			clientAddress: viewer.clientAddress,
			attachedAt: viewer.attachedAt,
		})),
		authorization,
		authorizationPhase,
		rejection:
			terminal.authorization?.lastRejection === null || terminal.authorization?.lastRejection === undefined
				? null
				: {
						code: terminal.authorization.lastRejection.code,
						message: terminal.authorization.lastRejection.message,
						attempt: terminal.authorization.lastRejection.attempt,
						at: terminal.authorization.lastRejection.at,
					},
		approval: approvalView,
		approvalRequest,
	};
}
