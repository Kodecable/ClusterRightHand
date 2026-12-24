import {
	AuthRateLimitedResponseSchema,
	CaptchaFailedResponseSchema,
	ErrorResponseSchema,
	HashBusyResponseSchema,
	LoginBodySchema,
	LoginChallengeBodySchema,
	LoginChallengeResponseSchema,
	LoginOptionsResponseSchema,
	LoginRejectedResponseSchema,
	LoginResponseSchema,
	OkResponseSchema,
	PasswordChangeBodySchema,
	WebSessionLifetimeSchema,
} from "@crh/api/schemas";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { userActor } from "../audit/audit.ts";
import { revokeAllApiTokens } from "../auth/api-tokens.ts";
import { type CaptchaChallengeParameters, issueLoginChallenge, verifyLoginChallenge } from "../auth/captcha.ts";
import { HashBusyError } from "../auth/hash-gate.ts";
import { LoginLimiter, loginAttemptKeys, passwordAttemptKeys } from "../auth/login-limiter.ts";
import { hashPassword, needsRehash, verifyPassword } from "../auth/password.ts";
import {
	createWebSessionIfCredentialCurrent,
	renewWebSession,
	revokeUserWebSessions,
	revokeWebSession,
	SESSION_COOKIE,
	webSessionLifetime,
} from "../auth/sessions.ts";
import type { Cluster } from "../cluster/cluster.ts";
import type { TaskGroups } from "../cluster/task-groups.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { SettingsStore } from "../settings/settings.ts";
import type { Db } from "../storage/db.ts";
import {
	findUserByUsername,
	preparePasswordHash,
	rehashPasswordIfCurrent,
	replacePasswordHash,
	toPublicUser,
} from "../users/service.ts";
import { UserError } from "../util/errors.ts";
import { cancelRevokedTokenWaits } from "./api-token-waits.ts";
import { jsonError } from "./context.ts";
import { requireUser } from "./middleware.ts";
import { apiRouter, defineRoute, json } from "./openapi.ts";

const log = getServerLogger("auth");

/** Verified against when the username does not exist, so both cases take the same time. */
const dummyHash = hashPassword("crh-dummy-password");
/** `base64url_nopad(SHA-256(...))` is 43 characters. */
const CAPTCHA_TAG_RE = /^[A-Za-z0-9_-]{43}$/;
const TAGS = ["Auth"];

const loginOptionsRoute = defineRoute({
	method: "get",
	path: "/login-options",
	tags: TAGS,
	summary: "Whether login asks for a proof of work",
	agent: "deny", // the auth flow
	responses: { 200: { description: "The captcha mode", ...json(LoginOptionsResponseSchema) } },
});

const challengeRoute = defineRoute({
	method: "post",
	path: "/login/challenge",
	tags: TAGS,
	summary: "Issue a proof-of-work challenge for one login attempt",
	agent: "deny", // the auth flow
	request: { body: { required: true, ...json(LoginChallengeBodySchema) } },
	responses: {
		200: { description: "The challenge", ...json(LoginChallengeResponseSchema) },
		404: { description: "Captcha is disabled", ...json(ErrorResponseSchema) },
		429: {
			description: "Too many failed attempts from this address or for this username",
			...json(AuthRateLimitedResponseSchema),
		},
	},
});

const loginRoute = defineRoute({
	method: "post",
	path: "/login",
	tags: TAGS,
	summary: "Sign in with a username and password; sets the session cookie",
	agent: "deny", // the auth flow
	request: { body: { required: true, ...json(LoginBodySchema) } },
	responses: {
		200: { description: "The signed-in user", ...json(LoginResponseSchema) },
		401: { description: "Wrong username or password, or a disabled account", ...json(LoginRejectedResponseSchema) },
		403: { description: "The captcha submission did not verify", ...json(CaptchaFailedResponseSchema) },
		413: { description: "The body exceeds the login limit", ...json(ErrorResponseSchema) },
		429: {
			description: "Rate limited, or another login from this address is in progress",
			...json(AuthRateLimitedResponseSchema),
		},
		503: { description: "The password hash gate is full", ...json(HashBusyResponseSchema) },
	},
});

const renewRoute = defineRoute({
	method: "post",
	path: "/renew",
	tags: TAGS,
	summary: "Extend a WebUI session with at most three days left and update its cookie",
	agent: "deny", // browser session only
	responses: {
		200: { description: "The current session lifetime", ...json(WebSessionLifetimeSchema) },
		401: { description: "No active WebUI session", ...json(ErrorResponseSchema) },
	},
});

export interface AuthRoutesOptions {
	limiter?: LoginLimiter;
	/** The client address used for rate limiting and the captcha scope; tests run without a socket. */
	clientAddress?: (c: Context) => string | undefined;
	/** With taskGroups, rejects the waiting work of tokens a password change revokes; tests may omit them. */
	cluster?: Cluster;
	taskGroups?: TaskGroups;
	/** Captcha fallback for tests; production passes `settings`. */
	captcha?: "cap" | "none";
	/** Runtime settings; when given their captcha mode is read per request and takes precedence. */
	settings?: SettingsStore;
	/** Lowers the proof-of-work cost for the "cap" tests; production keeps capjs-core's defaults. */
	captchaChallenge?: CaptchaChallengeParameters;
	/**
	 * Ends the user's open SSE streams whose WebUI session no longer exists (logout, password change). The
	 * app wires it to SessionStreams and the session-list hub; the 15 s ping check is the fallback.
	 */
	revalidateWebSessions?: (userId: string) => Promise<void> | void;
	/** Omit the Secure flag on WebUI session cookies on non-loopback hosts (listen.insecure_cookies). */
	insecureCookies?: boolean;
}

/** A rejection that keeps the API's usual JSON error shape and any status-specific headers. */
function rejected(
	c: Context,
	status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503,
	message: string,
	options: { code?: string; headers?: Record<string, string> } = {},
): HTTPException {
	return new HTTPException(status, { res: jsonError(c, status, message, options) });
}

export function authRoutes(db: Db, options: AuthRoutesOptions = {}) {
	const limiter = options.limiter ?? new LoginLimiter();
	// Read at use time: System settings takes effect without a restart.
	const captchaMode = () => options.settings?.current().auth.captcha ?? options.captcha ?? "cap";
	const insecureCookies = options.insecureCookies === true;
	const app = apiRouter();

	const logoutRoute = defineRoute({
		method: "post",
		path: "/logout",
		tags: TAGS,
		summary: "Sign out: revoke this WebUI session and clear the cookie",
		agent: "deny", // the auth flow
		middleware: [requireUser(db)],
		responses: { 200: { description: "Signed out", ...json(OkResponseSchema) } },
	});

	const passwordRoute = defineRoute({
		method: "post",
		path: "/password",
		tags: TAGS,
		summary: "Change the caller's password; other sessions are signed out",
		agent: "deny", // passwords
		middleware: [requireUser(db)],
		request: { body: { required: true, ...json(PasswordChangeBodySchema) } },
		responses: {
			200: { description: "The password changed", ...json(OkResponseSchema) },
			403: { description: "The current password is wrong", ...json(ErrorResponseSchema) },
			429: {
				description: "Rate limited, or another password change for this account is in progress",
				...json(AuthRateLimitedResponseSchema),
			},
			503: { description: "The password hash gate is full", ...json(HashBusyResponseSchema) },
		},
	});

	app.openapi(loginOptionsRoute, (c) => c.json({ captcha: captchaMode() }, 200));

	app.openapi(challengeRoute, async (c) => {
		if (captchaMode() === "none") throw new HTTPException(404, { message: "captcha is disabled" });
		const body = c.req.valid("json");
		const username = body.username;
		const tag = body.tag;
		if (!CAPTCHA_TAG_RE.test(tag)) throw new UserError("tag must be a 43-character base64url string");
		const address = options.clientAddress?.(c);
		// The login would be rate-limited before it reads the password; do not let the client burn CPU first.
		if (limiter.isBlocked(loginAttemptKeys(address, username).all)) {
			throw rejected(c, 429, "too many failed attempts, try again later", { code: "rate_limited" });
		}
		return c.json(
			await issueLoginChallenge({
				address,
				username,
				tag,
				parameters: options.captchaChallenge,
			}),
			200,
		);
	});

	app.openapi(loginRoute, async (c) => {
		const body = c.req.valid("json");
		const username = body.username;
		const password = body.password;
		const address = options.clientAddress?.(c);

		// The PoW is checked before the limiter and before Argon2id: a failure here is not a login attempt.
		if (captchaMode() === "cap") {
			const cap = body.cap;
			if (cap === undefined || cap === null) {
				log.warn("login rejected for {username} (clientIp={clientIp}, reason=captcha_required)", {
					username,
					clientIp: address ?? "unknown",
				});
				throw rejected(c, 400, "captcha is required", { code: "captcha_required" });
			}
			const submission: Record<string, unknown> =
				typeof cap === "object" && !Array.isArray(cap) ? (cap as Record<string, unknown>) : {};
			const result = await verifyLoginChallenge({
				address,
				username,
				password,
				token: submission.token,
				solutions: submission.solutions,
			});
			if (!result.success) {
				log.warn("login rejected for {username} (clientIp={clientIp}, reason=captcha_failed: {detail})", {
					username,
					clientIp: address ?? "unknown",
					detail: result.reason,
				});
				throw new HTTPException(403, {
					res: c.json({ error: "captcha check failed", code: "captcha_failed", reason: result.reason }, 403),
				});
			}
		}

		// Without a known client address only the address+username key applies; a shared "unknown" key would let
		// anyone lock every account out.
		const keys = loginAttemptKeys(address, username);
		// Check-and-increment as one synchronous step: a burst of concurrent requests cannot all pass it. This
		// attempt is counted as a failure up front; a success gives its own reservation back below.
		// The in-flight check comes first so a request turned away here is not counted as a failure.
		if (address !== undefined && !limiter.beginVerify(address)) {
			log.warn("login rejected for {username} (clientIp={clientIp}, reason=login_in_progress)", {
				username,
				clientIp: address,
			});
			throw rejected(c, 429, "a login from this address is already in progress", { code: "login_in_progress" });
		}
		if (!limiter.reserve(keys.all)) {
			if (address !== undefined) limiter.endVerify(address);
			log.warn("login rejected for {username} (clientIp={clientIp}, reason=rate_limited)", {
				username,
				clientIp: address ?? "unknown",
			});
			throw rejected(c, 429, "too many failed attempts, try again later", { code: "rate_limited" });
		}

		try {
			const user = await findUserByUsername(db, username);
			const failed = (reason: string) => {
				log.warn("login failed for {username} (clientIp={clientIp}, reason={reason})", {
					username,
					clientIp: address ?? "unknown",
					reason,
				});
				void c.get("audit").record({
					actor: { type: "system", id: "auth", onBehalfOfUserId: user?.id ?? null },
					action: "auth.login_failed",
					target: user ? { type: "user", id: user.id } : undefined,
					detail: { username, reason, address },
				});
			};
			let ok: boolean;
			try {
				ok = await verifyPassword(password, user?.password_hash ?? (await dummyHash), "login");
			} catch (err) {
				// A full hash queue is the server's state, not a guess: give the reservation back (503 follows).
				if (err instanceof HashBusyError) for (const key of keys.all) limiter.refund(key);
				throw err;
			}
			if (!user?.password_hash || !ok || user.status !== "active") {
				failed(!user ? "unknown_user" : !user.password_hash ? "no_password" : !ok ? "wrong_password" : "disabled");
				throw new HTTPException(401, { message: "invalid username or password" });
			}
			// The password just verified, so the rehash stores it without the policy check a new password gets.
			// Both the rehash and the session insert are conditional on the verified hash: a reset that lands
			// in this window wins, and this login fails instead of issuing a session for the old password.
			const verifiedHash = user.password_hash;
			let credentialHash = verifiedHash;
			if (needsRehash(verifiedHash)) {
				const rehashed = await rehashPasswordIfCurrent(db, user.id, verifiedHash, password);
				if (rehashed === undefined) {
					failed("credential_changed");
					throw new HTTPException(401, { message: "invalid username or password" });
				}
				credentialHash = rehashed;
			}
			const session = await createWebSessionIfCredentialCurrent(db, user.id, credentialHash, {
				ip: address ?? null,
				userAgent: c.req.header("user-agent"),
			});
			if (session === undefined) {
				failed("credential_changed");
				throw new HTTPException(401, { message: "invalid username or password" });
			}
			// Clear only this address+username pair after the session exists; the address key keeps its
			// failures for other users. The successful attempt was reserved above, so take that one back.
			limiter.clearUser(keys.userKey);
			if (keys.addressKey !== undefined) limiter.refund(keys.addressKey);
			const { token, expiresAt } = session;
			setSessionCookie(c, token, expiresAt, insecureCookies);
			log.info("user {username} ({userId}) signed in (clientIp={clientIp})", {
				username: user.username,
				userId: user.id,
				clientIp: address ?? "unknown",
			});
			void c.get("audit").record({
				actor: { type: "user", id: user.id, onBehalfOfUserId: user.id },
				action: "auth.login",
				target: { type: "user", id: user.id },
				detail: { username: user.username, address },
			});
			const { password_hash: _, ...publicRow } = user;
			return c.json({ user: toPublicUser(publicRow), session: webSessionLifetime(expiresAt.toISOString()) }, 200);
		} finally {
			if (address !== undefined) limiter.endVerify(address);
		}
	});

	app.openapi(renewRoute, async (c) => {
		const token = getCookie(c, SESSION_COOKIE);
		if (!token) throw rejected(c, 401, "not signed in", {});
		const expiresAt = await renewWebSession(db, token);
		if (!expiresAt) throw rejected(c, 401, "not signed in", {});
		setSessionCookie(c, token, new Date(expiresAt), insecureCookies);
		return c.json(webSessionLifetime(expiresAt), 200);
	});

	app.openapi(logoutRoute, async (c) => {
		await revokeWebSession(db, c.get("user").sessionId);
		// The SSE loops keep the cookie they authenticated with; end this session's streams now.
		await options.revalidateWebSessions?.(c.get("user").userId);
		deleteCookie(c, SESSION_COOKIE, { path: "/" });
		void c.get("audit").record({
			actor: userActor(c.get("user")),
			action: "auth.logout",
			target: { type: "user", id: c.get("user").userId },
		});
		return c.json({ ok: true as const }, 200);
	});

	app.openapi(passwordRoute, async (c) => {
		const body = c.req.valid("json");
		const current = body.currentPassword;
		const next = body.newPassword;
		const me = c.get("user");
		const address = options.clientAddress?.(c);
		// The same limiter as login, keyed by account and address: guessing the current password is an
		// online guess too, and a wrong one counts exactly like a failed login (doc/design/webui.md "Login captcha").
		const keys = passwordAttemptKeys(address, me.userId);
		const verifyKey = `password-user:${me.userId}`;
		// One in-flight hash per account; two concurrent changes would both verify and race the write.
		if (!limiter.beginVerify(verifyKey)) {
			log.warn(
				"password change rejected for {username} ({userId}, clientIp={clientIp}, reason=password_change_in_progress)",
				{
					username: me.username,
					userId: me.userId,
					clientIp: address ?? "unknown",
				},
			);
			throw rejected(c, 429, "a password change for this account is already in progress", {
				code: "password_change_in_progress",
			});
		}
		if (!limiter.reserve(keys.all)) {
			limiter.endVerify(verifyKey);
			log.warn("password change rejected for {username} ({userId}, clientIp={clientIp}, reason=rate_limited)", {
				username: me.username,
				userId: me.userId,
				clientIp: address ?? "unknown",
			});
			throw rejected(c, 429, "too many failed attempts, try again later", { code: "rate_limited" });
		}
		try {
			const row = await db.selectFrom("users").select("password_hash").where("id", "=", me.userId).executeTakeFirst();
			const currentHash = row?.password_hash;
			let ok: boolean;
			try {
				ok = currentHash ? await verifyPassword(current, currentHash) : false;
			} catch (err) {
				// A full gate is the server's state, not a guess: give the reservation back (503 follows).
				if (err instanceof HashBusyError) for (const key of keys.all) limiter.refund(key);
				throw err;
			}
			if (!ok || !currentHash) {
				log.warn(
					"password change failed for {username} ({userId}, clientIp={clientIp}, reason=wrong_current_password)",
					{
						username: me.username,
						userId: me.userId,
						clientIp: address ?? "unknown",
					},
				);
				throw new HTTPException(403, { message: "current password is wrong" });
			}
			const nextHash = await preparePasswordHash(next);
			const changed = await db.transaction().execute(async (trx) => {
				// Only while the verified hash is still current: an administrator's reset that lands first wins.
				if (!(await replacePasswordHash(trx, me.userId, nextHash, currentHash))) return false;
				// Sign out every other session; keep this one, in the same transaction as the password write.
				await revokeUserWebSessions(trx, me.userId, { except: me.sessionId });
				return true;
			});
			if (!changed) {
				log.warn("password change rejected for {username} ({userId}, clientIp={clientIp}, reason=password_changed)", {
					username: me.username,
					userId: me.userId,
					clientIp: address ?? "unknown",
				});
				throw rejected(c, 409, "the password changed during this request; try again", {
					code: "password_changed",
				});
			}
			// The password was right and the write committed: this is not a failed attempt.
			limiter.clearUser(keys.userKey);
			if (keys.addressKey !== undefined) limiter.refund(keys.addressKey);
			// Every other open stream now holds a session that no longer exists; this one stays open.
			await options.revalidateWebSessions?.(me.userId);
			// Web sessions and API tokens are separate: a password change leaves tokens usable unless asked.
			const revokeApiTokens = body.revokeApiTokens === true;
			const revokedApiTokens = revokeApiTokens ? await revokeAllApiTokens(db, me.userId) : [];
			await cancelRevokedTokenWaits(db, options.cluster, options.taskGroups, revokedApiTokens, me.userId);
			void c.get("audit").record({
				actor: userActor(me),
				action: "auth.password_changed",
				target: { type: "user", id: me.userId },
				detail: { revoke_api_tokens: revokeApiTokens, revoked_api_tokens: revokedApiTokens.length },
			});
			return c.json({ ok: true as const }, 200);
		} finally {
			limiter.endVerify(verifyKey);
		}
	});

	return app;
}

function setSessionCookie(c: Context, token: string, expires: Date, insecureCookies: boolean): void {
	setCookie(c, SESSION_COOKIE, token, {
		path: "/",
		httpOnly: true,
		sameSite: "Strict",
		secure: !insecureCookies && !isLoopbackHost(c.req.header("host")),
		expires,
	});
}

function isLoopbackHost(host: string | undefined): boolean {
	if (!host) return false;
	const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0];
	return name === "localhost" || name === "::1" || /^127\.\d+\.\d+\.\d+$/.test(name ?? "");
}
