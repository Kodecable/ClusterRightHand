#!/usr/bin/env node
// First: the global fetch must carry crhs's User-Agent before any module captures it.
import "./util/install-user-agent.ts";
import type { Server } from "node:http";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { ModelCatalogue, ModelConfig } from "./agent/models.ts";
import { AgentRuntime } from "./agent/runtime.ts";
import { sessionStateOf } from "./agent/session-state.ts";
import { cancelExpiredTokenWaits } from "./api/api-token-waits.ts";
import { createApp } from "./api/app.ts";
import { createClientAddress } from "./api/client-address.ts";
import { RequestDrain } from "./api/drain.ts";
import { Audit } from "./audit/audit.ts";
import { configureHashGate } from "./auth/hash-gate.ts";
import { deleteExpiredWebSessions } from "./auth/sessions.ts";
import { ChannelManager } from "./channels/manager.ts";
import { addUser, changePassword, exportKeys, importKeys, initKeys } from "./cli/commands.ts";
import { INTERRUPTED_EXIT_CODE, PromptInterrupted, readSecret } from "./cli/prompt.ts";
import { AgentServer } from "./cluster/agent-server.ts";
import { Cluster } from "./cluster/cluster.ts";
import { CrhaReleases } from "./cluster/crha-release.ts";
import { loadServerIdentity } from "./cluster/identity.ts";
import { nodeRoute } from "./cluster/ssh/nodes.ts";
import { TaskGroups } from "./cluster/task-groups.ts";
import { CrhsUpdateChecker } from "./cluster/update-check.ts";
import { type Config, DEFAULT_CONFIG_PATH, loadConfig } from "./config.ts";
import { CallRunner } from "./extensions/call-runner.ts";
import { McpConnections } from "./extensions/connections.ts";
import { recoverExternalCalls } from "./extensions/external-calls.ts";
import { createJobs } from "./jobs/jobs.ts";
import { rearmWaitingCallJobs } from "./jobs/rearm.ts";
import { bindMasterKey, KeyError, type MasterKey, readMasterKeyFile } from "./keys/master-key.ts";
import { createLibraryBackend } from "./library/backend.ts";
import { ImageCache, startImageCacheSweep } from "./library/image-cache.ts";
import { startLibrarySweep } from "./library/sweep.ts";
import { cleanupStaging } from "./library/transfer-location.ts";
import { configureLogging, getServerLogger, type LogFormat, parseLogFormat } from "./logging/logging.ts";
import { MetricsCollector } from "./metrics/collector.ts";
import { MetricsStore } from "./metrics/store.ts";
import { loadAuthorizationSigningKeys } from "./privilege/key.ts";
import { startRetentionSweep } from "./retention/retention.ts";
import { Scheduler } from "./scheduler/scheduler.ts";
import { SettingsStore } from "./settings/settings.ts";
import { SetupError } from "./setup/answers.ts";
import { runInit } from "./setup/init.ts";
import { createStorageOpener, type Db, openAgentStorage, openDb } from "./storage/db.ts";
import { migrateToLatest } from "./storage/migrate.ts";
import { TerminalAttachServer } from "./terminals/attach.ts";
import { GuestHub } from "./terminals/guest-hub.ts";
import { GuestServer } from "./terminals/guest-server.ts";
import { TerminalService } from "./terminals/registry.ts";
import { convertExternalResult } from "./tools/external-results.ts";
import { execJobRenderers } from "./tools/job-renderers.ts";
import { UserError } from "./util/errors.ts";
import { installProcessErrorHandlers } from "./util/process-errors.ts";
import { configureOutboundProxy } from "./util/proxy.ts";
import { CRH_VERSION } from "./version.ts";

const USAGE = `usage: crhs [--config <path>] [--log-format <normal|journald|notime|auto>] <command>

commands:
  version, --version                    print the version and exit
  serve                                 run the server (default)
  init [--answers <file>] [--save-answers <file>]
                                        set up this host; missing answers are asked on a terminal
  user add <username> [--admin] [--display-name <name>]
                                        create a user; the password is read from the terminal or stdin
  user passwd <username>                set a user's password
  keys init                             create the master key file (master_key_file)
  keys export --out <file>              write the master key and server keys to a passphrase-encrypted age file
  keys import <file>                    restore the master key file from an export, after checking it against the database`;

/** How long a graceful shutdown may take before the process exits non-zero instead. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		config: { type: "string", short: "c", default: DEFAULT_CONFIG_PATH },
		admin: { type: "boolean", default: false },
		"display-name": { type: "string" },
		out: { type: "string", short: "o" },
		answers: { type: "string" },
		"save-answers": { type: "string" },
		"log-format": { type: "string", default: "auto" },
		help: { type: "boolean", short: "h", default: false },
		version: { type: "boolean", default: false },
	},
});

let logFormat: LogFormat;
try {
	logFormat = parseLogFormat(values["log-format"]);
} catch (err) {
	console.error(`crhs: ${(err as Error).message}`);
	process.exit(2);
}

if (values.help) {
	console.log(USAGE);
	process.exit(0);
}

if (values.version || positionals[0] === "version") {
	console.log(CRH_VERSION);
	process.exit(0);
}

const [command = "serve", ...args] = positionals;

if (command === "init") {
	try {
		await runInit({
			configPath: values.config,
			answersPath: values.answers,
			saveAnswersPath: values["save-answers"],
		});
	} catch (err) {
		if (!(err instanceof SetupError || err instanceof UserError || err instanceof KeyError)) throw err;
		console.error(`crhs: ${err.message}`);
		process.exitCode = err instanceof PromptInterrupted ? INTERRUPTED_EXIT_CODE : 1;
	}
} else {
	await runCommand(command, args);
}

async function runCommand(command: string, args: string[]): Promise<void> {
	let config: Config;
	try {
		config = await loadConfig(values.config);
	} catch (err) {
		console.error(`crhs: ${values.config}: ${(err as Error).message}`);
		process.exit(2);
	}
	const db = openDb(config.database);
	await migrateToLatest(db);
	const settings = await SettingsStore.load(db);
	// Every Argon2id computation, including `user add` and `user passwd`, goes through this one gate.
	// It reads System settings from the database, which is why this happens after the database is open.
	configureHashGate({
		concurrency: settings.current().auth.argon2Concurrency,
		queue: settings.current().auth.argon2Queue,
	});

	let dbDestroyed = false;
	try {
		if (command === "serve") {
			const masterKey = await readMasterKeyFile(config.masterKeyFile);
			await bindMasterKey(db, masterKey);
			await runServer(config, db, masterKey, settings, logFormat);
		} else {
			try {
				if (command === "keys" && args[0] === "init") {
					await initKeys(config, db);
					console.log(`created ${config.masterKeyFile}; back it up with "crhs keys export"`);
				} else if (command === "keys" && args[0] === "export" && values.out) {
					const data = await exportKeys(config, db, values.out, await readExportPassphrase());
					console.log(`exported the master key and ${data.keys.length} server key(s) to ${values.out}`);
				} else if (command === "keys" && args[0] === "import" && args[1]) {
					const key = await importKeys(config, db, args[1], await readSecret("Export passphrase: "));
					console.log(`restored ${config.masterKeyFile} (master key id ${key.id})`);
				} else if (command === "user" && args[0] === "add" && args[1]) {
					const user = await addUser(db, args[1], {
						password: await readNewPassword(),
						kind: values.admin ? "admin" : "member",
						displayName: values["display-name"],
						library: settings.current().library.user,
					});
					console.log(`created ${user.kind} ${user.username} (${user.id})`);
				} else if (command === "user" && args[0] === "passwd" && args[1]) {
					const user = await changePassword(db, args[1], await readNewPassword());
					console.log(`password updated for ${user.username}`);
				} else {
					console.error(USAGE);
					process.exitCode = 2;
				}
			} finally {
				await db.destroy();
				dbDestroyed = true;
			}
		}
	} catch (err) {
		if (!(err instanceof UserError || err instanceof KeyError)) throw err;
		console.error(`crhs: ${err.message}`);
		process.exitCode = err instanceof PromptInterrupted ? INTERRUPTED_EXIT_CODE : 1;
		// serve keeps its database open on purpose; a command closed it in the finally above.
		if (!dbDestroyed) await db.destroy();
	}
}

async function readNewPassword(): Promise<string> {
	const password = await readSecret("Password: ");
	if (process.stdin.isTTY && (await readSecret("Repeat password: ")) !== password) {
		throw new UserError("passwords do not match");
	}
	return password;
}

async function readExportPassphrase(): Promise<string> {
	const passphrase = await readSecret("Export passphrase: ");
	if (process.stdin.isTTY && (await readSecret("Repeat passphrase: ")) !== passphrase) {
		throw new KeyError("passphrases do not match");
	}
	return passphrase;
}

async function runServer(
	config: Config,
	db: Db,
	masterKey: MasterKey,
	settings: SettingsStore,
	logFormat: LogFormat,
): Promise<void> {
	configureLogging({ format: logFormat });
	const log = getServerLogger("main");
	// Outbound requests follow the environment, before the first client is created (doc/guide/install.md
	// "Outbound proxy"). An invalid proxy configuration stops startup through the UserError handling below.
	configureOutboundProxy();
	// Last resort: a missed catch logs instead of ending the service. Commands run through runCommand's other
	// branch and keep their normal exit behavior.
	installProcessErrorHandlers();
	const identity = await loadServerIdentity(db, masterKey);
	// The first key is created on first start; its public key is what nodes put in a crhs trust entry.
	// Administrators can add and delete keys while crhs runs (doc/design/privilege.md "Authorization signing key").
	const signingKeys = await loadAuthorizationSigningKeys(db, masterKey);
	const audit = new Audit(db);
	// Transfers stage under crhs's data directory; leftovers of an interrupted process are removed
	// before a new transfer can see them (doc/design/library.md "File plane").
	const dataDir = config.database.driver === "sqlite" ? dirname(config.database.path) : dirname(config.masterKeyFile);
	const transferRoot = join(dataDir, "staging");
	await cleanupStaging(transferRoot);
	// The models.dev catalogue is cached under the data directory and refreshed at most once a day
	// (doc/design/agent-runtime.md "Model discovery").
	const modelCatalogue = new ModelCatalogue({
		stateDir: dataDir,
		download: config.models.catalogDownload,
	});
	// The crha release crhs upgrades nodes to: its own version only, fetched when an upgrade needs it and
	// verified each time (doc/design/distribution.md "Fetching the release"). Other versions are stale.
	const crhaReleases = new CrhaReleases({ dataDir, config: config.crhaRelease, version: CRH_VERSION });
	await crhaReleases.removeOtherVersions();
	const updateChecker = new CrhsUpdateChecker({
		config: config.crhaRelease,
		version: CRH_VERSION,
		databaseDriver: config.database.driver,
		inContainer: Boolean(process.env.CRHS_DATA_DIR),
	});
	// The one library object store (doc/design/library.md "Metadata and objects"); objects live under the data directory
	// with the staging area.
	const libraryBackend = createLibraryBackend(config.library, join(dataDir, "library"));
	// The image cache is a local, disposable directory (doc/design/library.md "Image cache"); its limits are
	// read at each use, so a System settings change applies without a restart.
	const imageCache = new ImageCache(db, join(dataDir, "image-cache"), () => settings.current().imageCache);
	// Host metrics (doc/design/metrics.md "Storage"): samples are buffered and written every five seconds,
	// and once more at shutdown. The collector records into it; shutdown stops the collector before this
	// store is flushed and closed.
	const metrics = new MetricsStore(db, { retention: () => settings.current().metrics.retention });
	// One connection per MCP server for all sessions (doc/design/extensions.md "MCP connections").
	const mcp = new McpConnections({ db, masterKey });
	// Each MCP extension's cached tools and description load now and its daily refresh is scheduled; nothing
	// connects until a call, a first listing or that refresh needs it.
	await mcp.start();
	const cluster = new Cluster(db, {
		sshRoute: (node) => nodeRoute(db, masterKey, node),
		signingKeys,
		settings,
		audit,
		transferRoot,
		libraryBackend,
	});
	const agents = new AgentServer(db, identity, cluster, audit, undefined, {
		realIpHeader: () => settings.current().realIpHeader,
	});
	// The terminal subsystem (doc/design/pty.md): memory-only copies of crha's terminals, the heads'
	// screens and the idle timers. It installs itself as the cluster's terminal sink.
	const terminals = new TerminalService({
		db,
		cluster,
		settings,
		audit,
		sessionState: (sessionId) => sessionStateOf(db, sessionId),
	});
	terminals.start();
	const guestHub = new GuestHub({
		sink: terminals,
	});
	terminals.setGuestHub(guestHub, identity.keyPair.publicKey);
	const guestServer = new GuestServer({
		identity,
		hub: guestHub,
		isEnabled: () => terminals.guestEnabled,
		realIpHeader: () => settings.current().realIpHeader,
	});
	const ptyAttach = new TerminalAttachServer(db, terminals, {
		realIpHeader: () => settings.current().realIpHeader,
	});
	const taskGroups = new TaskGroups(db, cluster, { audit });
	await taskGroups.recover();
	// Tasks a previous process left dispatched or running end as the nodes' connections did not survive it
	// (doc/design/execution.md "Reconnect"): a client node gets the reconnect grace, an SSH node does not. Tasks
	// still between their claim and their dispatch end here too, after the task groups that own them.
	await cluster.recover();
	// Host metrics (doc/design/metrics.md "Collection"): one timer starts each node's sample in its slot.
	// It starts after recovery and the cluster core, and shuts down before the node links close.
	const metricsCollector = new MetricsCollector({
		db,
		store: metrics,
		settings,
		host: cluster.metricsHost(),
	});
	await metricsCollector.start();
	const models = new ModelConfig(db, masterKey);
	await models.reload();
	// A function, so that a Harness a storage error closed is reopened on fresh storage.
	const agentStorage = createStorageOpener(() => openAgentStorage(config.database));
	// An external call that was in flight when the last process stopped ended unknown; it is never repeated.
	// Recover before the runtime resumes runs, or a call a resumed run starts in that window is flipped to unknown.
	await recoverExternalCalls(db);
	// The crhs-owned extension calls, one per process: the job service, the runtime's tools and stop path, the
	// startup re-arm and the MCP surface all share it (doc/design/jobs.md "Background extension calls").
	const callRunner = new CallRunner();
	// One job service for the runtime and the HTTP surface; the runtime reconciles it after durable resumes.
	const jobs = createJobs({ db, cluster, taskGroups, execRenderers: execJobRenderers, callRunner, audit });
	// A call job still waiting for its approval has no runner after a restart: re-arm it from its row before any
	// request can decide it, so approving starts the call and rejecting settles it (doc/design/jobs.md
	// "Background extension calls"). A call that was in flight was already recovered as `unknown` above.
	await rearmWaitingCallJobs({
		db,
		mcp,
		jobs,
		convert: (value, options) => convertExternalResult(value as never, options),
		callRunner,
		imageCache,
		audit,
	});
	const runtime = await AgentRuntime.open({
		db,
		storage: agentStorage.open,
		models,
		cluster,
		taskGroups,
		jobs,
		callRunner,
		imageCache,
		mcp,
		audit,
		settings,
		terminals,
		onSessionDeleted: (sessionId) => terminals.sessionDeleted(sessionId),
	});
	// A terminal rule approval is the acting session's wait: its run state follows the approval (doc/design/
	// agent-runtime.md "Session state").
	terminals.setApprovalListener((sessionId) => {
		void runtime.refreshState(sessionId).catch((err: unknown) => {
			log.error("refreshing the state of session {sessionId} after a terminal approval failed: {error}", {
				sessionId,
				error: err,
			});
		});
	});
	// A privileged terminal's signature wait is the acting session's wait too (doc/design/pty.md "Approvals").
	terminals.setAuthorizationListener((sessionId) => {
		void runtime.refreshState(sessionId).catch((err: unknown) => {
			log.error("refreshing the state of session {sessionId} after a terminal authorization failed: {error}", {
				sessionId,
				error: err,
			});
		});
	});
	// Reconcile node access and signature waits before requests are served.
	await cluster
		.endTasksWithoutNodeAccess()
		.catch((err: unknown) => log.error("waiting task access sweep failed: {error}", { error: err }));
	await cluster.sweepAuthorizationWaits();
	// A token that expired while crhs was down must not leave its waiting work behind either.
	await cancelExpiredTokenWaits(db, cluster, taskGroups);
	// Chat channels (doc/design/channels.md): adapters for the stored bots, started before requests arrive. The
	// manager follows session state so approvals and progress reach the linked chat.
	const channels = new ChannelManager({
		db,
		masterKey,
		runtime,
		models,
		cluster,
		taskGroups,
		audit,
		terminals,
		libraryBackend,
		settings,
	});
	// Recovery (leftover pending runs, then runs that ended while the process was down) happens before the loop;
	// a finished run reports to its schedule's chat account through the manager (doc/design/scheduling.md "Reports").
	const scheduler = new Scheduler({ db, runtime, audit, reporter: channels });
	channels.setScheduler(scheduler);
	await channels.start();
	const drain = new RequestDrain();
	const app = createApp(db, {
		clientAddress: createClientAddress(() => settings.current().realIpHeader),
		insecureCookies: config.listen.insecureCookies,
		settings,
		serverFingerprint: identity.fingerprint,
		serverPublicKey: identity.keyPair.publicKey,
		cluster,
		taskGroups,
		jobs,
		callRunner,
		signingKeys,
		masterKey,
		libraryBackend,
		imageCache,
		metricsStore: metrics,
		metricsCollector,
		mcp,
		webRoot: config.webRoot,
		audit,
		agent: { runtime, models },
		terminals,
		terminalAttachments: ptyAttach,
		modelCatalogue,
		crhaReleases,
		updateChecker,
		scheduler,
		channels,
		drain,
	});
	await scheduler.start();
	// serve() is typed for HTTP/2 too; crhs listens over HTTP/1, whose connections can be drained.
	const server = serve({ fetch: app.fetch, hostname: config.listen.host, port: config.listen.port }, (info) => {
		log.info("crhs listening on http://{host}:{port} (identity {fingerprint}, {signingKeys})", {
			host: info.address,
			port: info.port,
			fingerprint: identity.fingerprint,
			signingKeys: signingKeys.describe(),
		});
		if (config.listen.insecureCookies) {
			log.warn(
				"listen.insecure_cookies is enabled: WebUI session cookies are sent without Secure; use only on a trusted LAN or tunnel",
			);
		}
	}) as Server;
	server.on("upgrade", (req, socket, head) => {
		try {
			// The WebUI's terminal attachments first, then guest PTY, then the managed-node agent endpoint.
			if (ptyAttach.handleUpgrade(req, socket, head)) return;
			if (guestServer.handleUpgrade(req, socket, head)) return;
			if (!agents.handleUpgrade(req, socket, head)) socket.destroy();
		} catch (err) {
			// This listener runs inside the HTTP server's `upgrade` emit: a throw here is uncaught.
			log.error("upgrade failed: {error}", { error: err });
			socket.destroy();
		}
	});
	// The last sweeps are awaited at shutdown, so they cannot write after the database is destroyed.
	let sweepRun: Promise<void> = Promise.resolve();
	// Every five minutes: reconcile node grants, login sessions, signature waits and expired API tokens.
	const sweep = setInterval(
		() => {
			sweepRun = Promise.all([
				deleteExpiredWebSessions(db).catch((err: unknown) =>
					log.error("session sweep failed: {error}", { error: err }),
				),
				cluster
					.endTasksWithoutNodeAccess()
					.catch((err: unknown) => log.error("waiting task access sweep failed: {error}", { error: err }))
					.then(() => cluster.sweepAuthorizationWaits())
					.catch((err: unknown) => log.error("authorization wait sweep failed: {error}", { error: err })),
				cancelExpiredTokenWaits(db, cluster, taskGroups).catch((err: unknown) =>
					log.error("API token expiry sweep failed: {error}", { error: err }),
				),
			]).then(() => {});
		},
		5 * 60 * 1000,
	);
	// Retention deletes rows past their configured age: once shortly after startup, then hourly. The
	// getters read System settings at each run, so a changed window applies without a restart. The metric
	// buckets have their own per-level windows; the store keeps its cached series ids in step.
	const retention = startRetentionSweep(db, () => settings.current().retention, {
		metrics: () => ({ retention: settings.current().metrics.retention, store: metrics }),
	});
	// Orphaned library objects: once at startup, then hourly (doc/design/library.md "Metadata and objects").
	const librarySweep = startLibrarySweep(db, libraryBackend);
	// The image cache: least-recently-used and expired entries, once at startup and then hourly.
	const imageCacheSweep = startImageCacheSweep(imageCache);
	let shuttingDown = false;
	// Awaited end to end, so nothing writes to the database after db.destroy().
	const shutdown = async () => {
		// 1. Stop taking new work: refuse new requests, end the open event streams, and stop agent handshakes.
		clearInterval(sweep);
		server.close();
		server.closeIdleConnections();
		drain.begin();
		agents.stopAccepting();
		await sweepRun;
		await retention.stop();
		await librarySweep.stop();
		await imageCacheSweep.stop();
		// 2. Stop the scheduler before the agent runtime closes: it must not start another submit, and an
		// in-flight one is awaited here (doc/design/scheduling.md). Then close the agent runtime before ending any wait.
		// An agent tool call is a durable task, not a request: the Harness aborts and joins it without recording
		// a result, so after a restart it reruns and reattaches to the same cluster task. Ending the waits first
		// would let the call return a non-final state, which durable records as its outcome.
		await scheduler.stop();
		// Stop polling and watching before the runtime goes: an adapter event must not reach a closed Harness.
		await channels.stop();
		await runtime.close();
		// Extension calls run in crhs's runner: stop waiting for their approvals (the next process keeps them),
		// abort requests still in flight as unknown, and wait for their rows and job results before the database goes.
		await callRunner.shutdown();
		await mcp.close();
		await agentStorage.close();
		// 3. Only HTTP and MCP waits are left: end them, so each returns its current state at once and step 4
		// does not wait out its timeout.
		cluster.endWaits();
		taskGroups.endWaits();
		// 4. Wait for the requests already being handled, then drop whatever connection is left.
		await drain.waitForIdle();
		server.closeAllConnections();
		// 5. Close the web terminal attachments, then every terminal (each process group gets its
		// hangup), then the node links and SSH sessions, and wait for the work the closes started.
		await ptyAttach.close();
		await terminals.shutdown();
		await guestServer.close();
		guestHub.shutdown();
		// The collector first: it awaits its in-flight samples and closes the SSH channels it opened, then
		// the links close and the store is flushed after them.
		await metricsCollector.stop();
		await cluster.close();
		await taskGroups.close();
		await agents.close();
		// A record-change projection started just before shutdown is awaited before the database goes.
		await jobs.drain();
		await audit.flush();
		// The metrics timer is stopped and its last buffered samples are written while the database is open.
		await metrics.close();
		// 6. The database goes last.
		await db.destroy();
	};
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.on(signal, () => {
			if (shuttingDown) {
				log.error("{signal} during shutdown, exiting", { signal });
				process.exit(1);
			}
			shuttingDown = true;
			log.info("received {signal}, shutting down", { signal });
			const timer = setTimeout(() => {
				log.error("shutdown did not finish within {timeoutMs} ms, exiting", { timeoutMs: SHUTDOWN_TIMEOUT_MS });
				process.exit(1);
			}, SHUTDOWN_TIMEOUT_MS);
			shutdown().then(
				() => {
					clearTimeout(timer);
					log.info("shutdown complete");
					process.exit(0);
				},
				(err: unknown) => {
					clearTimeout(timer);
					log.error("shutdown failed: {error}", { error: err });
					process.exit(1);
				},
			);
		});
	}
}
