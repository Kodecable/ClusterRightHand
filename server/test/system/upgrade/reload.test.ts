import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../../e2e/harness.ts";
import { buildCrha, podmanAvailable, startCrhs, UpgradeNode } from "./harness.ts";

const VERSION = "1.3.0";
const SERVICES = [
	{ unit: "crha.service", config: "/etc/crha/crha.toml" },
	{ unit: "crha-privileged.service", config: "/etc/crha/privileged.toml" },
];

/** Installs a FIFO at the config path and holds its reader open until the test releases it. */
async function pauseConfigRead(node: UpgradeNode, config: string, saved: string, round: number) {
	const fifo = `${config}.round-${round}`;
	const readerOpened = `${fifo}.opened`;
	const release = `${fifo}.release`;
	await node.execOk(["mkfifo", fifo, release]);
	await node.execOk(["chown", `--reference=${saved}`, fifo]);
	await node.execOk(["chmod", `--reference=${saved}`, fifo]);
	await node.execOk(["ln", fifo, `${fifo}.link`]);
	await node.execOk(["mv", "-f", `${fifo}.link`, config]);
	// Opening the writer confirms that crha opened this FIFO. Replacing the config path
	// after that point leaves the current read blocked on the original FIFO.
	const writer = node.exec([
		"timeout",
		"40",
		"sh",
		"-ec",
		'exec 3>"$1"; touch "$2"; read -r go <"$3"; cat "$4" >&3',
		"reload-writer",
		fifo,
		readerOpened,
		release,
		saved,
	]);
	return {
		opened: async () => (await node.exec(["test", "-e", readerOpened])).code === 0,
		release: async () => {
			await node.execOk(["timeout", "5", "sh", "-ec", 'echo go >"$1"', "reload-release", release]);
			const result = await writer;
			expect(result.code, result.stderr).toBe(0);
		},
	};
}

describe.skipIf(!podmanAvailable)("crha reload under systemd", () => {
	let tmp = "";
	let binary = "";
	const cleanup: (() => Promise<void>)[] = [];

	beforeAll(async () => {
		tmp = await mkdtemp(join(tmpdir(), "crh-reload-system-"));
		binary = await buildCrha(tmp, VERSION);
	}, 120_000);

	afterEach(async () => {
		for (const fn of cleanup.splice(0).reverse()) await fn();
	});

	afterAll(async () => {
		if (tmp) await rm(tmp, { recursive: true, force: true });
	});

	it.each([
		{ name: "two systemctl requests", externalFirst: false, externalSecond: false },
		{ name: "a direct SIGHUP followed by systemctl reload", externalFirst: true, externalSecond: false },
		{ name: "systemctl reload followed by a burst of direct signals", externalFirst: false, externalSecond: true },
	])(
		"completes both reload rounds for $name",
		async ({ externalFirst, externalSecond }) => {
			const crhs = await startCrhs(await mkdtemp(join(tmp, "crhs-")), VERSION);
			cleanup.push(() => crhs.destroy());
			const node = await UpgradeNode.create(crhs, binary, "forward");
			cleanup.push(() => node.destroy());

			for (const { unit, config } of SERVICES) {
				try {
					const show = async (property: string) =>
						(await node.execOk(["systemctl", "show", "--value", "-p", property, unit])).trim();
					const pid = await show("MainPID");
					const completed = async () => {
						const journal = await node.execOk(["journalctl", "-u", unit, "--no-pager", "-o", "cat"]);
						return journal.split("\n").filter((line) => /^configuration reloaded(?: |$)/.test(line)).length;
					};
					const jobIs = async (state: "waiting" | "running") => {
						const jobs = await node.execOk(["systemctl", "list-jobs", "--no-legend", "--no-pager"]);
						return jobs
							.split("\n")
							.some((line) => line.trim().split(/\s+/).slice(1).join(" ") === `${unit} reload ${state}`);
					};
					expect(await show("Type")).toBe("notify-reload");
					const before = await completed();
					const saved = `${config}.saved`;
					await node.execOk(["mv", config, saved]);
					const first = await pauseConfigRead(node, config, saved, 1);
					const requests = [];
					let returned = 0;
					const reload = async () => {
						const result = await node.exec(["timeout", "40", "systemctl", "reload", unit]);
						returned++;
						return result;
					};
					if (externalFirst) await node.execOk(["kill", "-HUP", pid]);
					else requests.push(reload());
					await waitFor(
						`${unit} waiting on the first config read`,
						async () => (await first.opened()) && (await show("SubState")) === "reload-notify",
						10_000,
						50,
					);

					if (externalSecond) {
						// Stop the process during the burst so Linux coalesces the pending signals
						// deterministically while the first config read is still held open.
						await node.execOk(["kill", "-STOP", pid]);
						try {
							await waitFor(
								`${unit} stopped for the SIGHUP burst`,
								async () => /^State:\s+T\b/m.test(await node.execOk(["cat", `/proc/${pid}/status`])),
								5_000,
								50,
							);
							await node.execOk(["sh", "-ec", 'for i in $(seq 25); do kill -HUP "$1"; done', "reload-burst", pid]);
						} finally {
							await node.execOk(["kill", "-CONT", pid]);
						}
					} else {
						requests.push(reload());
						await waitFor(`${unit} has a waiting reload job`, () => jobIs("waiting"), 10_000, 50);
					}

					const second = await pauseConfigRead(node, config, saved, 2);
					await first.release();
					await waitFor(
						`${unit} waiting on the second config read`,
						async () => (await second.opened()) && (await show("SubState")) === "reload-notify",
						10_000,
						50,
					);
					if (externalSecond) {
						// The direct signal's follow-up is still blocked when systemctl returns.
						await waitFor(`${unit} systemctl returns during the direct reload`, () => returned === 1, 5_000, 50);
					} else {
						expect(await jobIs("running")).toBe(true);
						expect(returned).toBe(0);
					}
					await node.execOk(["ln", saved, `${config}.restored`]);
					await node.execOk(["mv", "-f", `${config}.restored`, config]);
					await second.release();
					for (const result of await Promise.all(requests)) {
						expect(result.code, result.stderr).toBe(0);
					}
					await waitFor(
						`${unit} finishes both reload rounds`,
						async () => (await completed()) === before + 2 && (await show("SubState")) === "running",
						10_000,
						50,
					);
					expect(await show("ReloadResult")).toBe("success");
					expect(await show("MainPID")).toBe(pid);
				} catch (err) {
					throw new Error(`${unit}: ${(err as Error).message}\n${await node.diagnostics()}`);
				}
			}
		},
		120_000,
	);
});
