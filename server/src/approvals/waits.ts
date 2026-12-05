import { pendingReviewIn } from "../cluster/approval.ts";
import { pendingExternalCallRows } from "../extensions/external-calls.ts";
import type { Db } from "../storage/db.ts";
import type { TerminalService } from "../terminals/registry.ts";
import type { Terminal } from "../terminals/types.ts";

/** Only requests whose handler is the user; requests routed to an agent are decided in that session. */
export async function approvalRequestRows(db: Db, userId: string, rootId?: string) {
	const tasks = await db
		.selectFrom("tasks")
		.select(["id", "approval"])
		.where("state", "=", "awaiting_approval")
		.where("handler_type", "=", "user")
		.where("on_behalf_of_user_id", "=", userId)
		.$if(rootId !== undefined, (query) => query.where("root_session_id", "=", rootId as string))
		.orderBy("created_at")
		.execute();
	const taskGroups = await db
		.selectFrom("task_groups")
		.select(["id", "approval"])
		.where("state", "=", "awaiting_approval")
		.where("handler_type", "=", "user")
		.where("on_behalf_of_user_id", "=", userId)
		.$if(rootId !== undefined, (query) => query.where("root_session_id", "=", rootId as string))
		.orderBy("created_at")
		.execute();
	// A request Auto Review is still judging is not a user-facing approval yet (doc/design/access-control.md "Auto Review").
	return {
		tasks: tasks.filter((row) => !pendingReviewIn(row.approval)),
		taskGroups: taskGroups.filter((row) => !pendingReviewIn(row.approval)),
	};
}

/**
 * Tasks and task groups that passed their rules but still wait for this user's authorization. Both
 * entry points share this one list: the approvals page shows them in their own section and the header
 * count adds them up (doc/design/privilege.md). A task that belongs to a task group is authorized
 * through the task group, so only the task group is listed: one decision, one entry.
 */
export async function signatureRequestRows(db: Db, userId: string, rootId?: string) {
	const tasks = await db
		.selectFrom("tasks")
		.select(["id", "authorization"])
		.where("state", "=", "awaiting_authorization")
		.where("on_behalf_of_user_id", "=", userId)
		.$if(rootId !== undefined, (query) => query.where("root_session_id", "=", rootId as string))
		.where("task_group_id", "is", null)
		.orderBy("created_at")
		.execute();
	// A group whose members are partly running keeps the state `running`; it still waits while one member
	// is in `awaiting_authorization` (doc/design/execution.md "Task groups").
	const taskGroups = await db
		.selectFrom("task_groups")
		.select("id")
		.where("on_behalf_of_user_id", "=", userId)
		.$if(rootId !== undefined, (query) => query.where("root_session_id", "=", rootId as string))
		.where((eb) =>
			eb.or([
				eb("state", "=", "awaiting_authorization"),
				eb.exists(
					eb
						.selectFrom("tasks")
						.select("tasks.id")
						.whereRef("tasks.task_group_id", "=", "task_groups.id")
						.where("tasks.state", "=", "awaiting_authorization"),
				),
			]),
		)
		.orderBy("created_at")
		.execute();
	return { tasks, taskGroups };
}

export type SessionDecision =
	| {
			id: string;
			kind: "task" | "task_group" | "external_call" | "pty" | "authorization_task" | "authorization_task_group";
	  }
	| { id: string; kind: "authorization_pty"; terminal: Terminal };

/** The decisions owed by the owner of one root tree, independent of where its cards were delivered. */
export async function sessionDecisionWaits(
	db: Db,
	terminals: TerminalService | undefined,
	userId: string,
	rootId: string,
): Promise<SessionDecision[]> {
	const [approvals, signatures, calls, sessions] = await Promise.all([
		approvalRequestRows(db, userId, rootId),
		signatureRequestRows(db, userId, rootId),
		pendingExternalCallRows(db, userId, rootId),
		terminals === undefined
			? []
			: db.selectFrom("sessions").select("id").where("root_session_id", "=", rootId).execute(),
	]);
	const sessionIds = new Set([rootId, ...sessions.map(({ id }) => id)]);
	return [
		...approvals.tasks.map(({ id }) => ({ id, kind: "task" as const })),
		...approvals.taskGroups.map(({ id }) => ({ id, kind: "task_group" as const })),
		...calls.map(({ id }) => ({ id, kind: "external_call" as const })),
		...signatures.tasks.map(({ id }) => ({ id, kind: "authorization_task" as const })),
		...signatures.taskGroups.map(({ id }) => ({ id, kind: "authorization_task_group" as const })),
		...(terminals?.pendingApprovals() ?? []).flatMap(({ terminal, approval }) =>
			terminal.userId === userId && sessionIds.has(approval.sessionId)
				? [{ id: terminal.id, kind: "pty" as const }]
				: [],
		),
		...(terminals?.pendingAuthorizations() ?? []).flatMap((terminal) =>
			terminal.userId === userId && terminal.createdBySessionId !== null && sessionIds.has(terminal.createdBySessionId)
				? [{ id: terminal.id, kind: "authorization_pty" as const, terminal }]
				: [],
		),
	];
}
