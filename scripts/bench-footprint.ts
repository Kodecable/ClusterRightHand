#!/usr/bin/env node
// Measures crhs and crha CPU% and RSS across adaptive closed-loop windows,
// supporting configurable active/idle node counts and matrix scans.
//
// Core pinning via `taskset`:
//   - crhs: dedicated single core (`--crhs-core`, default 0)
//   - each active crha: dedicated single core
//   - idle crha nodes: spread round-robin across remaining cores (leaving spare cores for driver when possible)
//
// For each (active, idle) point, the final result is the arithmetic mean across the last `--avg-last` windows
// of: global scale, crhs CPU (median/max), crhs RSS (median/max), crha CPU (median/max), crha RSS (median/max).
//
// Plain Node TypeScript, no external dependencies:
//   node scripts/bench-footprint.ts --help
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LISTENING_MARKER = "crhs listening";
const VALID_METRICS_INTERVALS = new Set([15, 20, 30, 60]);
const PTY_ROWS = 30;
const PTY_COLS = 100;
const PTY_TICKS_PER_SEC = 10;
const TASK_WAIT_MS = 15_000;
const SESSION_IDLE_TIMEOUT_MS = 25_000;
const WINDOW_DRAIN_TIMEOUT_MS = 15_000;
const FILE_READ_LINES = 200;

interface ProcSample {
	cpuPct: number;
	rssMiB: number;
	hwmMiB: number;
}

interface SummaryStats {
	samples: number;
	cpuPct: { median: number; mean: number; p95: number; max: number };
	rssMiB: { median: number; mean: number; p95: number; max: number; hwmMax: number };
}

interface WindowReport {
	window: number;
	scale: number;
	targets: { batches: number; filePairs: number; agentTurns: number };
	completed: { batches: number; filePairs: number; agentTurns: number; polls: number; ptyKiB: number; errors: number };
	completionRatio: number;
	crhs: SummaryStats;
	crhaActive: SummaryStats;
	crhaIdle: SummaryStats;
}

interface PointAvg {
	activeNodes: number;
	idleNodes: number;
	scaleAvg: number;
	crhsCpuMed: number;
	crhsCpuMax: number;
	crhsRssMed: number;
	crhsRssMax: number;
	crhaActiveCpuMed: number;
	crhaActiveCpuMax: number;
	crhaActiveRssMed: number;
	crhaActiveRssMax: number;
	crhaIdleCpuMed: number;
	crhaIdleCpuMax: number;
	crhaIdleRssMed: number;
	crhaIdleRssMax: number;
	errorsTotal: number;
	windows: WindowReport[];
}

interface RunConfig {
	crhsMjs: string;
	crhaBin: string;
	crhsCore: number;
	activeNodes: number;
	idleNodes: number;
	windowCount: number;
	windowSec: number;
	avgLastN: number;
	initScale: number;
	minScale: number;
	scaleUp: number;
	scaleDownMargin: number;
	sampleMs: number;
	metricsIntervalSec: number;
	targetBatchesPerSec: number;
	batchConcurrency: number;
	execCmd: string;
	targetFileRwPerNodeSec: number;
	fileSizeKiB: number;
	targetAgentTurnsPerSec: number;
	agentToolsPerTurn: number;
	sessionPoolSize: number;
	ptyKiBPerSec: number;
	pollPerSec: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

function printHelp(): void {
	console.log(`Usage: node scripts/bench-footprint.ts [options]

Mode:
  --matrix                   Run active-list x idle-list matrix scan
  --active-list <csv>        Active node counts for --matrix (default: 2,4,6)
  --idle-list <csv>          Idle node counts for --matrix (default: 4,8,16)
  --active-nodes <n>         Active node count in single-point mode (default: 4)
  --idle-nodes <n>           Idle node count in single-point mode (default: 0)

Windows & closed-loop scaling:
  --windows <n>              Number of windows per point (default: 6)
  --window-sec <sec>         Seconds per window (default: 10)
  --avg-last <n>             Last N windows averaged for each point (default: 3)
  --init-scale <f>           Initial global scale in [min-scale, 1] (default: 0.25)
  --min-scale <f>            Lower bound for global scale (default: 0.05)
  --scale-up <f>             Multiplier when a window completes 100% (default: 1.35)
  --scale-down-margin <f>    Safety factor applied to completion ratio on backpressure (default: 0.9)
  --sample-ms <ms>           /proc sampling interval in ms (default: 500)

Workload targets (at scale = 1.0):
  --target-batches <n>       Active-group exec batches/sec (default: 64; 0 disables)
  --batch-concurrency <n>    Max in-flight batch requests (default: 16)
  --exec-cmd <cmd>           Shell command run by exec tasks (default: "echo ok")
  --target-file-rw <n>       File write+read pairs per active node/sec in /tmp (default: 4; 0 disables)
  --file-size-kib <kib>      Payload size for each file write in KiB (default: 1024)
  --target-agent-turns <n>   Multi-tool agent turns/sec (default: 4; 0 disables)
  --agent-tools <n>          Tool calls per agent turn (default: 16)
  --session-pool <n>         Concurrent agent sessions (default: 8)
  --pty-kib-sec <kib>        Fixed PTY output rate per active node in KiB/s (default: 16; 0 disables)
  --poll-per-sec <n>         Fixed metrics poll requests per active node/sec (default: 1; 0 disables)
  --metrics-interval <sec>   crhs host metrics interval: 15, 20, 30, or 60 (default: 15)

Binaries, CPU affinity & output:
  --crhs-core <n>            CPU core for crhs (default: 0)
  --crhs <path>              Path to bundled crhs.mjs (default: dist/crhs/crhs.mjs)
  --crha <path>              Path to prebuilt crha binary (default: built from client/)
  --build                    Force rebuilding dist/crhs/crhs.mjs before running
  --json <path>              Write full JSON results to path
  --help                     Show this help`);
}

function getClkTck(): number {
	try {
		const n = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
		return Number.isFinite(n) && n > 0 ? n : 100;
	} catch {
		return 100;
	}
}

async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const srv = createNetServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close((err) => (err ? reject(err) : resolvePort(port)));
		});
	});
}

function runSync(cmd: string, args: string[], cwd = ROOT, input?: string, env?: NodeJS.ProcessEnv): string {
	return execFileSync(cmd, args, {
		cwd,
		input,
		env: env ?? process.env,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});
}

function spawnPinned(core: number, cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
	const child = spawn("taskset", ["-c", String(core), cmd, ...args], {
		cwd: opts.cwd ?? ROOT,
		env: opts.env ?? process.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	let err = "";
	child.stdout?.setEncoding("utf8").on("data", (d: string) => {
		out += d;
		if (out.length > 64_000) out = out.slice(-32_000);
	});
	child.stderr?.setEncoding("utf8").on("data", (d: string) => {
		err += d;
		if (err.length > 64_000) err = err.slice(-32_000);
	});
	return { child, output: () => `${out}\n${err}`.trim() };
}

function waitForListening(proc: ReturnType<typeof spawnPinned>, timeoutMs = 60_000): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		let settled = false;
		const finish = (err?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolvePromise();
		};
		const timer = setTimeout(() => finish(new Error(`crhs startup timed out:\n${proc.output()}`)), timeoutMs);
		proc.child.stdout?.on("data", () => {
			if (proc.output().includes(LISTENING_MARKER)) finish();
		});
		proc.child.once("exit", (code, sig) => {
			finish(new Error(`crhs exited early (${code ?? sig}):\n${proc.output()}`));
		});
	});
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const done = new Promise<void>((r) => child.once("exit", () => r()));
	child.kill("SIGTERM");
	const timedOut = await Promise.race([done.then(() => false), sleep(8_000).then(() => true)]);
	if (timedOut && child.exitCode === null) {
		child.kill("SIGKILL");
		await done;
	}
}

async function waitFor<T>(
	what: string,
	fn: () => Promise<T | undefined | false>,
	timeoutMs = 30_000,
	intervalMs = 100,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = await fn().catch(() => undefined);
		if (v) return v;
		await sleep(intervalMs);
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function readProcMetrics(pid: number): Promise<{ cpuTicks: number; rssKiB: number; hwmKiB: number } | undefined> {
	try {
		const [statRaw, statusRaw] = await Promise.all([
			readFile(`/proc/${pid}/stat`, "utf8"),
			readFile(`/proc/${pid}/status`, "utf8"),
		]);
		const rparen = statRaw.lastIndexOf(")");
		if (rparen < 0) return undefined;
		const fields = statRaw
			.slice(rparen + 2)
			.trim()
			.split(/\s+/);
		const utime = Number(fields[11]);
		const stime = Number(fields[12]);
		const rssMatch = statusRaw.match(/^VmRSS:\s+(\d+)\s+kB$/m);
		const hwmMatch = statusRaw.match(/^VmHWM:\s+(\d+)\s+kB$/m);
		if (!Number.isFinite(utime) || !Number.isFinite(stime) || !rssMatch) return undefined;
		const rssKiB = Number(rssMatch[1]);
		const hwmKiB = hwmMatch ? Number(hwmMatch[1]) : rssKiB;
		return { cpuTicks: utime + stime, rssKiB, hwmKiB };
	} catch {
		return undefined;
	}
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx] ?? 0;
}

function summarize(samples: ProcSample[]): SummaryStats {
	const cpusSorted = samples.map((s) => s.cpuPct).sort((a, b) => a - b);
	const rssSorted = samples.map((s) => s.rssMiB).sort((a, b) => a - b);
	const hwmMax = samples.reduce((m, s) => Math.max(m, s.hwmMiB), 0);
	return {
		samples: samples.length,
		cpuPct: {
			median: percentile(cpusSorted, 50),
			mean: avg(cpusSorted),
			p95: percentile(cpusSorted, 95),
			max: cpusSorted.at(-1) ?? 0,
		},
		rssMiB: {
			median: percentile(rssSorted, 50),
			mean: avg(rssSorted),
			p95: percentile(rssSorted, 95),
			max: rssSorted.at(-1) ?? 0,
			hwmMax,
		},
	};
}

function allocateCores(availCpus: number, crhsCore: number, activeNodes: number) {
	if (!Number.isInteger(crhsCore) || crhsCore < 0 || crhsCore >= availCpus) {
		throw new Error(`--crhs-core ${crhsCore} out of range for host with ${availCpus} CPUs`);
	}
	const others = Array.from({ length: availCpus }, (_, i) => i).filter((c) => c !== crhsCore);
	if (others.length < activeNodes + 1) {
		throw new Error(`need at least ${activeNodes + 2} CPUs for crhs + ${activeNodes} active nodes + driver`);
	}
	const activeCores = others.slice(0, activeNodes);
	const remaining = others.slice(activeNodes);
	const driverCoreCount = remaining.length >= 3 ? 2 : 1;
	const driverCores = remaining.slice(-driverCoreCount);
	const idleCorePool = remaining.length > driverCoreCount ? remaining.slice(0, -driverCoreCount) : driverCores;
	return { activeCores, idleCorePool, driverCores };
}

async function startFakeModelServer(
	toolsPerTurn: number,
	activeNodeNames: string[],
	execCmd: string,
): Promise<{ port: number; close: () => Promise<void> }> {
	let seq = 0;
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			raw += chunk;
		});
		req.on("end", () => {
			if (req.url?.endsWith("/models")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: "bench", object: "model" }] }));
				return;
			}
			if (!req.url?.endsWith("/chat/completions")) {
				res.writeHead(404);
				res.end();
				return;
			}
			const body = raw
				? (JSON.parse(raw) as {
						messages?: { role: string; tool_calls?: unknown[] }[];
						tools?: { function?: { name?: string } }[];
					})
				: {};
			const messages = body.messages ?? [];
			const tools = (body.tools ?? []).map((t) => t.function?.name);
			const id = `chatcmpl-${++seq}`;
			res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
			const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
				if (res.writableEnded) return;
				res.write(
					`data: ${JSON.stringify({
						id,
						object: "chat.completion.chunk",
						created: Math.floor(Date.now() / 1000),
						model: "bench",
						choices: [{ index: 0, delta, finish_reason: finish }],
					})}\n\n`,
				);
			};

			let lastUserIdx = -1;
			for (let i = messages.length - 1; i >= 0; i--) {
				if (messages[i]?.role === "user") {
					lastUserIdx = i;
					break;
				}
			}
			const doneTools = messages
				.slice(lastUserIdx + 1)
				.filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length;

			emit({ role: "assistant", content: "" });

			if (!tools.includes("exec")) {
				emit({ content: "Cluster load check" });
				emit({}, "stop");
				res.write("data: [DONE]\n\n");
				res.end();
				return;
			}

			if (doneTools < toolsPerTurn) {
				if (doneTools % 2 === 0) {
					emit({
						tool_calls: [
							{
								index: 0,
								id: `call_${seq}_${doneTools}`,
								type: "function",
								function: { name: "list_nodes", arguments: "{}" },
							},
						],
					});
				} else {
					const target = activeNodeNames[doneTools % activeNodeNames.length] ?? "bench";
					const args = JSON.stringify({ targets: [target], cmd: execCmd });
					emit({
						tool_calls: [
							{
								index: 0,
								id: `call_${seq}_${doneTools}`,
								type: "function",
								function: { name: "exec", arguments: args },
							},
						],
					});
				}
				emit({}, "tool_calls");
			} else {
				const reply =
					`Completed ${toolsPerTurn} tool checks across the cluster. ` +
					"All active nodes responded cleanly with normal status and disk headroom.";
				for (let i = 0; i < reply.length; i += 32) {
					emit({ content: reply.slice(i, i + 32) });
				}
				emit({}, "stop");
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	const port = await freePort();
	await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
	return {
		port,
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
}

function attachPtyViewer(
	port: number,
	ptyId: string,
	cookie: string,
	onBytes: (n: number) => void,
): { close: () => void } {
	const key = randomBytes(16).toString("base64");
	const req = httpRequest({
		host: "127.0.0.1",
		port,
		path: `/api/ptys/${ptyId}/attach`,
		headers: {
			Connection: "Upgrade",
			Upgrade: "websocket",
			"Sec-WebSocket-Key": key,
			"Sec-WebSocket-Version": "13",
			Cookie: cookie,
		},
	});
	let socket: Socket | undefined;
	req.on("upgrade", (_res, sock, head) => {
		socket = sock;
		if (head.length) onBytes(head.length);
		sock.on("data", (chunk: Buffer) => {
			onBytes(chunk.length);
			if (chunk.length >= 2 && chunk[0] === 0x89 && (chunk[1] ?? 0) < 126) {
				const len = chunk[1] ?? 0;
				const payload = chunk.subarray(2, 2 + len);
				const mask = randomBytes(4);
				const pong = Buffer.alloc(6 + payload.length);
				pong[0] = 0x8a;
				pong[1] = 0x80 | payload.length;
				mask.copy(pong, 2);
				for (let i = 0; i < payload.length; i++) pong[6 + i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
				sock.write(pong);
			}
		});
		sock.on("error", () => undefined);
	});
	req.on("error", () => undefined);
	req.end();
	return {
		close: () => {
			req.destroy();
			socket?.destroy();
		},
	};
}

async function runPacedWorkload(
	total: number,
	windowMs: number,
	windowEnd: number,
	maxInFlight: number,
	fn: (index: number) => Promise<void>,
	onError: () => void,
): Promise<{ completed: number; drain: Promise<void> }> {
	if (total <= 0) return { completed: 0, drain: Promise.resolve() };
	const start = performance.now();
	const interval = windowMs / total;
	let completed = 0;
	let nextIdx = 0;
	let inFlight = 0;
	const pending: Promise<void>[] = [];

	await new Promise<void>((resolveWindow) => {
		const deadlineTimer = setTimeout(() => resolveWindow(), Math.max(0, windowEnd - performance.now()));
		const maybeLaunch = () => {
			const now = performance.now();
			if (now >= windowEnd) {
				clearTimeout(deadlineTimer);
				resolveWindow();
				return;
			}
			while (nextIdx < total && inFlight < maxInFlight) {
				const dueAt = start + nextIdx * interval;
				if (dueAt > now + 2) {
					setTimeout(maybeLaunch, Math.min(dueAt - now, Math.max(0, windowEnd - now)));
					return;
				}
				const idx = nextIdx++;
				inFlight++;
				const p = fn(idx)
					.then(() => {
						if (performance.now() <= windowEnd) completed++;
					})
					.catch(() => {
						if (performance.now() <= windowEnd) onError();
					})
					.finally(() => {
						inFlight--;
						if (nextIdx >= total && inFlight === 0) {
							clearTimeout(deadlineTimer);
							resolveWindow();
						} else if (performance.now() < windowEnd) {
							maybeLaunch();
						}
					});
				pending.push(p);
			}
		};
		maybeLaunch();
	});

	return {
		completed,
		drain: Promise.allSettled(pending).then(() => undefined),
	};
}

/** Builds a deterministic text payload of `sizeKiB` KiB (1024-byte lines). */
function buildTextPayload(sizeKiB: number): string {
	const line1KiB = `${"0123456789abcdef".repeat(63)}0123456789abcde\n`;
	return line1KiB.repeat(Math.max(1, sizeKiB));
}

/** Runs one (activeNodes, idleNodes) benchmark point across `windowCount` adaptive windows. */
async function runPoint(cfg: RunConfig): Promise<PointAvg> {
	const { activeCores, idleCorePool, driverCores } = allocateCores(cpus().length, cfg.crhsCore, cfg.activeNodes);

	try {
		runSync("taskset", ["-pc", driverCores.join(","), String(process.pid)]);
	} catch {
		// Best-effort affinity for driver process.
	}

	const workDir = await mkdtemp(join(tmpdir(), `crh-fp-a${cfg.activeNodes}-i${cfg.idleNodes}-`));
	const crhsDir = join(workDir, "crhs");
	await mkdir(crhsDir, { recursive: true });
	const port = await freePort();
	const baseUrl = `http://127.0.0.1:${port}`;
	const password = randomBytes(18).toString("base64url");
	const initPath = join(crhsDir, "init.json");
	await writeFile(
		initPath,
		JSON.stringify({
			version: 1,
			listen: { host: "127.0.0.1", port },
			database: { driver: "sqlite", path: join(crhsDir, "crhs.db") },
			public_url: baseUrl,
			admin: { username: "admin", display_name: "admin", password },
			service: { install: false },
		}),
		{ mode: 0o600 },
	);

	runSync(process.execPath, [cfg.crhsMjs, "init", "--answers", initPath], ROOT, undefined, {
		...process.env,
		CRHS_DATA_DIR: crhsDir,
	});
	const crhsToml = join(crhsDir, "crhs.toml");
	const db = new DatabaseSync(join(crhsDir, "crhs.db"));
	const nowIso = new Date().toISOString();
	db.prepare(
		"insert into settings (org_id, key, value, updated_at, updated_by_user_id) select id, 'auth.captcha', '\"none\"', ?, null from orgs",
	).run(nowIso);
	db.prepare(
		"insert into settings (org_id, key, value, updated_at, updated_by_user_id) select id, 'metrics.interval', ?, ?, null from orgs",
	).run(String(cfg.metricsIntervalSec), nowIso);
	db.close();

	const activeNodeNames = Array.from({ length: cfg.activeNodes }, (_, i) => `active-${i + 1}`);
	const fakeModel = await startFakeModelServer(cfg.agentToolsPerTurn, activeNodeNames, cfg.execCmd);
	const crhsProc = spawnPinned(cfg.crhsCore, process.execPath, [cfg.crhsMjs, "-c", crhsToml, "serve"]);
	const activeProcs: { name: string; core: number; nodeId: string; proc: ReturnType<typeof spawnPinned> }[] = [];
	const idleProcs: { name: string; core: number; nodeId: string; proc: ReturnType<typeof spawnPinned> }[] = [];
	const ptyViewers: { close: () => void }[] = [];
	const sseControllers: AbortController[] = [];
	let cookie = "";

	async function api<T = Record<string, unknown>>(path: string, body?: unknown, method?: string): Promise<T> {
		const m = method ?? (body === undefined ? "GET" : "POST");
		const res = await fetch(`${baseUrl}${path}`, {
			method: m,
			headers: {
				cookie,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const text = await res.text();
		if (res.status >= 300) throw new Error(`${m} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
		return (text ? JSON.parse(text) : undefined) as T;
	}

	async function bringUpNode(
		name: string,
		core: number,
	): Promise<{ name: string; core: number; nodeId: string; proc: ReturnType<typeof spawnPinned> }> {
		const nodeDir = join(workDir, name);
		const stateDir = join(nodeDir, "state");
		await mkdir(stateDir, { recursive: true });
		const cfgPath = join(nodeDir, "crha.toml");
		await writeFile(cfgPath, `server = "${baseUrl}"\nstate_dir = "${stateDir}"\n`);
		const tok = await api<{ token: string }>("/api/enrollment-tokens", { nameHint: name });
		runSync(cfg.crhaBin, ["register", "--config", cfgPath], ROOT, `${tok.token}\n`);
		const proc = spawnPinned(core, cfg.crhaBin, ["run", "--config", cfgPath]);
		const pending = await waitFor(`pending ${name}`, async () => {
			const { nodes } = await api<{ nodes: { id: string; name: string; status: string }[] }>("/api/nodes");
			return nodes.find((n) => n.status === "pending" && n.name === name);
		});
		await api(`/api/nodes/${pending.id}/approve`, {});
		return { name, core, nodeId: pending.id, proc };
	}

	try {
		await waitForListening(crhsProc);
		{
			const res = await fetch(`${baseUrl}/api/auth/login`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username: "admin", password }),
			});
			cookie = res.headers.get("set-cookie")?.match(/crh_session=[^;]+/)?.[0] ?? "";
			if (res.status !== 200 || !cookie) throw new Error(`login failed: ${res.status}`);
		}

		await api(
			"/api/model-providers/bench",
			{
				kind: "custom",
				name: "Bench",
				baseUrl: `http://127.0.0.1:${fakeModel.port}/v1`,
				apiKey: "bench",
				models: [
					{
						id: "bench",
						name: "Bench model",
						api: "openai-completions",
						contextWindow: 128000,
						maxTokens: 4096,
						input: ["text"],
					},
				],
			},
			"PUT",
		);
		await api("/api/me/settings", { defaultModel: { provider: "bench", modelId: "bench" } }, "PATCH");

		for (let i = 0; i < cfg.activeNodes; i++) {
			activeProcs.push(await bringUpNode(`active-${i + 1}`, activeCores[i] as number));
		}
		for (let i = 0; i < cfg.idleNodes; i++) {
			const core = idleCorePool[i % idleCorePool.length] as number;
			idleProcs.push(await bringUpNode(`idle-${i + 1}`, core));
		}

		const allNodeIds = [...activeProcs, ...idleProcs].map((n) => n.nodeId);
		await waitFor(`all ${allNodeIds.length} nodes connected`, async () => {
			const { nodes } = await api<{ nodes: { id: string; online?: boolean; connected?: boolean }[] }>("/api/nodes");
			const onlineSet = new Set(nodes.filter((n) => n.online || n.connected).map((n) => n.id));
			return allNodeIds.every((id) => onlineSet.has(id));
		});

		const activeNodeIds = activeProcs.map((n) => n.nodeId);
		const grp = await api<{ group: { id: string } }>("/api/node-groups", { name: "bench" });
		await api(`/api/node-groups/${grp.group.id}/members`, { nodeIds: activeNodeIds }, "PUT");

		// Fixed background #1: 1 streaming PTY + 1 WS viewer per active node.
		const ptyIds: string[] = [];
		let windowPtyBytes = 0;
		if (cfg.ptyKiBPerSec > 0) {
			const bytesPerTick = Math.round((cfg.ptyKiBPerSec * 1024) / PTY_TICKS_PER_SEC);
			const line64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd\r\n";
			const linesPerTick = Math.max(1, Math.round(bytesPerTick / line64.length));
			const tickSec = (1 / PTY_TICKS_PER_SEC).toFixed(2);
			const ptyCmd = `L='${line64}'; B=''; i=0; while [ $i -lt ${linesPerTick} ]; do B="$B$L"; i=$((i+1)); done; while :; do printf '%s' "$B"; sleep ${tickSec}; done`;
			for (const n of activeProcs) {
				const created = await api<{ terminal: { id: string } }>("/api/ptys", {
					target: "node",
					node: n.nodeId,
					argv: ["/bin/sh", "-c", ptyCmd],
					size: { rows: PTY_ROWS, cols: PTY_COLS },
				});
				ptyIds.push(created.terminal.id);
				ptyViewers.push(
					attachPtyViewer(port, created.terminal.id, cookie, (bytes) => {
						windowPtyBytes += bytes;
					}),
				);
			}
		}

		// Pre-create agent session pool when agent turns are enabled.
		const poolSize = cfg.targetAgentTurnsPerSec > 0 ? cfg.sessionPoolSize : 0;
		const sessionPool: { id: string; busy: boolean; turnSeq: number }[] = [];
		for (let i = 0; i < poolSize; i++) {
			const created = await api<{ session: { id: string } }>("/api/sessions", {
				model: { provider: "bench", modelId: "bench" },
				rulePreset: "yolo",
				title: `bench-session-${i + 1}`,
				message: "warmup",
				requestId: `bench-init-${i + 1}`,
			});
			sessionPool.push({ id: created.session.id, busy: false, turnSeq: 0 });
			const ac = new AbortController();
			sseControllers.push(ac);
			void (async () => {
				try {
					const res = await fetch(`${baseUrl}/api/sessions/${created.session.id}/events`, {
						headers: { cookie },
						signal: ac.signal,
					});
					const reader = res.body?.getReader();
					while (reader) {
						const { done } = await reader.read();
						if (done) break;
					}
				} catch {
					// Aborted on shutdown.
				}
			})();
		}
		if (sessionPool.length > 0) {
			await Promise.all(
				sessionPool.map((s) =>
					waitFor(`session ${s.id} warmup idle`, async () => {
						const { session } = await api<{ session: { state: string } }>(`/api/sessions/${s.id}`);
						return session.state === "idle";
					}),
				),
			);
		}

		// Fixed background #2: periodic metrics polls per active node.
		let stopping = false;
		let windowPolls = 0;
		let windowErrors = 0;
		const pollIntervalMs = cfg.pollPerSec > 0 ? Math.max(50, Math.round(1000 / cfg.pollPerSec)) : 0;
		const pollWorker = (async () => {
			if (pollIntervalMs <= 0) return;
			while (!stopping) {
				const t0 = performance.now();
				await Promise.all(
					activeNodeIds.map((id) =>
						api(`/api/nodes/${id}/metrics?range=1h`)
							.then(() => {
								windowPolls++;
							})
							.catch(() => {
								windowErrors++;
							}),
					),
				);
				const elapsed = performance.now() - t0;
				if (elapsed < pollIntervalMs) await sleep(pollIntervalMs - elapsed);
			}
		})();

		const clkTck = getClkTck();
		const tracked = [
			{ key: "crhs", pid: crhsProc.child.pid as number },
			...activeProcs.map((p) => ({ key: p.name, pid: p.proc.child.pid as number })),
			...idleProcs.map((p) => ({ key: p.name, pid: p.proc.child.pid as number })),
		];
		const filePayload = buildTextPayload(cfg.fileSizeKiB);
		const windowMs = cfg.windowSec * 1000;
		let scale = cfg.initScale;
		const reports: WindowReport[] = [];

		console.error(
			`\n>>> Point active=${cfg.activeNodes}, idle=${cfg.idleNodes} (crhs=core ${cfg.crhsCore}, active=cores ${activeCores.join(",")}, idle pool=${idleCorePool.join(",")})`,
		);

		for (let w = 1; w <= cfg.windowCount; w++) {
			const batchTarget =
				cfg.targetBatchesPerSec > 0 ? Math.max(1, Math.round(cfg.targetBatchesPerSec * cfg.windowSec * scale)) : 0;
			const filePairTarget =
				cfg.targetFileRwPerNodeSec > 0
					? Math.max(1, Math.round(cfg.targetFileRwPerNodeSec * cfg.activeNodes * cfg.windowSec * scale))
					: 0;
			const agentTurnTarget =
				cfg.targetAgentTurnsPerSec > 0
					? Math.max(1, Math.round(cfg.targetAgentTurnsPerSec * cfg.windowSec * scale))
					: 0;

			windowPtyBytes = 0;
			windowPolls = 0;
			windowErrors = 0;

			const samples = new Map<string, ProcSample[]>(tracked.map((t) => [t.key, []]));
			const prev = new Map<string, { cpuTicks: number; tsMs: number }>();
			for (const t of tracked) {
				const m = await readProcMetrics(t.pid);
				if (m) prev.set(t.key, { cpuTicks: m.cpuTicks, tsMs: performance.now() });
			}

			const windowEnd = performance.now() + windowMs;
			let samplingDone = false;
			const sampler = (async () => {
				while (!samplingDone && performance.now() < windowEnd) {
					await sleep(Math.min(cfg.sampleMs, Math.max(10, windowEnd - performance.now())));
					const now = performance.now();
					for (const t of tracked) {
						const m = await readProcMetrics(t.pid);
						const p = prev.get(t.key);
						if (m && p) {
							const dtSec = (now - p.tsMs) / 1000;
							const cpuPct = dtSec > 0 ? ((m.cpuTicks - p.cpuTicks) / clkTck / dtSec) * 100 : 0;
							samples.get(t.key)?.push({
								cpuPct: Math.max(0, cpuPct),
								rssMiB: m.rssKiB / 1024,
								hwmMiB: m.hwmKiB / 1024,
							});
							prev.set(t.key, { cpuTicks: m.cpuTicks, tsMs: now });
						}
					}
				}
			})();

			const onErr = () => {
				windowErrors++;
			};

			const [batchRes, fileRes, agentRes] = await Promise.all([
				runPacedWorkload(
					batchTarget,
					windowMs,
					windowEnd,
					cfg.batchConcurrency,
					async () => {
						await api("/api/task-groups", {
							targets: ["bench"],
							kind: "exec",
							shell: cfg.execCmd,
							waitMs: TASK_WAIT_MS,
						});
					},
					onErr,
				),
				runPacedWorkload(
					filePairTarget,
					windowMs,
					windowEnd,
					cfg.activeNodes * 2,
					async (idx) => {
						const n = activeProcs[idx % activeProcs.length];
						if (!n) return;
						const p = join(workDir, n.name, `rw-${idx % 4}.tmp`);
						await api(`/api/nodes/${n.nodeId}/tasks`, {
							kind: "file.write",
							path: p,
							content: filePayload,
							overwrite: true,
							waitMs: TASK_WAIT_MS,
						});
						await api(`/api/nodes/${n.nodeId}/tasks`, {
							kind: "file.read",
							path: p,
							startLine: 1,
							lineCount: FILE_READ_LINES,
							waitMs: TASK_WAIT_MS,
						});
					},
					onErr,
				),
				runPacedWorkload(
					agentTurnTarget,
					windowMs,
					windowEnd,
					sessionPool.length,
					async () => {
						const slot = sessionPool.find((s) => !s.busy);
						if (!slot) throw new Error("no free session slot");
						slot.busy = true;
						try {
							const turnNo = ++slot.turnSeq;
							await api(`/api/sessions/${slot.id}/messages`, {
								text: `Window ${w} turn ${turnNo}`,
								requestId: `w${w}-${slot.id}-${turnNo}`,
							});
							await waitFor(
								`session ${slot.id} idle`,
								async () => {
									const { session } = await api<{ session: { state: string } }>(`/api/sessions/${slot.id}`);
									return session.state === "idle";
								},
								SESSION_IDLE_TIMEOUT_MS,
								50,
							);
						} finally {
							slot.busy = false;
						}
					},
					onErr,
				),
			]);

			samplingDone = true;
			await sampler;

			const crhsStats = summarize(samples.get("crhs") ?? []);
			const crhaActiveStats = summarize(activeProcs.flatMap((p) => samples.get(p.name) ?? []));
			const crhaIdleStats = summarize(idleProcs.flatMap((p) => samples.get(p.name) ?? []));

			const rBatch = batchTarget > 0 ? batchRes.completed / batchTarget : 1;
			const rFile = filePairTarget > 0 ? fileRes.completed / filePairTarget : 1;
			const rAgent = agentTurnTarget > 0 ? agentRes.completed / agentTurnTarget : 1;
			const minRatio = Math.min(rBatch, rFile, rAgent);

			reports.push({
				window: w,
				scale,
				targets: { batches: batchTarget, filePairs: filePairTarget, agentTurns: agentTurnTarget },
				completed: {
					batches: batchRes.completed,
					filePairs: fileRes.completed,
					agentTurns: agentRes.completed,
					polls: windowPolls,
					ptyKiB: windowPtyBytes / 1024,
					errors: windowErrors,
				},
				completionRatio: minRatio,
				crhs: crhsStats,
				crhaActive: crhaActiveStats,
				crhaIdle: crhaIdleStats,
			});

			console.error(
				`  [a=${cfg.activeNodes},i=${cfg.idleNodes} W${w}] scale=${(scale * 100).toFixed(0)}% ` +
					`batch=${batchRes.completed}/${batchTarget} file=${fileRes.completed}/${filePairTarget} agent=${agentRes.completed}/${agentTurnTarget} | ` +
					`crhs ${crhsStats.cpuPct.median.toFixed(1)}%/${crhsStats.cpuPct.max.toFixed(1)}% ${crhsStats.rssMiB.median.toFixed(0)}/${crhsStats.rssMiB.max.toFixed(0)}MiB | ` +
					`crha(act) ${crhaActiveStats.cpuPct.median.toFixed(1)}%/${crhaActiveStats.cpuPct.max.toFixed(1)}% ${crhaActiveStats.rssMiB.median.toFixed(1)}/${crhaActiveStats.rssMiB.max.toFixed(1)}MiB`,
			);

			await Promise.race([
				Promise.all([batchRes.drain, fileRes.drain, agentRes.drain]),
				sleep(WINDOW_DRAIN_TIMEOUT_MS),
			]);

			if (minRatio < 1) {
				scale = Math.max(cfg.minScale, minRatio > 0 ? scale * minRatio * cfg.scaleDownMargin : scale * 0.5);
			} else {
				scale = Math.min(1.0, scale * cfg.scaleUp);
			}
		}

		stopping = true;
		for (const v of ptyViewers) v.close();
		for (const ac of sseControllers) ac.abort();
		await Promise.allSettled(ptyIds.map((id) => api(`/api/ptys/${id}`, undefined, "DELETE")));
		await pollWorker;

		const tail = reports.slice(-cfg.avgLastN);
		return {
			activeNodes: cfg.activeNodes,
			idleNodes: cfg.idleNodes,
			scaleAvg: avg(tail.map((r) => r.scale)),
			crhsCpuMed: avg(tail.map((r) => r.crhs.cpuPct.median)),
			crhsCpuMax: avg(tail.map((r) => r.crhs.cpuPct.max)),
			crhsRssMed: avg(tail.map((r) => r.crhs.rssMiB.median)),
			crhsRssMax: avg(tail.map((r) => r.crhs.rssMiB.max)),
			crhaActiveCpuMed: avg(tail.map((r) => r.crhaActive.cpuPct.median)),
			crhaActiveCpuMax: avg(tail.map((r) => r.crhaActive.cpuPct.max)),
			crhaActiveRssMed: avg(tail.map((r) => r.crhaActive.rssMiB.median)),
			crhaActiveRssMax: avg(tail.map((r) => r.crhaActive.rssMiB.max)),
			crhaIdleCpuMed: avg(tail.map((r) => r.crhaIdle.cpuPct.median)),
			crhaIdleCpuMax: avg(tail.map((r) => r.crhaIdle.cpuPct.max)),
			crhaIdleRssMed: avg(tail.map((r) => r.crhaIdle.rssMiB.median)),
			crhaIdleRssMax: avg(tail.map((r) => r.crhaIdle.rssMiB.max)),
			errorsTotal: tail.reduce((a, r) => a + r.completed.errors, 0),
			windows: reports,
		};
	} finally {
		for (const v of ptyViewers) v.close();
		for (const ac of sseControllers) ac.abort();
		await Promise.all([...activeProcs, ...idleProcs].map((p) => stopChild(p.proc.child)));
		await stopChild(crhsProc.child);
		await fakeModel.close();
		await rm(workDir, { recursive: true, force: true });
	}
}

function parseIntList(raw: string, label: string): number[] {
	const items = raw.split(",").map((s) => Number(s.trim()));
	if (items.length === 0 || items.some((n) => !Number.isInteger(n) || n < 0)) {
		throw new Error(`--${label} must be a comma-separated list of non-negative integers`);
	}
	return items;
}

async function main() {
	const { values } = parseArgs({
		options: {
			help: { type: "boolean", default: false },
			matrix: { type: "boolean", default: false },
			"active-list": { type: "string", default: "2,4,6" },
			"idle-list": { type: "string", default: "4,8,16" },
			"active-nodes": { type: "string", default: "4" },
			"idle-nodes": { type: "string", default: "0" },
			windows: { type: "string", default: "6" },
			"window-sec": { type: "string", default: "10" },
			"avg-last": { type: "string", default: "3" },
			"init-scale": { type: "string", default: "0.25" },
			"min-scale": { type: "string", default: "0.05" },
			"scale-up": { type: "string", default: "1.35" },
			"scale-down-margin": { type: "string", default: "0.9" },
			"sample-ms": { type: "string", default: "500" },
			"metrics-interval": { type: "string", default: "15" },
			"target-batches": { type: "string", default: "64" },
			"batch-concurrency": { type: "string", default: "16" },
			"exec-cmd": { type: "string", default: "echo ok" },
			"target-file-rw": { type: "string", default: "4" },
			"file-size-kib": { type: "string", default: "1024" },
			"target-agent-turns": { type: "string", default: "4" },
			"agent-tools": { type: "string", default: "16" },
			"session-pool": { type: "string", default: "8" },
			"pty-kib-sec": { type: "string", default: "16" },
			"poll-per-sec": { type: "string", default: "1" },
			"crhs-core": { type: "string", default: "0" },
			crhs: { type: "string", default: join(ROOT, "dist", "crhs", "crhs.mjs") },
			crha: { type: "string" },
			build: { type: "boolean", default: false },
			json: { type: "string" },
		},
	});

	if (values.help) {
		printHelp();
		return;
	}

	const metricsIntervalSec = Number(values["metrics-interval"]);
	if (!VALID_METRICS_INTERVALS.has(metricsIntervalSec)) {
		throw new Error("--metrics-interval must be one of 15, 20, 30, 60");
	}

	const crhsMjs = resolve(values.crhs);
	if (values.build || !existsSync(crhsMjs)) {
		console.error("Building dist/crhs/crhs.mjs (--skip-web)...");
		runSync(process.execPath, [join(ROOT, "scripts", "build-crhs.ts"), "--skip-web"]);
	}

	const binDir = await mkdtemp(join(tmpdir(), "crh-fp-bin-"));
	const crhaBin = values.crha ? resolve(values.crha) : join(binDir, "crha");
	try {
		if (!values.crha) {
			console.error("Building crha binary...");
			runSync("go", ["build", "-o", crhaBin, "./cmd/crha"], join(ROOT, "client"));
		} else {
			accessSync(crhaBin, constants.X_OK);
		}

		const activeList = values.matrix
			? parseIntList(values["active-list"], "active-list")
			: [Math.max(1, Number(values["active-nodes"]))];
		const idleList = values.matrix
			? parseIntList(values["idle-list"], "idle-list")
			: [Math.max(0, Number(values["idle-nodes"]))];

		const windowCount = Math.max(1, Number(values.windows));
		const windowSec = Math.max(5, Number(values["window-sec"]));
		const avgLastN = Math.min(windowCount, Math.max(1, Number(values["avg-last"])));
		const minScale = Math.min(1, Math.max(0.01, Number(values["min-scale"])));
		const initScale = Math.min(1, Math.max(minScale, Number(values["init-scale"])));
		const scaleUp = Math.max(1.01, Number(values["scale-up"]));
		const scaleDownMargin = Math.min(1, Math.max(0.1, Number(values["scale-down-margin"])));
		const sampleMs = Math.max(100, Number(values["sample-ms"]));
		const targetBatchesPerSec = Math.max(0, Number(values["target-batches"]));
		const batchConcurrency = Math.max(1, Number(values["batch-concurrency"]));
		const execCmd = values["exec-cmd"];
		const targetFileRwPerNodeSec = Math.max(0, Number(values["target-file-rw"]));
		const fileSizeKiB = Math.max(1, Number(values["file-size-kib"]));
		const targetAgentTurnsPerSec = Math.max(0, Number(values["target-agent-turns"]));
		const agentToolsPerTurn = Math.max(1, Number(values["agent-tools"]));
		const sessionPoolSize = Math.max(1, Number(values["session-pool"]));
		const ptyKiBPerSec = Math.max(0, Number(values["pty-kib-sec"]));
		const pollPerSec = Math.max(0, Number(values["poll-per-sec"]));
		const crhsCore = Number(values["crhs-core"]);

		const results: PointAvg[] = [];
		for (const activeNodes of activeList) {
			for (const idleNodes of idleList) {
				const res = await runPoint({
					crhsMjs,
					crhaBin,
					crhsCore,
					activeNodes,
					idleNodes,
					windowCount,
					windowSec,
					avgLastN,
					initScale,
					minScale,
					scaleUp,
					scaleDownMargin,
					sampleMs,
					metricsIntervalSec,
					targetBatchesPerSec,
					batchConcurrency,
					execCmd,
					targetFileRwPerNodeSec,
					fileSizeKiB,
					targetAgentTurnsPerSec,
					agentToolsPerTurn,
					sessionPoolSize,
					ptyKiBPerSec,
					pollPerSec,
				});
				results.push(res);
			}
		}

		const fmt = (n: number) => n.toFixed(1);
		console.log(
			`\n### Footprint scan (${windowCount} × ${windowSec}s windows, arithmetic mean of last ${avgLastN} windows)\n`,
		);
		console.log(`- Host CPU: ${cpus()[0]?.model ?? "unknown"} (${cpus().length} logical cores)`);
		console.log(
			`- 100% target rates: ${targetBatchesPerSec}× active-group exec/s, ${targetFileRwPerNodeSec}× ${fileSizeKiB} KiB file R+W/active-node/s (/tmp), ` +
				`${targetAgentTurnsPerSec}× agent turns/s (${agentToolsPerTurn} tools/turn)`,
		);
		console.log(
			`- Fixed background per active node: 1 PTY @ ~${ptyKiBPerSec} KiB/s + 1 WS viewer, ${pollPerSec} poll/s; metrics interval ${metricsIntervalSec}s\n`,
		);
		console.log(
			"| Active | Idle | Global Scale (avg) | crhs CPU (med / max) | crhs RSS (med / max) | crha active CPU (med / max) | crha active RSS (med / max) | crha idle RSS (med / max) | Err |",
		);
		console.log("|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
		for (const r of results) {
			const idleRss = r.idleNodes > 0 ? `${fmt(r.crhaIdleRssMed)} / ${fmt(r.crhaIdleRssMax)} MiB` : "—";
			console.log(
				`| ${r.activeNodes} | ${r.idleNodes} | ${(r.scaleAvg * 100).toFixed(1)}% | ` +
					`${fmt(r.crhsCpuMed)}% / ${fmt(r.crhsCpuMax)}% | ` +
					`${fmt(r.crhsRssMed)} / ${fmt(r.crhsRssMax)} MiB | ` +
					`${fmt(r.crhaActiveCpuMed)}% / ${fmt(r.crhaActiveCpuMax)}% | ` +
					`${fmt(r.crhaActiveRssMed)} / ${fmt(r.crhaActiveRssMax)} MiB | ` +
					`${idleRss} | ${r.errorsTotal} |`,
			);
		}

		if (values.json) {
			await writeFile(
				resolve(values.json),
				JSON.stringify(
					{
						hostCpu: cpus()[0]?.model ?? "unknown",
						logicalCores: cpus().length,
						windowCount,
						windowSec,
						avgLastN,
						sampleMs,
						results,
					},
					null,
					2,
				),
			);
		}
	} finally {
		await rm(binDir, { recursive: true, force: true });
	}
}

await main();
