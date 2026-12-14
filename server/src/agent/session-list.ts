import type { SessionListItem, SessionListScope } from "@crh/api";
import { type ExpressionBuilder, type RawBuilder, type SqlBool, sql } from "kysely";
import { isAdmin, type SessionUser } from "../auth/sessions.ts";
import type { Db } from "../storage/db.ts";
import type { Database } from "../storage/schema.ts";
import { userGroupIds } from "../users/shares.ts";
import { type CursorKey, descendingKeyset, encodeCursor } from "../util/cursor.ts";
import { UserError } from "../util/errors.ts";
import { likeContains } from "../util/list-query.ts";
import type { SessionState, WaitingKind } from "./session-state.ts";

export { SessionListHub, type SessionListHubOptions, type SessionListSubscriber } from "./session-list-hub.ts";

/**
 * The session list of the WebUI rewrite (doc/design/webui.md "Session list API"): root sessions only, newest activity first,
 * with a keyset cursor, a scope, a title search and one owner name. The same item shape feeds the SSE stream,
 * always computed for the subscriber it is sent to, because `shared` depends on who asks.
 */

export type { SessionListItem, SessionListScope };

export interface SessionListFilter {
	scope: SessionListScope;
	/** Case-insensitive title substring; `%`, `_` and `\` are matched literally. */
	q?: string;
	scheduleId?: string;
	/**
	 * Only roots owned by this user. Served by the admin-only `all` scope; for every other scope it can only
	 * narrow what the caller may already see, so a foreign owner simply yields an empty page.
	 */
	ownerId?: string;
	/** Exact root ids to resolve, for a picker's already selected values. */
	ids?: readonly string[];
	cursor?: CursorKey;
}

/** The columns the root session list turns into an item; the tree's aggregate becomes `state`. */
export interface SessionItemRow {
	id: string;
	title: string | null;
	owner_user_id: string;
	schedule_id: string | null;
	state: SessionState;
	waiting_kind: WaitingKind | null;
	/** Unsettled jobs of the whole tree (doc/design/jobs.md "Job model"). */
	jobs_active: number;
	/** Unsettled jobs of the whole tree whose wait is the user's (an approval or a signature). */
	jobs_awaiting_user: number;
	updated_at: string;
	display_name: string;
	username: string;
}

export interface SessionListRow extends SessionItemRow {
	parent_session_id: string | null;
	root_session_id: string;
	/** When the tree last left `running` for `idle`/`awaiting`; roots only (doc/design/webui.md "Sidebar list"). */
	reply_at: string | null;
	/** When the owner last opened the tree; roots only. */
	owner_read_at: string | null;
}

/** A list row: the query also evaluates whether a share reaches the caller, so the item needs no extra query. */
export interface SessionListQueryRow extends SessionListRow {
	/** `EXISTS (...)` in SQL: 0/1 on SQLite, a boolean on PostgreSQL. */
	shared: SqlBool;
}

/**
 * Whether some session of the row's tree (`sessions`, the outer query's row) matches `condition`, a fixed SQL
 * fragment over the alias `tree`.
 */
function treeHas(condition: RawBuilder<unknown>): RawBuilder<SqlBool> {
	return sql<SqlBool>`exists (
		select 1 from sessions as tree
		where tree.root_session_id = sessions.id
			and ${condition}
	)`;
}

/**
 * The tree's aggregate state, computed in SQL over `root_session_id` (doc/design/webui.md "API conventions"): any
 * awaiting session makes the tree awaiting, else any running one makes it running. A root's own
 * `root_session_id` is its id, so its row is part of its own aggregate. One index lookup per condition
 * (`sessions_root_state_idx`), no per-row query.
 */
export const TREE_STATE = sql<SessionState>`case
	when ${treeHas(sql`tree.state = 'awaiting'`)} then 'awaiting'
	when ${treeHas(sql`tree.state = 'running'`)} then 'running'
	else 'idle'
end`;

/** The highest-priority wait among the tree's awaiting sessions: quota > approval > authorization. */
export const TREE_WAITING_KIND = sql<WaitingKind | null>`case
	when ${treeHas(sql`tree.state = 'awaiting' and tree.waiting_kind = 'quota'`)} then 'quota'
	when ${treeHas(sql`tree.state = 'awaiting' and tree.waiting_kind = 'approval'`)} then 'approval'
	when ${treeHas(sql`tree.state = 'awaiting' and tree.waiting_kind = 'authorization'`)} then 'authorization'
	else null
end`;

/**
 * A count over the jobs whose session belongs to the outer row's tree, computed in the same place as
 * `TREE_STATE` (doc/design/jobs.md "Job model"): a job a subagent started counts for the root, so the sidebar
 * can show background work while no session runs. One index lookup per count (`jobs_session_state_idx` and
 * `sessions_root_state_idx`), no per-row query.
 */
function treeJobCount(condition: RawBuilder<unknown>): RawBuilder<number> {
	return sql<number>`(
		select count(*) from jobs
		where ${condition}
			and jobs.session_id in (
				select tree.id from sessions as tree where tree.root_session_id = sessions.id
			)
	)`;
}

/** The tree's unsettled jobs: waiting or running (doc/design/jobs.md "Job model"). */
export const TREE_ACTIVE_JOBS = treeJobCount(sql`jobs.state != 'settled'`);

/** The tree's jobs whose wait is the user's: an approval or a signature. */
export const TREE_AWAITING_USER_JOBS = treeJobCount(
	sql`jobs.state = 'waiting' and jobs.wait in ('approval', 'signature')`,
);

/**
 * The list query without its page size: the route adds `limit`, and the test explains the same query with
 * EXPLAIN QUERY PLAN. `all` is administrators only and is checked here again, not only in the route.
 */
export async function sessionListQuery(db: Db, user: SessionUser, filter: SessionListFilter) {
	// Group shares reach every member: fetch the caller's groups once, for both the `shared` scope and the
	// item's `shared` flag.
	const groupIds = await userGroupIds(db, user.userId);
	/** sharedSessionAccess's rule (directly or through a group) as one SQL predicate. */
	const shareReachesViewer = (eb: ExpressionBuilder<Database, "sessions" | "users">) =>
		eb.exists(
			eb
				.selectFrom("shares")
				.select("shares.id")
				.where("shares.resource_type", "=", "session")
				.whereRef("shares.resource_id", "=", "sessions.id")
				.where((share) =>
					share.or([
						share.and([share("shares.grantee_type", "=", "user"), share("shares.grantee_id", "=", user.userId)]),
						...(groupIds.length > 0
							? [
									share.and([
										share("shares.grantee_type", "=", "user_group"),
										share("shares.grantee_id", "in", groupIds),
									]),
								]
							: []),
					]),
				),
		);
	let query = db
		.selectFrom("sessions")
		.innerJoin("users", "users.id", "sessions.owner_user_id")
		.select([
			"sessions.id",
			"sessions.title",
			"sessions.owner_user_id",
			"sessions.parent_session_id",
			"sessions.root_session_id",
			"sessions.schedule_id",
			TREE_STATE.as("state"),
			TREE_WAITING_KIND.as("waiting_kind"),
			TREE_ACTIVE_JOBS.as("jobs_active"),
			TREE_AWAITING_USER_JOBS.as("jobs_awaiting_user"),
			"sessions.updated_at",
			"sessions.reply_at",
			"sessions.owner_read_at",
			"users.display_name",
			"users.username",
		])
		.select((eb) => shareReachesViewer(eb).as("shared"))
		.where("sessions.parent_session_id", "is", null);
	if (filter.scheduleId !== undefined) query = query.where("sessions.schedule_id", "=", filter.scheduleId);
	if (filter.ownerId !== undefined && filter.ownerId !== "") {
		query = query.where("sessions.owner_user_id", "=", filter.ownerId);
	}
	if (filter.ids !== undefined) query = query.where("sessions.id", "in", [...filter.ids]);
	switch (filter.scope) {
		case "mine":
			query = query.where("sessions.owner_user_id", "=", user.userId);
			break;
		case "shared": {
			// The same predicate in WHERE, plus the owner check: `shared` means "someone else's, shared to me".
			query = query.where("sessions.owner_user_id", "!=", user.userId).where(shareReachesViewer);
			break;
		}
		case "visible":
			// The WebUI's only scope: the caller's own roots plus the roots shared with them. No
			// administrator override, so an administrator's list is their own and shared sessions too.
			query = query.where((eb) => eb.or([eb("sessions.owner_user_id", "=", user.userId), shareReachesViewer(eb)]));
			break;
		case "all":
			if (!isAdmin(user)) throw new UserError("administrators only");
			break;
	}
	if (filter.q) {
		// lower() on both sides: SQLite's LIKE is case-insensitive for ASCII only, PostgreSQL's is
		// case-sensitive for everything; ESCAPE keeps % and _ literal. A NULL title (not generated yet)
		// cannot match; coalesce keeps the comparison a boolean instead of SQL NULL either way.
		const pattern = likeContains(filter.q);
		query = query.where(sql<SqlBool>`lower(coalesce(sessions.title, '')) like lower(${pattern}) escape '\\'`);
	}
	if (filter.cursor) {
		query = query.where(descendingKeyset(["sessions.updated_at"], filter.cursor, "sessions.id"));
	}
	return query.orderBy("sessions.updated_at", "desc").orderBy("sessions.id", "desc");
}

/**
 * The item as one viewer sees it. `shared` comes from the share reach the caller resolved: the list query's
 * `EXISTS` for the caller, or the audience the hub computed for a stream subscriber. An owner never has it set.
 * `unread` is the owner's alone: a shared viewer never sees another user's read state, so it is always false
 * there (doc/design/webui.md "Sidebar list").
 */
export function sessionListItem(
	row: SessionItemRow & Partial<Pick<SessionListRow, "reply_at" | "owner_read_at">>,
	viewerUserId: string,
	shared: boolean,
): SessionListItem {
	const isOwner = row.owner_user_id === viewerUserId;
	const unread = isOwner && row.reply_at != null && (row.owner_read_at == null || row.reply_at > row.owner_read_at);
	return {
		id: row.id,
		title: row.title,
		ownerUserId: row.owner_user_id,
		ownerName: row.display_name || row.username,
		scheduleId: row.schedule_id,
		shared: shared && !isOwner,
		state: row.state,
		waitingKind: row.waiting_kind,
		jobs: { active: row.jobs_active, awaitingUser: row.jobs_awaiting_user },
		unread,
		updatedAt: row.updated_at,
	};
}

export interface ShareAudience {
	granteeType: "user" | "user_group";
	granteeId: string;
}

/** The users a share reaches: the user itself, or the current members of the user group. */
export async function shareAudienceUserIds(db: Db, audience: ShareAudience): Promise<string[]> {
	if (audience.granteeType === "user") return [audience.granteeId];
	const rows = await db
		.selectFrom("user_group_members")
		.select("user_id")
		.where("user_group_id", "=", audience.granteeId)
		.execute();
	return rows.map((row) => row.user_id);
}

/** The keyset cursor of the session list: `updated_at desc, id desc`. */
export function sessionListCursor(updatedAt: string, id: string): string {
	return encodeCursor([updatedAt], id);
}
