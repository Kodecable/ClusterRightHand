/**
 * End-to-end tests: real Go `crhu pty` binary against Node `crhs` GuestServer/GuestHub/TerminalService.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateKeyPair } from "@crh/noise";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Audit } from "../../src/audit/audit.ts";
import { Cluster } from "../../src/cluster/cluster.ts";
import type { ServerIdentity } from "../../src/cluster/identity.ts";
import { DEFAULT_SYSTEM_SETTINGS, SettingsStore } from "../../src/settings/settings.ts";
import type { Db } from "../../src/storage/db.ts";
import { GuestHub } from "../../src/terminals/guest-hub.ts";
import { GuestServer } from "../../src/terminals/guest-server.ts";
import { TerminalService } from "../../src/terminals/registry.ts";
import { createUser } from "../../src/users/service.ts";
import { openTestDb } from "../helpers/db.ts";

async function waitFor(label: string, cond: () => boolean, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

describe("Go crhu pty <-> Node crhs e2e", () => {
	let binDir: string;
	let crhuBin: string;

	beforeAll(() => {
		binDir = mkdtempSync(join(tmpdir(), "crhu-e2e-"));
		crhuBin = join(binDir, "crhu");
		execFileSync("go", ["build", "-o", crhuBin, "./cmd/crhu"], {
			cwd: resolve(import.meta.dirname, "../../../client"),
			stdio: "pipe",
		});
	}, 60_000);

	afterAll(() => {
		rmSync(binDir, { recursive: true, force: true });
	});

	let db: Db;
	let audit: Audit;
	let settings: SettingsStore;
	let cluster: Cluster;
	let terminals: TerminalService;
	let guestHub: GuestHub;
	let guestServer: GuestServer;
	let httpServer: Server;
	let baseUrl: string;
	let identity: ServerIdentity;
	let owner: { userId: string; username: string; kind: "admin"; sessionId: string };

	let guestEnabled = true;

	beforeEach(async () => {
		guestEnabled = true;
		db = await openTestDb("sqlite");
		audit = new Audit(db);
		settings = SettingsStore.fromSystemSettings(DEFAULT_SYSTEM_SETTINGS);
		cluster = new Cluster(db, { settings, audit });
		terminals = new TerminalService({ db, cluster, settings, audit, exitedRetentionMs: 200 });
		terminals.start();

		const keyPair = generateKeyPair();
		identity = { keyPair, fingerprint: "e2e-fp" } as ServerIdentity;
		guestHub = new GuestHub({
			sink: terminals,
		});
		terminals.setGuestHub(guestHub, keyPair.publicKey);
		guestServer = new GuestServer({
			identity,
			hub: guestHub,
			isEnabled: () => guestEnabled && terminals.guestEnabled,
		});

		httpServer = createServer();
		httpServer.on("upgrade", (req, socket, head) => {
			if (!guestServer.handleUpgrade(req, socket, head)) socket.destroy();
		});
		await new Promise<void>((resolveListen) => httpServer.listen(0, "127.0.0.1", resolveListen));
		const addr = httpServer.address() as AddressInfo;
		baseUrl = `http://127.0.0.1:${addr.port}`;

		const user = await createUser(db, { username: "e2e-admin", password: "password123", kind: "admin" });
		owner = { userId: user.id, username: user.username, kind: "admin", sessionId: "e2e-sess" };
	});

	afterEach(async () => {
		await terminals.shutdown();
		await guestServer.close();
		guestHub.shutdown();
		await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
		await cluster.close();
		await audit.flush();
		await db.destroy();
	});

	it("runs a fast-exiting command and flushes output + exit code", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const proc = spawn(crhuBin, ["pty", inviteUrl, "--yes", "--", "/bin/sh", "-c", "echo hello-from-crhu"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exitCode = await new Promise<number | null>((resolveExit) => {
			proc.once("exit", (code) => resolveExit(code));
		});
		expect(exitCode).toBe(0);
		await waitFor("exited", () => terminal.state === "exited" || terminals.get(terminal.id) === undefined);
		const snap = terminal.screen ? await terminals.screen(terminal) : null;
		if (snap) {
			expect(snap.text).toContain("hello-from-crhu");
		}
		expect(terminal.exitCode).toBe(0);
	}, 15_000);

	it("accepts invite URL from stdin with '-'", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const proc = spawn(crhuBin, ["pty", "-", "--yes", "--", "true"], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		proc.stdin.end(`${inviteUrl}\n`);
		const exitCode = await new Promise<number | null>((resolveExit) => {
			proc.once("exit", (code) => resolveExit(code));
		});
		expect(exitCode).toBe(0);
		await waitFor("exited", () => terminal.state === "exited" || terminals.get(terminal.id) === undefined);
	}, 15_000);

	it("streams interactive I/O and closes cleanly on server pty.close", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const proc = spawn(crhuBin, ["pty", inviteUrl, "--yes", "--", "/bin/cat"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		try {
			await waitFor("running with data connection", () => terminal.state === "running" && terminal.connection !== null);
			await terminals.write(terminal, new TextEncoder().encode("ping-guest\n"));
			await waitFor("echoed output", () => terminal.outputReceived >= 10);
			const snap = await terminals.screen(terminal);
			expect(snap.text).toContain("ping-guest");

			await terminals.close(terminal, "manual");
			const exitCode = await new Promise<number | null>((resolveExit) => {
				proc.once("exit", (code) => resolveExit(code));
			});
			expect(exitCode).toBe(0);
		} finally {
			if (proc.exitCode === null) proc.kill("SIGKILL");
		}
	}, 15_000);

	it("detects claim conflict when a second crhu reuses the invite URL", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const proc1 = spawn(crhuBin, ["pty", inviteUrl, "--yes", "--", "/bin/cat"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		try {
			await waitFor("running", () => terminal.state === "running");

			const proc2 = spawn(crhuBin, ["pty", inviteUrl, "--yes", "--", "true"], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			const code2 = await new Promise<number | null>((resolveExit) => {
				proc2.once("exit", (code) => resolveExit(code));
			});
			expect(code2).toBe(3);
			expect(terminal.host.kind === "guest" && terminal.host.claimConflict).toBe(true);
		} finally {
			await terminals.close(terminal, "manual");
			if (proc1.exitCode === null) proc1.kill("SIGKILL");
		}
	}, 15_000);

	it("exits with code 2 and sends guest.decline(no_tty) when no /dev/tty and no --yes", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		// detached: true starts a new session without a controlling terminal, so /dev/tty open fails.
		const proc = spawn(crhuBin, ["pty", inviteUrl, "--", "true"], {
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exitCode = await new Promise<number | null>((resolveExit) => {
			proc.once("exit", (code) => resolveExit(code));
		});
		expect(exitCode).toBe(2);
		await waitFor("terminal closed by decline", () => terminals.get(terminal.id) === undefined);
	}, 15_000);

	it("exits with code 3 when crhs restarts and forgets the guest session", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const proc = spawn(crhuBin, ["pty", inviteUrl, "--yes", "--", "/bin/cat"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		try {
			await waitFor("running", () => terminal.state === "running");
			// Simulate crhs restart: clear hub state and drop the control connection.
			guestHub.shutdown();
			const exitCode = await new Promise<number | null>((resolveExit) => {
				proc.once("exit", (code) => resolveExit(code));
			});
			expect(exitCode).toBe(3);
		} finally {
			if (proc.exitCode === null) proc.kill("SIGKILL");
		}
	}, 15_000);

	it("exits immediately with code 3 when guest_enabled is turned off before challenge", async () => {
		const { inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		// Disable guest terminals before crhu connects; server rejects with guest_disabled before sending challenge.
		guestEnabled = false;
		terminals.closeAllGuests("disabled");

		const started = Date.now();
		const proc = spawn(crhuBin, ["pty", inviteUrl, "--yes", "--", "true"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exitCode = await new Promise<number | null>((resolveExit) => {
			proc.once("exit", (code) => resolveExit(code));
		});
		expect(exitCode).toBe(3);
		// Must fail fast, not retry forever.
		expect(Date.now() - started).toBeLessThan(3000);
	}, 10_000);

	it("notifies crhs immediately on local SIGTERM instead of waiting for disconnect grace", async () => {
		const { terminal, inviteUrl } = await terminals.openGuestForPerson({ user: owner, fallbackOrigin: baseUrl });
		const proc = spawn(crhuBin, ["pty", inviteUrl, "--yes", "--", "/bin/cat"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		try {
			await waitFor("running", () => terminal.state === "running");
			proc.kill("SIGTERM");
			const exitCode = await new Promise<number | null>((resolveExit) => {
				proc.once("exit", (code) => resolveExit(code));
			});
			expect(exitCode).toBe(143);
			// Server should transition to exited immediately (well under the 5m disconnect grace).
			await waitFor("exited on SIGTERM", () => terminal.state === "exited");
			expect(terminal.exitCode).toBe(143);
		} finally {
			if (proc.exitCode === null) proc.kill("SIGKILL");
		}
	}, 15_000);
});
