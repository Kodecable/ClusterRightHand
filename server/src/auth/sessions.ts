import { randomBytes } from "node:crypto";
import type { Db } from "../storage/db.ts";
import { isPostgres } from "../storage/dialect.ts";
import { withTransaction } from "../storage/library-rows.ts";
import { newId } from "../util/id.ts";
import { hashToken } from "./token-hash.ts";

export const SESSION_COOKIE = "crh_session";
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_RENEWAL_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** last_seen_at is written at most this often per session. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

/** The audit actor an internal API request acts as: the agent session, on behalf of its owner. */
export interface SessionActorOverride {
	type: string;
	id: string;
}

export interface SessionUser {
	sessionId: string;
	/** The expiry of the browser's session row. In-process callers have no browser session. */
	sessionExpiresAt?: string;
	userId: string;
	username: string;
	kind: "admin" | "member";
	/**
	 * Set only for an in-process `api_request` (doc/design/extensions.md "API requests"): the audit actor is
	 * the agent session on behalf of the owner, not a WebUI user. `sessionId` is then not a web session.
	 */
	actor?: SessionActorOverride;
}

/**
 * Whether a user is an administrator: the one predicate the admin gate and every conditional
 * "administrators may also …" check use, so the two kinds are never compared by hand.
 */
export function isAdmin(user: Pick<SessionUser, "kind">): boolean {
	return user.kind === "admin";
}

export async function createWebSession(
	db: Db,
	userId: string,
	meta: { ip?: string | null; userAgent?: string | null } = {},
	now = new Date(),
): Promise<{ token: string; expiresAt: Date }> {
	const token = randomBytes(32).toString("base64url");
	const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
	await db
		.insertInto("web_sessions")
		.values({
			id: newId(),
			token_hash: hashToken(token),
			user_id: userId,
			created_at: now.toISOString(),
			expires_at: expiresAt.toISOString(),
			last_seen_at: now.toISOString(),
			ip: meta.ip ?? null,
			user_agent: meta.userAgent?.slice(0, 512) ?? null,
		})
		.execute();
	return { token, expiresAt };
}

/**
 * Creates a session only while the password hash the login verified is still the user's current one
 * and the account is active. A password reset or disable that commits first makes this insert affect
 * no row, so a login that was in flight cannot resurrect the old credential.
 *
 * The user row is locked while the session is inserted. PostgreSQL needs `FOR SHARE` because a plain
 * `INSERT … SELECT` reads the old committed row without conflicting with the reset's update; SQLite's
 * `BEGIN IMMEDIATE` transaction already serializes the two. The reset's `UPDATE users` holds the same
 * row, so either the login commits first and the reset deletes its new session, or the reset commits
 * first and this check sees the new hash.
 */
export async function createWebSessionIfCredentialCurrent(
	db: Db,
	userId: string,
	credentialHash: string,
	meta: { ip?: string | null; userAgent?: string | null } = {},
	now = new Date(),
): Promise<{ token: string; expiresAt: Date } | undefined> {
	return withTransaction(db, async (trx) => {
		const select = trx.selectFrom("users").select(["password_hash", "status"]).where("id", "=", userId);
		const current = isPostgres(trx) ? await select.forShare().executeTakeFirst() : await select.executeTakeFirst();
		if (current?.password_hash !== credentialHash || current.status !== "active") return undefined;
		return createWebSession(trx, userId, meta, now);
	});
}

/** Returns the session's user, or undefined if the token is unknown, expired, or the user is disabled. */
export async function resolveWebSession(db: Db, token: string, now = new Date()): Promise<SessionUser | undefined> {
	const row = await db
		.selectFrom("web_sessions as s")
		.innerJoin("users as u", "u.id", "s.user_id")
		.select(["s.id", "s.expires_at", "s.last_seen_at", "u.id as user_id", "u.username", "u.kind", "u.status"])
		.where("s.token_hash", "=", hashToken(token))
		.executeTakeFirst();
	if (row?.status !== "active" || Date.parse(row.expires_at) <= now.getTime()) return undefined;
	if (now.getTime() - Date.parse(row.last_seen_at) > TOUCH_INTERVAL_MS) {
		await db.updateTable("web_sessions").set({ last_seen_at: now.toISOString() }).where("id", "=", row.id).execute();
	}
	return {
		sessionId: row.id,
		sessionExpiresAt: row.expires_at,
		userId: row.user_id,
		username: row.username,
		kind: row.kind,
	};
}

export function webSessionLifetime(expiresAt: string): { expiresAt: string; renewAfter: string } {
	return { expiresAt, renewAfter: new Date(Date.parse(expiresAt) - SESSION_RENEWAL_WINDOW_MS).toISOString() };
}

/** Extend a live session once it enters the renewal window, retaining its token and id. */
export async function renewWebSession(db: Db, token: string, now = new Date()): Promise<string | undefined> {
	const currentTime = now.toISOString();
	const renewalDeadline = new Date(now.getTime() + SESSION_RENEWAL_WINDOW_MS).toISOString();
	const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
	const renewed = await db
		.updateTable("web_sessions")
		.set({ expires_at: expiresAt })
		.where("token_hash", "=", hashToken(token))
		.where("expires_at", ">", currentTime)
		.where("expires_at", "<=", renewalDeadline)
		.where("user_id", "in", db.selectFrom("users").select("id").where("status", "=", "active"))
		.returning("expires_at")
		.executeTakeFirst();
	// A concurrent renewal may have extended the row. Return that expiry so a retry can repair its cookie.
	return renewed?.expires_at ?? (await resolveWebSession(db, token, now))?.sessionExpiresAt;
}

/**
 * Whether a WebUI session is still usable (doc/guide/security.md "Authentication"): the row exists, has not expired,
 * and its user is still active. Open server-sent event streams keep their cookie for the life of the
 * connection, so they re-check this instead of trusting the authentication they started with; logout and a
 * password change delete the row, which is what ends the stream.
 */
export async function webSessionAlive(db: Db, webSessionId: string, now = new Date()): Promise<boolean> {
	const row = await db
		.selectFrom("web_sessions as s")
		.innerJoin("users as u", "u.id", "s.user_id")
		.select(["s.expires_at", "u.status"])
		.where("s.id", "=", webSessionId)
		.executeTakeFirst();
	return row !== undefined && row.status === "active" && Date.parse(row.expires_at) > now.getTime();
}

export async function revokeWebSession(db: Db, sessionId: string): Promise<void> {
	await db.deleteFrom("web_sessions").where("id", "=", sessionId).execute();
}

export async function revokeUserWebSessions(db: Db, userId: string, options: { except?: string } = {}): Promise<void> {
	let query = db.deleteFrom("web_sessions").where("user_id", "=", userId);
	if (options.except) query = query.where("id", "!=", options.except);
	await query.execute();
}

export async function deleteExpiredWebSessions(db: Db, now = new Date()): Promise<void> {
	await db.deleteFrom("web_sessions").where("expires_at", "<=", now.toISOString()).execute();
}
