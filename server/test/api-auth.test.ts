import { argon2Sync } from "node:crypto";
import { LOGIN_USERNAME_MAX_CHARS } from "@crh/api/schemas";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.ts";
import { LoginLimiter } from "../src/auth/login-limiter.ts";
import { createWebSession, SESSION_TTL_MS } from "../src/auth/sessions.ts";
import type { Db } from "../src/storage/db.ts";
import { defaultOrgId } from "../src/storage/org.ts";
import { createUser } from "../src/users/service.ts";
import { newId } from "../src/util/id.ts";
import { type App, call, login, makeApp, sessionCookie } from "./helpers/api.ts";
import { describeBackends, openTestDb } from "./helpers/db.ts";

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

describeBackends("api auth", (backend) => {
	let db: Db;
	let app: App;
	let adminCookie: string;
	let memberCookie: string;

	beforeAll(async () => {
		db = await openTestDb(backend);
		// This file makes many deliberate failures from one address (wrong passwords, CSRF probes). Keep the
		// shared app out of the limiter's way; the rate-limit suite below uses its own small limiters.
		app = makeApp(db, new LoginLimiter(1000, 15 * 60 * 1000));
		await createUser(db, { username: "root", kind: "admin", password: "root-password" });
		await createUser(db, { username: "alice", kind: "member", password: "alice-password" });
		await createUser(db, { username: "nopass", kind: "member" });
		adminCookie = await login(app, "root", "root-password");
		memberCookie = await login(app, "Alice", "alice-password"); // username is case-insensitive
	});
	afterAll(async () => {
		await db.destroy();
	});

	describe("login", () => {
		it("sets an HttpOnly SameSite=Strict cookie, without Secure on localhost", async () => {
			const res = await call(app, "/api/auth/login", { body: { username: "alice", password: "alice-password" } });
			expect(res.status).toBe(200);
			const body = (await res.json()) as { user: Record<string, unknown> };
			expect(body.user.username).toBe("alice");
			expect(body.user).not.toHaveProperty("password_hash");
			expect(JSON.stringify(body)).not.toContain("argon2");
			const setCookie = res.headers.get("set-cookie") ?? "";
			expect(setCookie).toMatch(/^crh_session=[A-Za-z0-9_-]{20,};/);
			expect(setCookie).toMatch(/HttpOnly/i);
			expect(setCookie).toMatch(/SameSite=Strict/i);
			expect(setCookie).toMatch(/Path=\//);
			expect(setCookie).toMatch(/Expires=/i);
			expect(setCookie).not.toMatch(/Secure/i);
		});

		it("sets Secure on a non-loopback host", async () => {
			const res = await call(app, "/api/auth/login", {
				body: { username: "alice", password: "alice-password" },
				headers: { host: "crh.example.com" },
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("set-cookie")).toMatch(/Secure/i);
		});

		it("omits Secure on a non-loopback host when insecureCookies is enabled", async () => {
			const insecureApp = createApp(db, { captcha: "none", insecureCookies: true });
			const loginRes = await call(insecureApp, "/api/auth/login", {
				body: { username: "alice", password: "alice-password" },
				headers: { host: "192.168.1.10:8080" },
			});
			expect(loginRes.status).toBe(200);
			const loginCookieHeader = loginRes.headers.get("set-cookie") ?? "";
			expect(loginCookieHeader).toMatch(/HttpOnly/i);
			expect(loginCookieHeader).toMatch(/SameSite=Strict/i);
			expect(loginCookieHeader).not.toMatch(/Secure/i);

			const cookie = sessionCookie(loginRes);
			expect(cookie).toBeDefined();
			const renewRes = await call(insecureApp, "/api/auth/renew", {
				cookie,
				body: {},
				headers: { host: "192.168.1.10:8080" },
			});
			expect(renewRes.status).toBe(200);
			const renewCookieHeader = renewRes.headers.get("set-cookie") ?? "";
			expect(renewCookieHeader).toMatch(/HttpOnly/i);
			expect(renewCookieHeader).toMatch(/SameSite=Strict/i);
			expect(renewCookieHeader).not.toMatch(/Secure/i);
		});

		it("rejects wrong password and unknown user with the same 401 message", async () => {
			const wrong = await call(app, "/api/auth/login", { body: { username: "alice", password: "nope-nope-nope" } });
			const unknown = await call(app, "/api/auth/login", { body: { username: "ghost", password: "whatever-pass" } });
			expect(wrong.status).toBe(401);
			expect(unknown.status).toBe(401);
			expect(await wrong.json()).toEqual(await unknown.json());
			expect(sessionCookie(wrong)).toBeUndefined();
		});

		it("rejects a user without a password", async () => {
			const res = await call(app, "/api/auth/login", { body: { username: "nopass", password: "anything-at-all" } });
			expect(res.status).toBe(401);
		});

		it("bounds the username before the rate limiter sees it", async () => {
			const limiter = new LoginLimiter();
			const bounded = makeApp(db, limiter);
			const long = "a".repeat(LOGIN_USERNAME_MAX_CHARS + 1);
			const res = await call(bounded, "/api/auth/login", { body: { username: long, password: "whatever" } });
			expect(res.status).toBe(400);
			expect(limiter.size).toBe(0);
			// The bound itself is a valid schema value and reaches authentication, not validation.
			const max = await call(bounded, "/api/auth/login", {
				body: { username: "a".repeat(LOGIN_USERNAME_MAX_CHARS), password: "whatever" },
			});
			expect(max.status).toBe(401);
		});

		it("rehashes an accepted password without applying the policy to it", async () => {
			// A hash with parameters other than the current ones, for a password shorter than the minimum: the
			// login already proved the password is right, so only the hash parameters may change.
			const salt = Buffer.alloc(16, 3);
			const key = argon2Sync("argon2id", {
				message: Buffer.from("short", "utf8"),
				nonce: salt,
				parallelism: 1,
				tagLength: 32,
				memory: 4096,
				passes: 1,
			});
			const b64 = (value: Buffer) => value.toString("base64").replace(/=+$/, "");
			const oldHash = `$argon2id$v=19$m=4096,t=1,p=1$${b64(salt)}$${b64(key)}`;
			const id = newId();
			await db
				.insertInto("users")
				.values({
					id,
					org_id: await defaultOrgId(db),
					username: "oldpass",
					display_name: "oldpass",
					email: null,
					kind: "member",
					password_hash: oldHash,
					status: "active",
					created_at: new Date().toISOString(),
				})
				.execute();

			const res = await call(app, "/api/auth/login", { body: { username: "oldpass", password: "short" } });
			expect(res.status).toBe(200);
			const row = await db.selectFrom("users").select("password_hash").where("id", "=", id).executeTakeFirstOrThrow();
			// The test suite hashes with m=1024 KiB, t=1, so a rehashed row carries those parameters.
			expect(row.password_hash).not.toBe(oldHash);
			expect(row.password_hash?.startsWith("$argon2id$v=19$m=1024,t=1,p=1$")).toBe(true);
		});

		it("returns 400 for missing fields, wrong types and malformed bodies", async () => {
			for (const body of [{}, { username: "alice" }, { password: "x" }, { username: 1, password: "x" }, []]) {
				expect((await call(app, "/api/auth/login", { body })).status).toBe(400);
			}
			const bad = await app.request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:8080" },
				body: "{not json",
			});
			expect(bad.status).toBe(400);
		});

		it("rejects a body that does not match the route's schema", async () => {
			const wrongType = await call(app, "/api/auth/login", { body: { username: 5, password: "x" } });
			expect(wrongType.status).toBe(400);
			expect(((await wrongType.json()) as { error: string }).error).toMatch(/^username: /);
			const challenge = await call(app, "/api/auth/login/challenge", { body: { username: "alice", tag: 5 } });
			expect(challenge.status).toBe(400);
			expect(((await challenge.json()) as { error: string }).error).toMatch(/^tag: /);
		});

		it("does not let a disabled user log in", async () => {
			await createUser(db, { username: "dis", kind: "member", password: "dis-password" });
			const patch = await call(app, "/api/users", { cookie: adminCookie });
			const id = ((await patch.json()) as { users: { id: string; username: string }[] }).users.find(
				(u) => u.username === "dis",
			)?.id;
			const res = await call(app, `/api/users/${id}`, {
				method: "PATCH",
				cookie: adminCookie,
				body: { status: "disabled" },
			});
			expect(res.status).toBe(200);
			const attempt = await call(app, "/api/auth/login", { body: { username: "dis", password: "dis-password" } });
			expect(attempt.status).toBe(401);
			expect(sessionCookie(attempt)).toBeUndefined();
		});
	});

	describe("rate limit", () => {
		it("blocks the 4th attempt after three failures, even with the right password", async () => {
			const limited = makeApp(db, new LoginLimiter(3, 60_000));
			for (let i = 0; i < 3; i++) {
				const res = await call(limited, "/api/auth/login", { body: { username: "alice", password: "wrong-wrong" } });
				expect(res.status).toBe(401);
			}
			const res = await call(limited, "/api/auth/login", { body: { username: "alice", password: "alice-password" } });
			expect(res.status).toBe(429);
			expect(sessionCookie(res)).toBeUndefined();
			// The address key blocks other usernames from the same client too.
			const other = await call(limited, "/api/auth/login", { body: { username: "root", password: "root-password" } });
			expect(other.status).toBe(429);
		});

		it("a successful login gives back only its own reservation on the address key", async () => {
			const limited = makeApp(db, new LoginLimiter(4, 60_000));
			for (let i = 0; i < 2; i++) {
				await call(limited, "/api/auth/login", { body: { username: "alice", password: "wrong-wrong" } });
			}
			expect(
				(await call(limited, "/api/auth/login", { body: { username: "alice", password: "alice-password" } })).status,
			).toBe(200);
			// The two earlier failures stay on the address key, so a third failure reaches its limit.
			for (let i = 0; i < 2; i++) {
				expect(
					(await call(limited, "/api/auth/login", { body: { username: "alice", password: "wrong-wrong" } })).status,
				).toBe(401);
			}
			expect(
				(await call(limited, "/api/auth/login", { body: { username: "alice", password: "alice-password" } })).status,
			).toBe(429);
		});
	});

	describe("session", () => {
		it("/api/me is 401 without a cookie and with a garbage cookie", async () => {
			expect((await call(app, "/api/me")).status).toBe(401);
			expect((await call(app, "/api/me", { cookie: "crh_session=garbage" })).status).toBe(401);
			expect((await call(app, "/api/me", { cookie: "other=1" })).status).toBe(401);
		});

		it("/api/me returns the user with the cookie", async () => {
			const res = await call(app, "/api/me", { cookie: memberCookie });
			expect(res.status).toBe(200);
			const body = (await res.json()) as { user: Record<string, unknown> };
			expect(body.user).toMatchObject({ username: "alice", kind: "member", status: "active" });
			expect(body.user).not.toHaveProperty("password_hash");
		});

		it("renews the same session once across concurrent requests and repairs the cookie on retry", async () => {
			const { id } = await db
				.selectFrom("users")
				.select("id")
				.where("username", "=", "alice")
				.executeTakeFirstOrThrow();
			const now = Date.now();
			const { token, expiresAt } = await createWebSession(db, id, {}, new Date(now - 5 * 24 * 60 * 60 * 1000));
			const cookie = `crh_session=${token}`;
			const me = await call(app, "/api/me", { cookie });
			expect(await me.json()).toMatchObject({ session: { expiresAt: expiresAt.toISOString() } });
			const renew = () => call(app, "/api/auth/renew", { cookie, body: {}, headers: { host: "crh.example.com" } });
			const responses = await Promise.all([renew(), renew()]);
			expect(responses.map((response) => response.status)).toEqual([200, 200]);
			const [first, second] = await Promise.all(responses.map((response) => response.json()));
			expect(second).toEqual(first);
			const newExpiry = Date.parse(first.expiresAt);
			expect(newExpiry).toBeGreaterThanOrEqual(now + SESSION_TTL_MS);
			expect(newExpiry).toBeLessThanOrEqual(Date.now() + SESSION_TTL_MS);
			for (const response of [...responses, await renew()]) {
				expect(sessionCookie(response)).toBe(cookie);
				expect(response.headers.get("set-cookie")).toContain(`Expires=${new Date(newExpiry).toUTCString()}`);
				expect(response.headers.get("set-cookie")).toMatch(/HttpOnly; Secure; SameSite=Strict/i);
			}
			expect(await (await call(app, "/api/me", { cookie })).json()).toMatchObject({ session: first });
		});

		it("does not extend fresh sessions or revive expired or logged-out ones", async () => {
			const { id } = await db
				.selectFrom("users")
				.select("id")
				.where("username", "=", "alice")
				.executeTakeFirstOrThrow();
			const fresh = await createWebSession(db, id);
			const cookie = `crh_session=${fresh.token}`;
			const early = await call(app, "/api/auth/renew", { cookie, body: {} });
			expect(early.status).toBe(200);
			expect(await early.json()).toMatchObject({ expiresAt: fresh.expiresAt.toISOString() });
			await call(app, "/api/auth/logout", { cookie, body: {} });
			const expired = await createWebSession(db, id, {}, new Date(Date.now() - SESSION_TTL_MS - 1000));
			for (const token of [fresh.token, expired.token]) {
				const rejected = await call(app, "/api/auth/renew", { cookie: `crh_session=${token}`, body: {} });
				expect(rejected.status).toBe(401);
				expect(sessionCookie(rejected)).toBeUndefined();
			}
		});

		it("unknown /api routes require a session first", async () => {
			expect((await call(app, "/api/nope")).status).toBe(401);
			expect((await call(app, "/api/nope", { cookie: memberCookie })).status).toBe(404);
		});

		it("health is public", async () => {
			expect((await call(app, "/api/health")).status).toBe(200);
		});

		it("logout invalidates the session and clears the cookie", async () => {
			const cookie = await login(app, "alice", "alice-password");
			expect((await call(app, "/api/me", { cookie })).status).toBe(200);
			const out = await call(app, "/api/auth/logout", { method: "POST", cookie, body: {} });
			expect(out.status).toBe(200);
			expect(out.headers.get("set-cookie")).toMatch(/crh_session=;|Max-Age=0/);
			expect((await call(app, "/api/me", { cookie })).status).toBe(401);
			// other sessions are untouched
			expect((await call(app, "/api/me", { cookie: memberCookie })).status).toBe(200);
		});

		it("logout without a session is 401", async () => {
			expect((await call(app, "/api/auth/logout", { method: "POST", body: {} })).status).toBe(401);
		});

		it("an expired session is rejected", async () => {
			const cookie = await login(app, "alice", "alice-password");
			await db
				.updateTable("web_sessions")
				.set({ expires_at: new Date(Date.now() - 1000).toISOString() })
				.execute();
			expect((await call(app, "/api/me", { cookie })).status).toBe(401);
			// restore a usable member/admin session for later tests
			memberCookie = await login(app, "alice", "alice-password");
			adminCookie = await login(app, "root", "root-password");
		});
	});

	describe("csrf guard", () => {
		it("rejects non-JSON content types on state-changing requests", async () => {
			for (const contentType of ["text/plain", "application/x-www-form-urlencoded", undefined]) {
				const headers: Record<string, string> = { host: "localhost:8080" };
				if (contentType) headers["content-type"] = contentType;
				const res = await app.request("/api/auth/login", {
					method: "POST",
					headers,
					body: contentType ? '{"username":"a","password":"b"}' : undefined,
				});
				expect(res.status).toBe(400);
			}
		});

		it("accepts content-type with a charset parameter", async () => {
			const res = await call(app, "/api/auth/login", {
				body: { username: "ghost", password: "x" },
				headers: { "content-type": "application/json; charset=utf-8" },
			});
			expect(res.status).toBe(401);
		});

		it("rejects a cross-origin Origin with 403, even with a valid session", async () => {
			const res = await call(app, "/api/auth/logout", {
				method: "POST",
				cookie: memberCookie,
				body: {},
				headers: { origin: "https://evil.example" },
			});
			expect(res.status).toBe(403);
			expect((await call(app, "/api/me", { cookie: memberCookie })).status).toBe(200);
		});

		it("rejects an unparsable Origin", async () => {
			const res = await call(app, "/api/auth/login", {
				body: { username: "a", password: "b" },
				headers: { origin: "not a url" },
			});
			expect(res.status).toBe(403);
		});

		it("lets a matching Origin through", async () => {
			const res = await call(app, "/api/auth/login", {
				body: { username: "ghost", password: "x" },
				headers: { origin: "http://localhost:8080" },
			});
			expect(res.status).toBe(401); // got past the guard
		});

		it("ignores case and the scheme's default port on either side", async () => {
			const cases: [string, string][] = [
				["https://example.com", "example.com:443"],
				["https://Example.COM", "EXAMPLE.COM:443"],
				["http://example.com", "example.com:80"],
				["https://example.com:443", "example.com"],
				["http://example.com:80", "example.com"],
				["http://example.com:443", "example.com:443"],
			];
			for (const [origin, host] of cases) {
				const res = await call(app, "/api/auth/login", {
					body: { username: "ghost", password: "x" },
					headers: { origin, host },
				});
				expect(res.status, `${origin} vs ${host}`).toBe(401); // got past the guard
			}
		});

		it("rejects a mismatched or wrong-scheme port", async () => {
			const cases: [string, string][] = [
				["https://example.com:8443", "example.com:443"],
				["https://example.com", "example.com:8443"],
				["https://example.com", "example.com:80"],
				["http://example.com:8080", "example.com:80"],
				["http://example.com", "example.com:443"],
			];
			for (const [origin, host] of cases) {
				const res = await call(app, "/api/auth/login", {
					body: { username: "ghost", password: "x" },
					headers: { origin, host },
				});
				expect(res.status, `${origin} vs ${host}`).toBe(403);
			}
		});

		it("does not apply to GET", async () => {
			const res = await call(app, "/api/me", { cookie: memberCookie, headers: { origin: "https://evil.example" } });
			expect(res.status).toBe(200);
		});
	});

	describe("admin only", () => {
		it("member gets 403, admin succeeds", async () => {
			expect((await call(app, "/api/users", { cookie: memberCookie })).status).toBe(403);
			expect(
				(await call(app, "/api/users", { cookie: memberCookie, body: { username: "x1", password: "password-1" } }))
					.status,
			).toBe(403);
			expect((await call(app, "/api/user-groups", { cookie: memberCookie })).status).toBe(403);
			expect((await call(app, "/api/users", { cookie: adminCookie })).status).toBe(200);
			expect((await call(app, "/api/user-groups", { cookie: adminCookie })).status).toBe(200);
		});

		it("anonymous gets 401", async () => {
			expect((await call(app, "/api/users")).status).toBe(401);
			expect((await call(app, "/api/user-groups")).status).toBe(401);
		});
	});

	describe("own password change", () => {
		it("wrong current password is 403, short new password 400, missing fields 400", async () => {
			const cookie = await login(app, "root", "root-password");
			const wrong = await call(app, "/api/auth/password", {
				cookie,
				body: { currentPassword: "bad-bad-bad", newPassword: "new-password-1" },
			});
			expect(wrong.status).toBe(403);
			const short = await call(app, "/api/auth/password", {
				cookie,
				body: { currentPassword: "root-password", newPassword: "short" },
			});
			expect(short.status).toBe(400);
			expect((await call(app, "/api/auth/password", { cookie, body: { newPassword: "new-password-1" } })).status).toBe(
				400,
			);
			expect((await call(app, "/api/auth/password", { body: { currentPassword: "a", newPassword: "b" } })).status).toBe(
				401,
			);
			// password unchanged
			expect(
				(await call(app, "/api/auth/login", { body: { username: "root", password: "root-password" } })).status,
			).toBe(200);
		});

		it("success keeps this session, revokes the others, and swaps the password", async () => {
			await createUser(db, { username: "bob", kind: "member", password: "bob-password-1" });
			const a = await login(app, "bob", "bob-password-1");
			const b = await login(app, "bob", "bob-password-1");
			const res = await call(app, "/api/auth/password", {
				cookie: a,
				body: { currentPassword: "bob-password-1", newPassword: "bob-password-2" },
			});
			expect(res.status).toBe(200);
			expect((await call(app, "/api/me", { cookie: a })).status).toBe(200);
			expect((await call(app, "/api/me", { cookie: b })).status).toBe(401);
			expect(
				(await call(app, "/api/auth/login", { body: { username: "bob", password: "bob-password-1" } })).status,
			).toBe(401);
			expect(
				(await call(app, "/api/auth/login", { body: { username: "bob", password: "bob-password-2" } })).status,
			).toBe(200);
		});
	});
});
