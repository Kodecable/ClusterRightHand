import type {
	ChannelAccountView,
	ChannelPublicView,
	ChannelStatus,
	ChannelView,
	ResolvedNewSessionDefaults,
	RulePreset,
	UserSettingsLocale,
} from "@crh/api";
import { resolveNewSessionDefaults } from "@crh/api";
import type { ModelConfig } from "../agent/models.ts";
import type { QuotaScheduler } from "../agent/quota-decision.ts";
import type { AgentRuntime } from "../agent/runtime.ts";
import { sessionDecisionWaits } from "../approvals/waits.ts";
import type { Audit } from "../audit/audit.ts";
import { userActor } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import type { Cluster } from "../cluster/cluster.ts";
import type { TaskGroups } from "../cluster/task-groups.ts";
import { onExternalCallWaitChanged } from "../extensions/external-calls.ts";
import { extensionsForUser } from "../extensions/store.ts";
import type { MasterKey } from "../keys/master-key.ts";
import type { LibraryBackend } from "../library/backend.ts";
import { beginLibraryUpload } from "../library/files.ts";
import { findUserLibrary, libraryRef } from "../library/library.ts";
import { validateLibraryPath } from "../library/paths.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { ScheduleReportInput } from "../scheduler/scheduler.ts";
import { attachmentContent, resolveAttachments } from "../sessions/attachments.ts";
import type { SettingsStore } from "../settings/settings.ts";
import { DEFAULT_ATTACHMENT_INLINE_TEXT_BYTES, DEFAULT_ATTACHMENT_INLINE_TOTAL_BYTES } from "../settings/settings.ts";
import type { Db } from "../storage/db.ts";
import type { TerminalService } from "../terminals/registry.ts";
import { getUserSettings } from "../users/settings.ts";
import { errorText, NotFoundError, UserError } from "../util/errors.ts";
import { newId } from "../util/id.ts";
import { KeyedQueue } from "../util/keyed-queue.ts";
import { ChannelApprovals } from "./approvals.ts";
import { clip, parseCommand } from "./command-helpers.ts";
import { ChannelCommands } from "./commands.ts";
import {
	type BotMessages,
	botLocale,
	displaySessionTitle,
	formatBytes,
	formatReportTime,
	localeFromLanguageCode,
	messagesFor,
} from "./messages.ts";
import { type ChannelAdapter, type ChannelHandlers, type ChannelTarget, FileTooLargeError } from "./model.ts";
import { WebUiPresence } from "./presence.ts";
import { SatoriChannel } from "./satori.ts";
import { ChannelSessionSettings } from "./session-settings.ts";
import { type ChannelRoute, ChannelSessionWatcher, coalesceSessionEvents } from "./session-watcher.ts";
import {
	accountByPlatform,
	accountsForUser,
	accountView,
	bindThread,
	type ChannelAccountRow,
	type ChannelDraft,
	type ChannelRow,
	type ChannelThreadRow,
	channelPublicView,
	channelThread,
	channelView,
	createLinkCode,
	defaultNotificationAccount,
	deleteChannel as deleteChannelRow,
	getChannelRow,
	lastUsedFrom,
	listChannelRows,
	listThreads,
	parseChannelConfig,
	parseChannelCursor,
	parseThreadDraft,
	readSatoriToken,
	readTelegramToken,
	saveChannel as saveChannelRow,
	sessionOwner,
	setChannelCursor,
	threadById,
	unlinkAccount,
	unlinkUserAccounts,
} from "./store.ts";
import { TelegramChannel } from "./telegram.ts";

export { coalesceSessionEvents };

const log = getServerLogger("channels");

/**
 * The chat-channel core (doc/design/channels.md): adapters, linking, conversations, inbound messages and files,
 * outbound assistant text, notifications and approvals. The platform adapters implement the `ChannelAdapter`
 * interface; everything this file does is platform-independent except choosing the adapter by kind.
 */

export interface ChannelManagerOptions {
	db: Db;
	masterKey: MasterKey;
	runtime: AgentRuntime;
	/** The offered models, for `/model` and for a draft's defaults. */
	models: ModelConfig;
	cluster: Cluster;
	taskGroups: TaskGroups;
	audit: Audit;
	/** The terminal subsystem, for waiting pty approvals in chat (doc/design/pty.md "Rules"). */
	terminals?: TerminalService;
	/** Notes a scheduled run's quota denial, so `/quota stop` in its chat ends it failed. */
	scheduler?: QuotaScheduler;
	libraryBackend?: LibraryBackend;
	settings?: SettingsStore;
	/** The public base URL for WebUI links; settings.publicUrl wins. */
	publicUrl?: string | null;
	/** In-process fetch for the fake Telegram server in tests. */
	fetch?: typeof fetch;
	/** Overrides the Bot API root for tests. */
	telegramApiRoot?: string;
	pollTimeoutSeconds?: number;
	backoffBaseMs?: number;
	backoffMaxMs?: number;
	/** Messages replayed when a thread switches to a session (10 by default). */
	historyLimit?: number;
	/** Progress updates are throttled to this interval (1.5 s by default). */
	progressIntervalMs?: number;
	/** A shown draft is re-sent at this interval so it does not expire (20 s by default). */
	draftKeepaliveMs?: number;
	/** Unlinked senders remembered as already answered (1000 by default); the oldest is dropped past it. */
	unlinkedReplyLimit?: number;
	/** A full wait sweep runs this often as a fallback for paths that change a row without a hook (15 s by default). */
	waitSyncIntervalMs?: number;
	now?: () => number;
}

interface AdapterEntry {
	row: ChannelRow;
	adapter: ChannelAdapter;
}

type Route = ChannelRoute;

const DEFAULT_HISTORY_LIMIT = 10;
const DEFAULT_PROGRESS_INTERVAL_MS = 1_500;
const DEFAULT_WAIT_SYNC_INTERVAL_MS = 15_000;
/** A draft expires after 30 s without an update; it is re-sent well before that. */
const DRAFT_KEEPALIVE_MS = 20_000;
/** Unlinked senders are answered once; the set is bounded so a busy bot cannot grow it without limit. */
const UNLINKED_REPLY_LIMIT = 1000;
function fileBaseName(name: string, fallback: string): string {
	const base = name.split(/[\\/]/).pop() ?? "";
	// Library paths are plain text; control characters and reserved separators are replaced, not interpreted.
	const safe = base
		.replace(/[\p{Cc}]/gu, "_")
		.replace(/[\\/]/g, "_")
		.trim();
	return safe === "" || safe === "." || safe === ".." ? fallback : safe.slice(0, 180);
}

function monthPath(now: Date): string {
	return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export class ChannelManager {
	readonly #options: ChannelManagerOptions;
	readonly #approvals: ChannelApprovals;
	readonly #sessionSettings: ChannelSessionSettings;
	readonly #watcher: ChannelSessionWatcher;
	readonly #commands: ChannelCommands;
	readonly #presence: WebUiPresence;
	readonly #adapters = new Map<string, AdapterEntry>();
	readonly #rowErrors = new Map<string, string>();
	/** Each channel's admin operations, so a reload never overlaps another for the same name. */
	readonly #channelOps = new KeyedQueue("channel admin queue");
	/** Set while the manager follows external-call wait changes; cleared on stop. */
	#unsubscribeExternalCalls: (() => void) | undefined;
	#waitSyncTimer: ReturnType<typeof setInterval> | undefined;
	readonly #waitSyncIntervalMs: number;
	readonly #now: () => number;
	#started = false;
	#stopped = false;

	constructor(options: ChannelManagerOptions) {
		this.#options = options;
		this.#now = options.now ?? Date.now;
		this.#sessionSettings = new ChannelSessionSettings(options);
		this.#watcher = new ChannelSessionWatcher({
			db: options.db,
			runtime: options.runtime,
			progressIntervalMs: options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS,
			draftKeepaliveMs: options.draftKeepaliveMs ?? DRAFT_KEEPALIVE_MS,
			now: this.#now,
			isStopped: () => this.#stopped,
			adapterFor: (name) => this.#adapters.get(name)?.adapter,
			routeForSession: (sessionId) => this.#routeForSession(sessionId),
			textPushAllowed: (sessionId) => this.#textPushAllowed(sessionId),
			userLocale: (userId) => this.#userLocale(userId),
			sessionTitle: (sessionId, locale) => this.#sessionTitle(sessionId, locale),
			webUrl: (path) => this.#webUrl(path),
		});
		this.#approvals = new ChannelApprovals({
			db: options.db,
			cluster: options.cluster,
			taskGroups: options.taskGroups,
			audit: options.audit,
			runtime: options.runtime,
			terminals: options.terminals,
			scheduler: options.scheduler,
			adapterFor: (name) => this.#adapters.get(name)?.adapter,
			routeForOwner: (ownerId) => this.#routeForOwner(ownerId),
			routeForSession: (sessionId) => this.#routeForSession(sessionId),
			userLocale: (userId) => this.#userLocale(userId),
			webUrl: (path) => this.#webUrl(path),
			dropDraft: (sessionId) => this.#watcher.dropDraft(sessionId),
			isStopped: () => this.#stopped,
		});
		this.#commands = new ChannelCommands({
			db: options.db,
			runtime: options.runtime,
			audit: options.audit,
			approvals: this.#approvals,
			sessionSettings: this.#sessionSettings,
			watcher: this.#watcher,
			historyLimit: options.historyLimit ?? DEFAULT_HISTORY_LIMIT,
			unlinkedReplyLimit: options.unlinkedReplyLimit ?? UNLINKED_REPLY_LIMIT,
			adapterFor: (name) => this.#adapters.get(name)?.adapter,
			unlinkAccount: (user, accountId) => this.unlink(user, accountId),
			sessionDefaults: (user) => this.#sessionDefaults(user),
			sessionUser: (account) => this.#sessionUser(account),
			userLocale: (userId) => this.#userLocale(userId),
			rememberLanguage: (account, code) => this.#rememberLanguage(account, code),
			localeForAccount: (account, code) => this.#localeForAccount(account, code),
		});
		this.#presence = new WebUiPresence({ ...(options.now ? { now: options.now } : {}) });
		this.#waitSyncIntervalMs = options.waitSyncIntervalMs ?? DEFAULT_WAIT_SYNC_INTERVAL_MS;
	}

	get presence(): WebUiPresence {
		return this.#presence;
	}

	/** The scheduler is created after the manager (it reports through it), so its quota notes are wired here. */
	setScheduler(scheduler: QuotaScheduler | undefined): void {
		this.#approvals.setScheduler(scheduler);
	}

	/** Loads the stored channels and starts the enabled ones. */
	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#options.runtime.onSessionStateChanged((sessionId) => {
			void this.#stateChanged(sessionId).catch((err: unknown) => {
				log.error("syncing a session's waits failed: {error}", { error: err });
			});
		});
		// A placed completion notice sends its line where the session's text goes: one line per finished job,
		// without marking the session read (doc/design/jobs.md "Completion notices", doc/design/channels.md "Notifications").
		if (typeof this.#options.runtime.onJobNotices === "function") {
			this.#options.runtime.onJobNotices((sessionId, notices) => {
				void this.#watcher.sendJobNotices(sessionId, notices).catch((err: unknown) => {
					log.error("sending a completion notice failed: {error}", { error: err });
				});
			});
		}
		// Approvals without a session (an API token's or a user's direct task) have no session state to follow,
		// so the runtime and the external-call rows report their changes here.
		this.#options.runtime.onApprovalChanged((actorId) => {
			void this.#approvalChanged(actorId).catch((err: unknown) => {
				log.error("syncing waits after an approval change failed: {error}", { error: err });
			});
		});
		this.#unsubscribeExternalCalls = onExternalCallWaitChanged(() => this.#approvals.queueSync());
		for (const row of await listChannelRows(this.#options.db)) await this.#openRow(row);
		// Pending waits are notified in the background: a slow platform must not delay startup.
		this.#approvals.queueSync();
		// A fallback sweep for a path that changes a row without a hook (a rule change settling an external call,
		// a decision made while another sync was in flight).
		this.#waitSyncTimer = setInterval(() => this.#approvals.queueSync(), this.#waitSyncIntervalMs);
		this.#waitSyncTimer.unref?.();
		// A thread's session may be mid-run when crh restarts; watch it so its output still reaches the chat.
		for (const thread of await listThreads(this.#options.db))
			if (thread.session_id !== null) {
				await this.#watcher.ensureWatcher(thread.session_id);
			}
	}

	async stop(): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#options.runtime.onSessionStateChanged(undefined);
		if (typeof this.#options.runtime.onJobNotices === "function") this.#options.runtime.onJobNotices(undefined);
		this.#options.runtime.onApprovalChanged(undefined);
		this.#unsubscribeExternalCalls?.();
		this.#unsubscribeExternalCalls = undefined;
		if (this.#waitSyncTimer) clearInterval(this.#waitSyncTimer);
		this.#waitSyncTimer = undefined;
		this.#watcher.stopWatching();
		for (const entry of [...this.#adapters.values()]) {
			try {
				await entry.adapter.stop();
			} catch (err) {
				log.error("stopping channel {channelName} failed: {error}", { channelName: entry.row.name, error: err });
			}
		}
		this.#adapters.clear();
		// An adapter may still be validating a draft stop until its polling loop has finished.
		this.#watcher.clearProgressState();
	}

	// ---- admin views and lifecycle ----

	async listViews(): Promise<ChannelView[]> {
		const rows = await listChannelRows(this.#options.db);
		return rows.map((row) => channelView(row, this.status(row.name)));
	}

	status(name: string): ChannelStatus {
		const adapter = this.#adapters.get(name);
		if (adapter) return adapter.adapter.status();
		const error = this.#rowErrors.get(name);
		if (error !== undefined) return { state: "unavailable", lastError: error, nextAttemptAt: null, account: null };
		return { state: "disabled", lastError: null, nextAttemptAt: null, account: null };
	}

	/**
	 * Runs an admin operation after the previous one for the same channel, so two overlapping saves cannot open
	 * two adapters and lose the reference to one of them (doc/design/channels.md "Channels").
	 */
	#serialized<T>(name: string, operation: () => Promise<T>): Promise<T> {
		return this.#channelOps.run(name, operation);
	}

	/** Re-reads one channel after an admin change, starting or stopping its adapter. */
	async reload(name: string): Promise<void> {
		await this.#serialized(name, () => this.#reloadNow(name));
	}

	async #reloadNow(name: string): Promise<void> {
		const existing = this.#adapters.get(name);
		if (existing) {
			this.#adapters.delete(name);
			await existing.adapter.stop();
		}
		this.#rowErrors.delete(name);
		const row = await getChannelRow(this.#options.db, name);
		if (!row) return;
		await this.#openRow(row);
	}

	/** Drops a deleted channel's adapter and state. */
	async remove(name: string): Promise<void> {
		await this.#serialized(name, () => this.#removeNow(name));
	}

	async #removeNow(name: string): Promise<void> {
		const existing = this.#adapters.get(name);
		if (existing) {
			this.#adapters.delete(name);
			await existing.adapter.stop();
		}
		this.#rowErrors.delete(name);
		// The channel's thread rows are gone, so a session only it reached no longer needs its event watch.
		await this.#watcher.releaseUnusedWatchers();
	}

	async #openRow(row: ChannelRow): Promise<void> {
		if (row.enabled !== 1 || this.#stopped) return;
		let adapter: ChannelAdapter;
		if (row.kind === "satori") {
			const config = parseChannelConfig(row);
			if (config === null) {
				this.#rowErrors.set(row.name, `channel ${row.name} has no gateway settings`);
				return;
			}
			let token: string;
			try {
				token = await readSatoriToken(this.#options.db, this.#options.masterKey, row);
			} catch (err) {
				this.#rowErrors.set(row.name, errorText(err));
				return;
			}
			adapter = new SatoriChannel({
				channelId: row.id,
				...config,
				token,
				...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
				initialCursor: parseChannelCursor(row),
				onCursor: (updateId) => setChannelCursor(this.#options.db, row.id, updateId),
				connection: {
					...(this.#options.backoffBaseMs !== undefined ? { baseMs: this.#options.backoffBaseMs } : {}),
					...(this.#options.backoffMaxMs !== undefined ? { maxMs: this.#options.backoffMaxMs } : {}),
				},
			});
		} else {
			let token: string;
			try {
				// The token is read through the store's helper so a broken or missing secret is reported, not thrown at startup.
				token = await readTelegramToken(this.#options.db, this.#options.masterKey, row);
			} catch (err) {
				this.#rowErrors.set(row.name, errorText(err));
				return;
			}
			adapter = new TelegramChannel({
				channelId: row.id,
				token,
				...(this.#options.telegramApiRoot ? { apiRoot: this.#options.telegramApiRoot } : {}),
				...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
				...(this.#options.pollTimeoutSeconds !== undefined
					? { pollTimeoutSeconds: this.#options.pollTimeoutSeconds }
					: {}),
				initialCursor: parseChannelCursor(row),
				onCursor: (updateId) => setChannelCursor(this.#options.db, row.id, updateId),
				connection: {
					...(this.#options.backoffBaseMs !== undefined ? { baseMs: this.#options.backoffBaseMs } : {}),
					...(this.#options.backoffMaxMs !== undefined ? { maxMs: this.#options.backoffMaxMs } : {}),
				},
			});
		}
		adapter.setHandlers(this.#handlers(row));
		this.#adapters.set(row.name, { row, adapter });
		this.#watcher.wrapAdapterSends(adapter);
		this.#withoutButtons(adapter);
		adapter.start();
	}

	/**
	 * A platform without inline buttons gets none from the manager, even where a caller passed them: the texts
	 * that carry buttons also carry the equivalent command (`/approve <id>`) and, for a notification without a
	 * thread, the session's link.
	 */
	#withoutButtons(adapter: ChannelAdapter): void {
		if (adapter.capabilities.buttons) return;
		const sendText = adapter.sendText.bind(adapter);
		adapter.sendText = async (target, text, options) =>
			sendText(target, text, options === undefined ? undefined : { ...options, buttons: undefined });
		const editText = adapter.editText.bind(adapter);
		adapter.editText = async (target, messageId, text, options) =>
			editText(target, messageId, text, options === undefined ? undefined : { ...options, buttons: undefined });
	}

	#handlers(row: ChannelRow): ChannelHandlers {
		return {
			onMessage: (message) => this.#onMessage(row, message),
			onButton: (press) => this.#commands.onButton(row, press),
			onGenerationStopped: (stop) => this.#watcher.onGenerationStopped(row, stop),
		};
	}

	// ---- user settings and linking ----

	async linkChannels(): Promise<ChannelPublicView[]> {
		const rows = (await listChannelRows(this.#options.db)).filter((row) => row.enabled === 1);
		return rows.map((row) => channelPublicView(row, this.#adapters.get(row.name)?.adapter.status().account ?? null));
	}

	async accounts(userId: string): Promise<ChannelAccountView[]> {
		const settings = await getUserSettings(this.#options.db, userId);
		return (await accountsForUser(this.#options.db, userId)).map((item) =>
			accountView(item.account, item.channelName, settings.defaultChannelAccountId === item.account.id),
		);
	}

	async createLinkCode(userId: string): Promise<{ code: string; expiresAt: string }> {
		return createLinkCode(this.#options.db, userId);
	}

	async unlink(user: SessionUser, accountId: string): Promise<void> {
		const result = await unlinkAccount(this.#options.db, user.userId, accountId);
		if (!result) throw new NotFoundError("no such linked chat account");
		void this.#options.audit.record({
			actor: userActor(user),
			action: "channel_account.unlinked",
			target: { type: "channel_account", id: result.account.id },
			detail: { channel_account: result.account.id, platform: result.account.platform, reason: "user" },
		});
		this.#auditClearedReportTargets(result.clearedReports);
	}

	/** A disabled or deleted user stops all of their chat accounts (doc/design/channels.md "Accounts"). */
	async detachUser(userId: string): Promise<void> {
		const result = await unlinkUserAccounts(this.#options.db, userId);
		this.#presence.forget(userId);
		for (const row of result.accounts) {
			void this.#options.audit.record({
				actor: { type: "system", id: "channels" },
				action: "channel_account.unlinked",
				target: { type: "channel_account", id: row.id },
				detail: { channel_account: row.id, platform: row.platform, reason: "user_disabled" },
			});
		}
		this.#auditClearedReportTargets(result.clearedReports);
	}

	/** Records that an unlinked account cleared a schedule's report target (doc/design/scheduling.md "Reports"). */
	#auditClearedReportTargets(cleared: readonly import("./store.ts").ClearedReportTarget[]): void {
		for (const target of cleared) {
			void this.#options.audit.record({
				actor: { type: "system", id: "channels", onBehalfOfUserId: target.ownerUserId },
				action: "schedule.updated",
				target: { type: "schedule", id: target.scheduleId },
				detail: { report: null, report_cleared: "account_unlinked" },
			});
		}
	}

	// ---- inbound ----

	async #onMessage(row: ChannelRow, message: import("./model.ts").InboundMessage): Promise<void> {
		const adapter = this.#adapters.get(row.name)?.adapter;
		if (!adapter) return;
		const target: ChannelTarget = { chatId: message.chatId };
		const command = parseCommand(message.text);
		if (command !== undefined) {
			const sender = await this.#commands.runCommand(adapter, row, message, command, target);
			if (sender) {
				await this.#deliverMessage(row, message, sender.user, adapter, target, sender.locale);
				return;
			}
			const account = await accountByPlatform(this.#options.db, row.id, adapter.platform, message.platformUserId);
			// A command never sends its attachments: they are not downloaded, and the user is told so.
			if (message.files.length > 0) {
				const locale = account
					? await this.#localeForAccount(account, message.languageCode)
					: localeFromLanguageCode(message.languageCode);
				await adapter.sendText(target, messagesFor(locale).filesNotSent);
			}
			if (account) await this.#rememberLanguage(account, message.languageCode);
			return;
		}
		const account = await accountByPlatform(this.#options.db, row.id, adapter.platform, message.platformUserId);
		if (!account) {
			await this.#commands.replyUnlinked(adapter, row, message);
			return;
		}
		await this.#rememberLanguage(account, message.languageCode);
		const user = await this.#sessionUser(account);
		if (!user) {
			await this.#commands.replyUnlinked(adapter, row, message);
			return;
		}
		const locale = await this.#localeForAccount(account, message.languageCode);
		await this.#deliverMessage(row, message, user, adapter, target, locale);
	}

	async #deliverMessage(
		row: ChannelRow,
		message: import("./model.ts").InboundMessage,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		locale: UserSettingsLocale,
	): Promise<void> {
		const m = messagesFor(locale);
		if (message.text === null && message.files.length === 0) {
			await adapter.sendText(target, m.unsupported);
			return;
		}
		// Files go to the library before a session exists, so a failed upload leaves no empty session.
		let attachments: Awaited<ReturnType<typeof resolveAttachments>> | undefined;
		if (message.files.length > 0) {
			try {
				attachments = await this.#downloadAttachments(user, message.files, adapter);
			} catch (err) {
				const text =
					err instanceof FileTooLargeError
						? m.fileTooLarge(formatBytes(err.maxBytes))
						: m.couldNotSaveFile(errorText(err));
				await adapter.sendText(target, text);
				return;
			}
		}
		const found = await this.#threadFor(row, message, user, adapter, target, locale);
		if (!found) return;
		const thread =
			found.draft === null
				? found.thread
				: await this.#startDraftSession(row, found.thread, found.draft, user, adapter, target, locale);
		if (!thread || thread.session_id === null) return;
		await this.#watcher.ensureWatcher(thread.session_id);
		await this.#submitMessage(row, thread, user, message, attachments, adapter, target, locale);
	}

	async #submitMessage(
		row: ChannelRow,
		thread: ChannelThreadRow,
		user: SessionUser,
		message: import("./model.ts").InboundMessage,
		attachments: Awaited<ReturnType<typeof resolveAttachments>> | undefined,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		locale: UserSettingsLocale,
	): Promise<void> {
		if (thread.session_id === null) return;
		try {
			const text = message.text ?? "";
			// The thread is the source only while its account belongs to the owner; a shared user's message
			// counts as the WebUI, so notifications keep following the owner.
			const owner = await sessionOwner(this.#options.db, thread.session_id);
			const session = await this.#options.db
				.selectFrom("sessions")
				.select(["state", "waiting_kind"])
				.where("id", "=", thread.session_id)
				.executeTakeFirst();
			const busy = session !== undefined && session.state !== "idle";
			// A chat message cannot wait in a queue the chat does not show, so when this one cannot join the run,
			// the chat is told instead (doc/design/agent-runtime.md "Message delivery").
			if (busy && (owner !== user.userId || session.waiting_kind === "quota")) {
				await adapter.sendText(target, messagesFor(locale).cannotInterject);
				return;
			}
			// The waits the run reaches its next step through: they settle now, and the queued message is placed
			// at the boundary their rejection produces (doc/design/agent-runtime.md "Message delivery").
			const waits =
				busy && owner === user.userId
					? await sessionDecisionWaits(this.#options.db, this.#options.terminals, user.userId, thread.session_id)
					: [];
			await this.#options.runtime.submit(
				thread.session_id,
				user,
				text,
				`channel:${row.id}:${message.dedupeKey ?? message.updateId}`,
				{
					lastUsedFrom: owner === user.userId ? thread.id : "web",
					...(attachments
						? {
								content: attachmentContent(text, attachments.blocks),
								attachments: attachments.attachments,
							}
						: {}),
				},
			);
			await this.#approvals.rejectInterruptedWaits(waits, user, {
				channel: row.name,
				platform: adapter.platform,
				threadId: thread.id,
			});
		} catch (err) {
			await adapter.sendText(target, messagesFor(locale).couldNotSendMessage(errorText(err)));
		}
	}

	async #threadFor(
		row: ChannelRow,
		message: import("./model.ts").InboundMessage,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		locale: UserSettingsLocale,
	): Promise<{ thread: ChannelThreadRow; draft: ChannelDraft | null } | undefined> {
		const existing = await channelThread(this.#options.db, row.id, adapter.platform, message.chatId);
		let previous: { sessionId: string; reason: "archived" | "unavailable" } | undefined;
		if (existing) {
			if (existing.session_id === null) {
				// A draft waits for its first ordinary message to create the session it starts.
				const draft = parseThreadDraft(existing.draft);
				if (draft) return { thread: existing, draft };
			} else {
				const session = await this.#options.runtime.getSession(existing.session_id);
				if (session && session.ownerUserId === user.userId && session.status === "active") {
					return { thread: existing, draft: null };
				}
				previous = {
					sessionId: existing.session_id,
					reason: session?.status === "archived" ? "archived" : "unavailable",
				};
			}
		}
		const thread = await this.#createSessionThread(row, user, adapter, target, locale, previous);
		return thread ? { thread, draft: null } : undefined;
	}

	/** A new session's settings from the user's defaults; the chat no longer has defaults of its own. */
	async #sessionDefaults(user: SessionUser): Promise<ResolvedNewSessionDefaults & { rulePreset: RulePreset }> {
		const settings = await getUserSettings(this.#options.db, user.userId);
		const resolved = resolveNewSessionDefaults(
			this.#options.models.available(),
			settings,
			this.#options.runtime.modelPresets.get("session").model,
		);
		return { ...resolved, rulePreset: settings.defaultRulePreset ?? "ask" };
	}

	/** Creates a session directly, for a chat with no thread at all or a thread whose session went away. */
	async #createSessionThread(
		row: ChannelRow,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		locale: UserSettingsLocale,
		previous?: { sessionId: string; reason: "archived" | "unavailable" },
	): Promise<ChannelThreadRow | undefined> {
		const m = messagesFor(locale);
		const defaults = await this.#sessionDefaults(user);
		if (!defaults.model) {
			await adapter.sendText(target, m.noDefaultModel);
			return undefined;
		}
		try {
			const session = await this.#options.runtime.createSession(user, {
				model: defaults.model,
				rulePreset: defaults.rulePreset,
			});
			const thread = await bindThread(this.#options.db, {
				channelId: row.id,
				platform: adapter.platform,
				chatId: target.chatId,
				sessionId: session.id,
			});
			if (previous) await this.#watcher.releaseReplacedBinding(previous.sessionId, row.name, target);
			await this.#announceSession(adapter, target, session.id, m, previous?.reason);
			return thread;
		} catch (err) {
			await adapter.sendText(target, m.couldNotStartSession(errorText(err)));
			return undefined;
		}
	}

	/** Starts the session a draft holds, with its model, thinking level, rule preset and disabled extensions. */
	async #startDraftSession(
		row: ChannelRow,
		thread: ChannelThreadRow,
		draft: ChannelDraft,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		locale: UserSettingsLocale,
	): Promise<ChannelThreadRow | undefined> {
		const m = messagesFor(locale);
		let model = draft.model;
		try {
			const ref = { provider: model.provider, modelId: model.modelId };
			// Keep the draft's chosen level when it is still available.
			model = this.#options.models.resolveRef(ref, model.thinkingLevel);
		} catch {
			// The draft's model is gone: fall back to the defaults the WebUI would open with.
			const defaults = await this.#sessionDefaults(user);
			if (!defaults.model) {
				await adapter.sendText(target, m.noDefaultModel);
				return undefined;
			}
			model = defaults.model;
		}
		const availableExtensions = (await extensionsForUser(this.#options.db, user.userId)).map((row) => row.name);
		const disabledExtensions = draft.disabledExtensions.filter((name) => availableExtensions.includes(name));
		try {
			const session = await this.#options.runtime.createSession(user, {
				model,
				rulePreset: draft.rulePreset,
			});
			if (disabledExtensions.length > 0) {
				await this.#options.runtime.configure(session.id, { disabledExtensions });
			}
			const bound = await bindThread(this.#options.db, {
				channelId: row.id,
				platform: adapter.platform,
				chatId: thread.chat_id,
				sessionId: session.id,
			});
			await this.#announceSession(adapter, target, session.id, m);
			return bound;
		} catch (err) {
			await adapter.sendText(target, m.couldNotStartSession(errorText(err)));
			return undefined;
		}
	}

	/** The one notice every session a chat starts sends; `previous` says why the old thread was replaced. */
	async #announceSession(
		adapter: ChannelAdapter,
		target: ChannelTarget,
		sessionId: string,
		m: BotMessages,
		previous?: "archived" | "unavailable",
	): Promise<void> {
		const prefix =
			previous === "archived" ? m.previousArchived : previous === "unavailable" ? m.previousUnavailable : "";
		const body = m.newSessionStarted(this.#sessionLink(sessionId));
		await adapter.sendText(target, prefix === "" ? body : `${prefix}\n\n${body}`);
	}

	async #downloadAttachments(
		user: SessionUser,
		files: readonly import("./model.ts").InboundFile[],
		adapter: ChannelAdapter,
	): Promise<Awaited<ReturnType<typeof resolveAttachments>>> {
		const backend = this.#options.libraryBackend;
		if (!backend) throw new UserError("this crhs has no library backend");
		const library = await findUserLibrary(this.#options.db, user.userId);
		if (!library) throw new UserError("the user has no library");
		const now = new Date();
		const downloaded: { library: string; path: string }[] = [];
		for (const file of files) {
			const content = await adapter.downloadFile(file, { maxBytes: library.row.max_file_bytes });
			const fallback = file.fileId.replace(/[^A-Za-z0-9._-]/g, "_") || `${newId()}.bin`;
			const name = fileBaseName(content.name || file.name || fallback, fallback);
			const path = validateLibraryPath(`attachments/${monthPath(now)}/${name}`);
			const upload = beginLibraryUpload(this.#options.db, backend, {
				library: library.row,
				path,
				overwrite: false,
				rename: true,
				createdBy: user.userId,
			});
			try {
				await upload.write(content.bytes);
				await upload.finish();
				const { file: saved } = await upload.commit();
				downloaded.push({ library: libraryRef(library.row, library.ownerName), path: saved.path });
			} catch (err) {
				await upload.discard();
				throw err;
			}
		}
		const limits = this.#options.settings?.current().attachments ?? {
			inlineTextBytes: DEFAULT_ATTACHMENT_INLINE_TEXT_BYTES,
			inlineTotalBytes: DEFAULT_ATTACHMENT_INLINE_TOTAL_BYTES,
		};
		return resolveAttachments(
			this.#options.db,
			backend,
			user,
			downloaded.map((entry) => ({ library: entry.library, path: entry.path })),
			limits,
		);
	}

	// ---- outbound and notifications ----

	/** Resolves once the session's queued event batches are handled (tests). */
	async sessionEventsSettled(sessionId: string): Promise<void> {
		await this.#watcher.sessionEventsSettled(sessionId);
	}

	/** The owner's default notification account while they are offline in the WebUI. */
	async #routeForOwner(owner: string): Promise<Route | undefined> {
		if (this.#presence.online(owner)) return undefined;
		const fallback = await defaultNotificationAccount(this.#options.db, owner);
		if (!fallback) return undefined;
		const entry = this.#adapters.get(fallback.channel.name);
		if (!entry) return undefined;
		return {
			adapterName: entry.row.name,
			adapter: entry.adapter,
			target: { chatId: fallback.account.platform_chat_id ?? fallback.account.platform_user_id },
			thread: undefined,
			notification: true,
			channelRow: entry.row,
			account: fallback.account,
		};
	}

	/** Where a session's notifications go (doc/design/channels.md "Notifications"). */
	async #routeForSession(sessionId: string): Promise<Route | undefined> {
		const owner = await sessionOwner(this.#options.db, sessionId);
		if (!owner) return undefined;
		const last = await lastUsedFrom(this.#options.db, sessionId);
		if (last !== null && last !== "web") {
			const thread = await threadById(this.#options.db, last);
			// The source must be a main chat that is still linked to the session owner.
			if (thread && thread.session_id === sessionId) {
				const route = await this.#routeForThread(thread, owner);
				if (route) return route;
			}
		}
		return this.#routeForOwner(owner);
	}

	async #routeForThread(thread: ChannelThreadRow, owner: string): Promise<Route | undefined> {
		for (const entry of this.#adapters.values()) {
			if (entry.row.id !== thread.channel_id) continue;
			const account = await this.#options.db
				.selectFrom("channel_accounts")
				.selectAll()
				.where("channel_id", "=", thread.channel_id)
				.where("platform", "=", thread.platform)
				.where((eb) =>
					eb.or([eb("platform_chat_id", "=", thread.chat_id), eb("platform_user_id", "=", thread.chat_id)]),
				)
				.executeTakeFirst();
			if (!account || account.user_id !== owner) continue;
			return {
				adapterName: entry.row.name,
				adapter: entry.adapter,
				target: { chatId: thread.chat_id },
				thread,
				channelRow: entry.row,
				account,
			};
		}
		return undefined;
	}

	// ---- runtime notifications ----

	async #stateChanged(sessionId: string): Promise<void> {
		try {
			await this.#watcher.markChatReplyRead(sessionId);
		} catch (err) {
			log.error("marking session {sessionId} read failed: {error}", { sessionId, error: err });
		}
		await this.#approvals.refreshWaits(sessionId);
	}

	/**
	 * An approval changed for an actor that may have no session (an API token, a schedule, a user acting
	 * directly). Session work follows its root's normal sync; anything else runs the orphan sweep.
	 */
	async #approvalChanged(actorId: string): Promise<void> {
		const session = await this.#options.db
			.selectFrom("sessions")
			.select("id")
			.where("id", "=", actorId)
			.executeTakeFirst();
		if (session) {
			await this.#stateChanged(session.id);
			return;
		}
		await this.#approvals.refreshOrphanWaits();
	}

	/** Re-reads a session's waiting approvals and quota waits (its state change, or a test setup). */
	async refreshWaits(sessionId: string): Promise<void> {
		await this.#stateChanged(sessionId);
	}

	/** Re-reads every waiting approval, including those without a session (a test or manual sync). */
	async refreshAllWaits(): Promise<void> {
		await this.#approvals.refreshAllWaits();
	}

	// ---- scheduled-run reports ----

	/**
	 * Sends a finished scheduled run's report to the account chosen on the schedule (doc/design/scheduling.md
	 * "Reports"). It is best effort like every other channel message: a failure is logged and nothing retries.
	 */
	async reportScheduleRun(input: ScheduleReportInput): Promise<void> {
		const account = await this.#reportAccount(input.ownerUserId, input.reportAccountId);
		if (!account) {
			log.error("report account {reportAccountId} for schedule {scheduleId} is gone", {
				reportAccountId: input.reportAccountId,
				scheduleId: input.scheduleId,
			});
			return;
		}
		const entry = this.#adapters.get(account.channel.name);
		if (!entry) {
			log.error("report channel {channelName} is not running", { channelName: account.channel.name });
			return;
		}
		const locale = botLocale(await this.#userLocale(account.account.user_id), account.account.language_code);
		const m = messagesFor(locale);
		const pieces = [
			m.reportStatus(input.scheduleName, input.status, formatReportTime(input.fireTime, input.timezone, locale)),
		];
		let title = input.scheduleName;
		let link: string | null = null;
		if (input.sessionId !== null) {
			title = await this.#sessionTitle(input.sessionId, locale);
			link = this.#sessionLink(input.sessionId);
			try {
				const report = await this.#options.runtime.runReport(input.sessionId);
				if (report.reply !== null) {
					pieces.push(report.reply);
					for (const delivery of report.deliveries) {
						pieces.push(m.fileOffered(delivery.name, this.#watcher.deliveryLink(delivery.source)));
					}
				}
			} catch (err) {
				log.error("reading the report of session {sessionId} failed: {error}", {
					sessionId: input.sessionId,
					error: err,
				});
			}
		}
		if (input.status === "failed" && input.reason !== null) pieces.push(m.reportError(input.reason));
		const buttonsOn = entry.adapter.capabilities.buttons;
		// A surface without buttons carries the session link in the text instead (as the default-account notice does).
		if (!buttonsOn && link !== null) pieces.push(m.openSessionLink(link));
		// A report for a run that never got a session names no session; otherwise it is the usual notice form.
		const body = input.sessionId === null ? pieces.join("\n\n") : m.sessionBody(title, pieces.join("\n\n"));
		const buttons =
			buttonsOn && input.sessionId !== null
				? [[{ text: m.openSession, data: `switch:${input.sessionId}` }]]
				: undefined;
		try {
			await entry.adapter.sendText(
				{ chatId: account.account.platform_chat_id ?? account.account.platform_user_id },
				body,
				buttons === undefined ? {} : { buttons },
			);
		} catch (err) {
			log.error("sending the report of schedule {scheduleId} failed: {error}", {
				scheduleId: input.scheduleId,
				error: err,
			});
			return;
		}
		if (input.sessionId === null) return;
		try {
			await this.#watcher.markChatReplyRead(input.sessionId, true);
		} catch (err) {
			log.error("marking session {sessionId} read failed: {error}", { sessionId: input.sessionId, error: err });
		}
	}

	/** The schedule owner's own linked account and its enabled channel, for a report. */
	async #reportAccount(
		ownerUserId: string,
		accountId: string,
	): Promise<{ account: ChannelAccountRow; channel: ChannelRow } | undefined> {
		const account = await this.#options.db
			.selectFrom("channel_accounts")
			.selectAll()
			.where("id", "=", accountId)
			.where("user_id", "=", ownerUserId)
			.executeTakeFirst();
		if (!account) return undefined;
		const channel = await this.#options.db
			.selectFrom("channels")
			.selectAll()
			.where("id", "=", account.channel_id)
			.where("enabled", "=", 1)
			.executeTakeFirst();
		return channel ? { account, channel } : undefined;
	}

	/** Test-only: whether a runtime event watch is held for the session. */
	watchesSession(sessionId: string): boolean {
		return this.#watcher.watchesSession(sessionId);
	}

	/** Test-only: how many unlinked senders are remembered as answered; the set is bounded. */
	unlinkedReplyCount(): number {
		return this.#commands.unlinkedReplyCount();
	}

	// ---- helpers ----

	async #sessionUser(account: ChannelAccountRow): Promise<SessionUser | undefined> {
		const user = await this.#options.db
			.selectFrom("users")
			.select(["id", "username", "kind", "status"])
			.where("id", "=", account.user_id)
			.executeTakeFirst();
		if (user?.status !== "active") return undefined;
		return {
			sessionId: `channel:${account.id}`,
			userId: user.id,
			username: user.username,
			kind: user.kind,
		};
	}

	/** A user's stored locale; null means their platform's language or English decides. */
	async #userLocale(userId: string): Promise<UserSettingsLocale | null> {
		return (await getUserSettings(this.#options.db, userId)).locale;
	}

	/**
	 * Whether assistant text, delivered-file links, progress and turn failures may be pushed for this session
	 * (doc/design/channels.md "Notifications"). A session whose latest user message has no source is a scheduled
	 * run nobody has written in since: its text is not pushed anywhere, only requests that need the user are.
	 * Once the owner writes in it from the WebUI or a chat, its source is set and normal rules apply again.
	 */
	async #textPushAllowed(sessionId: string): Promise<boolean> {
		return (await lastUsedFrom(this.#options.db, sessionId)) !== null;
	}

	/**
	 * Keeps the account's most recently reported platform language (doc/design/channels.md "Messages"), so a
	 * pushed approval or answer can follow it when the user has no saved locale. Only a change writes.
	 */
	async #rememberLanguage(account: ChannelAccountRow, languageCode: string | null | undefined): Promise<void> {
		if (!languageCode || account.language_code === languageCode) return;
		await this.#options.db
			.updateTable("channel_accounts")
			.set({ language_code: languageCode })
			.where("id", "=", account.id)
			.execute();
		account.language_code = languageCode;
	}

	async #localeForAccount(
		account: ChannelAccountRow,
		languageCode: string | null | undefined,
	): Promise<UserSettingsLocale> {
		return botLocale(await this.#userLocale(account.user_id), languageCode);
	}

	#sessionLink(sessionId: string): string | null {
		return this.#webUrl(`/sessions/${sessionId}`);
	}

	async #sessionTitle(sessionId: string, locale: UserSettingsLocale): Promise<string> {
		const session = await this.#options.runtime.getSession(sessionId);
		return clip(displaySessionTitle(session?.title, messagesFor(locale)), 80);
	}

	#webUrl(path: string): string | null {
		const base = this.#options.settings?.current().publicUrl ?? this.#options.publicUrl ?? null;
		if (!base) return null;
		return `${base.replace(/\/+$/, "")}${path}`;
	}

	// ---- admin operations used by the routes ----

	async saveChannel(user: SessionUser, name: string, input: import("./store.ts").ChannelInput): Promise<ChannelView> {
		const { row, created } = await saveChannelRow(this.#options.db, this.#options.masterKey, name, input);
		await this.reload(name);
		void this.#options.audit.record({
			actor: userActor(user),
			action: created ? "channel.created" : "channel.updated",
			target: { type: "channel", id: row.id },
			detail: { name: row.name, kind: row.kind, enabled: row.enabled === 1 },
		});
		return channelView(row, this.status(name));
	}

	async deleteChannel(user: SessionUser, name: string): Promise<void> {
		const result = await this.#serialized(name, async () => {
			const deleted = await deleteChannelRow(this.#options.db, name);
			await this.#removeNow(name);
			return deleted;
		});
		void this.#options.audit.record({
			actor: userActor(user),
			action: "channel.deleted",
			target: { type: "channel", id: result.channel.id },
			detail: { name: result.channel.name, kind: result.channel.kind },
		});
		this.#auditClearedReportTargets(result.clearedReports);
	}
}
