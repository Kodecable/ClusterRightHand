/**
 * Session event watching, streaming progress drafts, fallback status messages, and final reply
 * delivery for chat channels (doc/design/channels.md "Messages" and "Notifications").
 *
 * Extracted from `ChannelManager` so all watcher, backlog-coalescing, draft keepalive, and
 * unread-mark state lives in one cohesive collaborator while `ChannelManager` remains the single
 * owner of adapters and routing.
 */
import { randomInt } from "node:crypto";
import type { EntryRecord, JobNotice, UserSettingsLocale } from "@crh/api";
import type { AgentRuntime, SessionEvent } from "../agent/runtime.ts";
import { TREE_STATE } from "../agent/session-list.ts";
import { getServerLogger } from "../logging/logging.ts";
import { rootSessionIdOf } from "../sessions/session-chain.ts";
import type { Db } from "../storage/db.ts";
import { getUserSettings } from "../users/settings.ts";
import { KeyedQueue } from "../util/keyed-queue.ts";
import { SingleFlight } from "../util/single-flight.ts";
import { type BotMessages, botLocale, messagesFor } from "./messages.ts";
import type { ChannelAdapter, ChannelButton, ChannelTarget, GenerationStopped } from "./model.ts";
import {
	accountByPlatform,
	type ChannelAccountRow,
	type ChannelRow,
	type ChannelThreadRow,
	channelThread,
	sessionOwner,
	threadsForSession,
} from "./store.ts";

const log = getServerLogger("channels");

export interface ChannelRoute {
	adapterName: string;
	adapter: ChannelAdapter;
	target: ChannelTarget;
	thread: ChannelThreadRow | undefined;
	/** True when this is a default notification route rather than the session's source chat thread. */
	notification?: boolean;
	channelRow: ChannelRow;
	account: ChannelAccountRow;
}

interface DraftState {
	draftId: number;
	/** Where the draft is shown; a real message there clears it. */
	adapterName: string;
	target: ChannelTarget;
	lastSentAt: number;
	lastText: string;
	/** The status of the current step. */
	step: string;
	/** The turn's last message went out; the draft is not shown again until progress does. */
	suppressed: boolean;
	/** Re-sends the shown status before the draft expires; absent while nothing is shown. */
	keepalive?: ReturnType<typeof setTimeout>;
}

/** A fallback progress message for a platform without drafts. */
interface StatusState {
	adapterName: string;
	target: ChannelTarget;
	messageId: string;
	lastSentAt: number;
	lastText: string;
}

interface RunState {
	deliveries: { name: string; source: string }[];
	/** Deliveries already sent in this run, keyed by source and path. */
	seen: Set<string>;
}

/**
 * How many event batches one session may queue before the watcher coalesces them. A slow platform send
 * (a retry loop, a stalled API) holds the session's queue while the runtime keeps committing; left
 * alone it would grow with the run (doc/design/channels.md "Messages").
 */
const MAX_PENDING_EVENT_BATCHES = 100;

/**
 * The event types the chat watcher acts on. It sends the final message at message_end, shows progress
 * from run/message/tool starts, collects delivered files at tool_execution_end and cleans up at
 * run_end; approvals reach the manager through its own approval hook, not through the stream.
 */
const CHAT_EVENT_TYPES: ReadonlySet<SessionEvent["type"]> = new Set([
	"run_start",
	"run_end",
	"message_start",
	"message_end",
	"tool_execution_start",
	"tool_execution_end",
	"auto_retry_start",
]);

/** The events of queued batches that still matter, in order: what a coalesced backlog keeps. */
export function coalesceSessionEvents(batches: readonly (readonly SessionEvent[])[]): SessionEvent[] {
	const kept: SessionEvent[] = [];
	for (const batch of batches) {
		for (const event of batch) {
			if (CHAT_EVENT_TYPES.has(event.type)) kept.push(event);
		}
	}
	return kept;
}

export interface ChannelSessionWatcherOptions {
	db: Db;
	runtime: AgentRuntime;
	progressIntervalMs: number;
	draftKeepaliveMs: number;
	now: () => number;
	isStopped: () => boolean;
	adapterFor: (name: string) => ChannelAdapter | undefined;
	routeForSession: (sessionId: string) => Promise<ChannelRoute | undefined>;
	textPushAllowed: (sessionId: string) => Promise<boolean>;
	userLocale: (userId: string) => Promise<UserSettingsLocale | null>;
	sessionTitle: (sessionId: string, locale: UserSettingsLocale) => Promise<string>;
	webUrl: (path: string) => string | null;
}

export class ChannelSessionWatcher {
	readonly #options: ChannelSessionWatcherOptions;
	readonly #watchers = new Map<string, () => void>();
	readonly #watchStarts = new SingleFlight<void>();
	/** Each watched session's event batches, handled one after another. */
	readonly #eventQueue = new KeyedQueue("channel event queue");
	/** The batches waiting for their session's drain; coalesced once too many pile up. */
	readonly #eventBacklog = new Map<string, SessionEvent[][]>();
	readonly #runs = new Map<string, RunState>();
	/** Sessions whose final answer or report reached the owner's chat, until the read mark lands after the run's reply. */
	readonly #chatReplies = new Set<string>();
	readonly #drafts = new Map<string, DraftState>();
	readonly #draftSends = new KeyedQueue("channel draft sends");
	readonly #statuses = new Map<string, StatusState>();
	#draftSeq = randomInt(1, 2 ** 31 - 1);

	constructor(options: ChannelSessionWatcherOptions) {
		this.#options = options;
	}

	/**
	 * Telegram clears a private chat's draft when the bot sends a real message there. Wrapping `sendText`
	 * makes every send path re-show the draft it cleared, without each caller having to remember it. The
	 * replacement gets a new id, so it is a new preview rather than an update of the ended one.
	 */
	wrapAdapterSends(adapter: ChannelAdapter): void {
		const sendText = adapter.sendText.bind(adapter);
		adapter.sendText = async (target, text, options) => {
			if (this.#options.isStopped()) return sendText(target, text, options);
			const cleared: [string, DraftState][] = [];
			for (const [sessionId, draft] of this.#drafts) {
				if (this.#options.adapterFor(draft.adapterName) !== adapter) continue;
				if (draft.target.chatId !== target.chatId) continue;
				draft.draftId = this.#nextDraftId();
				cleared.push([sessionId, draft]);
			}
			const sent = await sendText(target, text, options);
			for (const [sessionId] of cleared) await this.#resendDraft(sessionId);
			return sent;
		};
	}

	/** Stop updates but keep live draft IDs available to handlers still running in the adapters. */
	stopWatching(): void {
		for (const stop of [...this.#watchers.values()]) {
			try {
				stop();
			} catch (err: unknown) {
				log.debug("stopping session watcher during shutdown failed: {error}", { error: err });
			}
		}
		this.#watchers.clear();
		for (const draft of this.#drafts.values()) this.#clearDraftKeepalive(draft);
	}

	clearProgressState(): void {
		this.#drafts.clear();
		this.#statuses.clear();
	}

	/** True while the watcher holds a live runtime watch for this session (tests). */
	watchesSession(sessionId: string): boolean {
		return this.#watchers.has(sessionId);
	}

	/** Resolves once the session's queued event batches are handled (tests). */
	async sessionEventsSettled(sessionId: string): Promise<void> {
		await this.#eventQueue.tail(sessionId);
	}

	async ensureWatcher(sessionId: string): Promise<void> {
		if (this.#watchers.has(sessionId) || this.#options.isStopped()) return;
		const starting = this.#watchStarts.current(sessionId);
		if (starting) return starting;
		return this.#watchStarts.run(sessionId, async () => {
			try {
				// Batches of one session are handled in order through our own queue, and the callback
				// returns at once so a slow platform send never stalls the runtime's watch loop.
				const stop = await this.#options.runtime.watch(sessionId, (events) => {
					this.#queueSessionEvents(sessionId, events);
				});
				if (this.#options.isStopped()) {
					stop();
					return;
				}
				this.#watchers.set(sessionId, stop);
			} catch (err) {
				if (!this.#options.runtime.closing) log.error("watching a session failed: {error}", { error: err });
			}
		});
	}

	/** Clears the old session's progress in this chat before the confirmation message clears its Telegram draft. */
	async releaseReplacedBinding(sessionId: string, adapterName: string, target: ChannelTarget): Promise<void> {
		await this.#eventQueue.run(sessionId, async () => {
			const draft = this.#drafts.get(sessionId);
			if (draft?.adapterName === adapterName && draft.target.chatId === target.chatId) {
				this.dropDraft(sessionId);
			}
			await this.#draftSends.tail(sessionId);
			const status = this.#statuses.get(sessionId);
			if (status?.adapterName === adapterName && status.target.chatId === target.chatId) {
				await this.#clearProgress(sessionId);
			}
			await this.releaseWatcherIfUnused(sessionId);
		});
	}

	/**
	 * Drops a session's event watch once nothing needs it any more: no chat thread points at the session and the
	 * watcher holds no run or draft for it. Watches are otherwise kept for the life of the process.
	 */
	async releaseWatcherIfUnused(sessionId: string): Promise<void> {
		if (this.#runs.has(sessionId) || this.#drafts.has(sessionId) || !this.#watchers.has(sessionId)) return;
		const starting = this.#watchStarts.current(sessionId);
		if (starting) await starting;
		if (!this.#watchers.has(sessionId) || this.#runs.has(sessionId) || this.#drafts.has(sessionId)) return;
		if ((await threadsForSession(this.#options.db, sessionId)).length > 0) return;
		const stop = this.#watchers.get(sessionId);
		if (!stop) return;
		this.#watchers.delete(sessionId);
		try {
			stop();
		} catch (err: unknown) {
			// Best-effort teardown when detaching an already-closing watcher; log at debug for diagnostics.
			log.debug("releasing session watcher for {sessionId} failed: {error}", { sessionId, error: err });
		}
	}

	/** Releases every watch whose session no thread references any more, after a channel's threads went away. */
	async releaseUnusedWatchers(): Promise<void> {
		for (const sessionId of [...this.#watchers.keys()]) await this.releaseWatcherIfUnused(sessionId);
	}

	/**
	 * Sends one completion-notice line per finished job where the session's text goes, rendered from the
	 * server-built `JobNotice` (doc/design/channels.md "Notifications"). It uses the ordinary text route, so a scheduled
	 * run's session sends nothing, and it never marks the session read.
	 */
	async sendJobNotices(sessionId: string, notices: readonly JobNotice[]): Promise<void> {
		for (const notice of notices) {
			await this.#send(sessionId, (m) => m.jobNotice(notice));
		}
	}

	/** Forgets a run's draft and stops its keep-alive. */
	dropDraft(sessionId: string): void {
		const draft = this.#drafts.get(sessionId);
		if (!draft) return;
		this.#clearDraftKeepalive(draft);
		this.#drafts.delete(sessionId);
	}

	/**
	 * Marks a tree read for its owner once its final answer or scheduled-run report reached the owner's chat
	 * (doc/design/channels.md "Messages").
	 */
	async markChatReplyRead(sessionId: string, delivered = false): Promise<void> {
		if (delivered) this.#chatReplies.add(sessionId);
		else if (!this.#chatReplies.has(sessionId)) return;
		const db = this.#options.db;
		const rootId = (await rootSessionIdOf(db, sessionId)) ?? sessionId;
		const tree = await db
			.selectFrom("sessions")
			.select(TREE_STATE.as("state"))
			.where("id", "=", rootId)
			.executeTakeFirst();
		if (tree?.state === "running") return;
		this.#chatReplies.delete(sessionId);
		if (tree?.state !== "idle") return;
		await db
			.updateTable("sessions")
			.set({ owner_read_at: new Date().toISOString() })
			.where("id", "=", rootId)
			.execute();
		this.#options.runtime.sessionList.publishSession(rootId);
	}

	async onGenerationStopped(row: ChannelRow, stop: GenerationStopped): Promise<void> {
		const adapter = this.#options.adapterFor(row.name);
		if (!adapter) return;
		const thread = await channelThread(this.#options.db, row.id, adapter.platform, stop.chatId);
		if (!thread || thread.session_id === null) return;
		const sessionId = thread.session_id;
		const draft = this.#drafts.get(sessionId);
		const live =
			draft !== undefined &&
			stop.draftId !== null &&
			draft.draftId === stop.draftId &&
			draft.adapterName === row.name &&
			draft.target.chatId === stop.chatId &&
			!draft.suppressed &&
			this.#runs.has(sessionId);
		if (!live) {
			const seen = draft
				? `live draft ${draft.draftId} in ${draft.adapterName}:${draft.target.chatId}${draft.suppressed ? ", suppressed" : ""}`
				: "no live draft";
			log.info(
				"ignoring a generation stop for draft {draftId} in {channel}:{chatId} on session {sessionId}: {seen}{runSuffix}",
				{
					draftId: stop.draftId ?? "?",
					channel: row.name,
					chatId: stop.chatId,
					sessionId,
					seen,
					runSuffix: this.#runs.has(sessionId) ? "" : ", no run",
				},
			);
			return;
		}
		const owner = await sessionOwner(this.#options.db, sessionId);
		if (!owner) return;
		const presser = await accountByPlatform(this.#options.db, row.id, adapter.platform, stop.platformUserId);
		if (!presser || presser.user_id !== owner) return;
		const userRow = await this.#options.db
			.selectFrom("users")
			.select(["id", "username", "kind", "status"])
			.where("id", "=", owner)
			.executeTakeFirst();
		if (userRow?.status !== "active") return;
		const locale = botLocale(await this.#options.userLocale(owner), presser.language_code);
		const m = messagesFor(locale);
		try {
			await this.#options.runtime.abort(
				sessionId,
				{
					sessionId: `channel:${thread.id}`,
					userId: userRow.id,
					username: userRow.username,
					kind: userRow.kind,
				},
				{
					source: "channel_draft_stop",
					channel: row.name,
					platform: adapter.platform,
					accountId: presser.id,
					threadId: thread.id,
				},
			);
			await adapter.sendText({ chatId: stop.chatId }, m.stopped);
		} catch (err) {
			log.error("stopping a turn from a draft failed: {error}", { error: err });
		}
	}

	#queueSessionEvents(sessionId: string, events: SessionEvent[]): void {
		const backlog = this.#eventBacklog.get(sessionId);
		if (backlog) {
			backlog.push(events);
			if (backlog.length > MAX_PENDING_EVENT_BATCHES) {
				const kept = coalesceSessionEvents(backlog);
				backlog.length = 0;
				backlog.push(kept);
			}
			return;
		}
		this.#eventBacklog.set(sessionId, [events]);
		void this.#eventQueue
			.run(sessionId, () => this.#drainSessionEvents(sessionId))
			.catch((err: unknown) => {
				log.error("handling session events failed: {error}", { error: err });
			});
	}

	async #drainSessionEvents(sessionId: string): Promise<void> {
		const backlog = this.#eventBacklog.get(sessionId);
		if (!backlog) return;
		try {
			for (let batch = backlog.shift(); batch !== undefined; batch = backlog.shift()) {
				await this.#onSessionEvents(sessionId, batch);
			}
		} finally {
			this.#eventBacklog.delete(sessionId);
		}
	}

	async #onSessionEvents(sessionId: string, events: SessionEvent[]): Promise<void> {
		for (const event of events) {
			try {
				if (event.type === "run_start") {
					this.#runs.set(sessionId, { deliveries: [], seen: new Set() });
					await this.#showProgress(sessionId, (m) => m.working);
					continue;
				}
				if (event.type === "run_end") {
					const run = this.#runs.get(sessionId);
					this.#runs.delete(sessionId);
					this.dropDraft(sessionId);
					await this.#clearProgress(sessionId);
					if (run) await this.#sendDeliveries(sessionId, run);
					await this.releaseWatcherIfUnused(sessionId);
					continue;
				}
				if (event.type === "message_start" && event.message.role === "assistant") {
					await this.#showProgress(sessionId, (m) => m.thinking);
					continue;
				}
				if (event.type === "tool_execution_start") {
					await this.#showProgress(sessionId, (m) => m.running(event.toolName));
					continue;
				}
				if (event.type === "auto_retry_start") {
					await this.#showProgress(sessionId, (m) => m.retrying(event.attempt));
					continue;
				}
				if (event.type === "message_end") {
					await this.#onMessageEnd(sessionId, event.entry);
					continue;
				}
				if (event.type === "tool_execution_end" && event.entry) {
					this.#collectDelivery(sessionId, event.entry);
				}
			} catch (err) {
				log.error("handling a {eventType} event failed: {error}", { eventType: event.type, error: err });
			}
		}
	}

	async #onMessageEnd(sessionId: string, entry: EntryRecord): Promise<void> {
		const message = entry.model?.[0];
		if (message?.role !== "assistant") return;
		const text = message.content
			.flatMap((block) =>
				block.type === "text" && "text" in block && typeof block.text === "string" ? [block.text] : [],
			)
			.join("");
		if (message.errorMessage) {
			await this.#sendFinal(sessionId, (m) => m.runFailed(message.errorMessage ?? ""));
			return;
		}
		if (text.trim() === "") return;
		if (message.stopReason === "toolUse") await this.#send(sessionId, text);
		else await this.#sendFinal(sessionId, text);
	}

	#collectDelivery(sessionId: string, entry: EntryRecord): void {
		const message = entry.model?.[0];
		if (message?.role !== "toolResult") return;
		const details = message.details;
		if (typeof details !== "object" || details === null || !("delivery" in details)) return;
		const delivery = (details as { delivery?: { name?: unknown; source?: unknown } }).delivery;
		if (!delivery || typeof delivery.name !== "string") return;
		const source = delivery.source as
			| { library?: unknown; libraryId?: unknown; path?: unknown; node?: unknown; nodeId?: unknown }
			| undefined;
		if (!source) return;
		const key = source.library
			? `library:${String(source.library)}:${String(source.path)}`
			: `node:${String(source.node)}:${String(source.path)}`;
		const run = this.#runs.get(sessionId);
		if (!run || run.seen.has(key)) return;
		run.seen.add(key);
		run.deliveries.push({ name: delivery.name, source: this.deliveryLink(source) });
	}

	deliveryLink(source: {
		library?: unknown;
		libraryId?: unknown;
		path?: unknown;
		node?: unknown;
		nodeId?: unknown;
	}): string {
		const path = String(source.path ?? "");
		const search = new URLSearchParams();
		if (source.library !== undefined) {
			if (source.libraryId !== undefined) search.set("libraryId", String(source.libraryId));
			search.set("library", String(source.library));
		} else {
			search.set("nodeId", String(source.nodeId ?? source.node));
		}
		search.set("path", path);
		return this.#options.webUrl(`/download?${search.toString()}`) ?? path;
	}

	async #sendDeliveries(sessionId: string, run: RunState): Promise<void> {
		for (const delivery of run.deliveries) {
			await this.#send(sessionId, (m) => m.fileOffered(delivery.name, delivery.source));
		}
	}

	async #send(
		sessionId: string,
		text: string | ((m: BotMessages) => string),
		options: { buttons?: readonly (readonly ChannelButton[])[] } = {},
	): Promise<ChannelRoute | undefined> {
		if (!(await this.#options.textPushAllowed(sessionId))) return undefined;
		const route = await this.#options.routeForSession(sessionId);
		if (!route) return undefined;
		const locale = botLocale(await this.#options.userLocale(route.account.user_id), route.account.language_code);
		const m = messagesFor(locale);
		const content = typeof text === "function" ? text(m) : text;
		const body =
			route.thread === undefined
				? m.sessionBody(await this.#options.sessionTitle(sessionId, locale), content)
				: content;
		try {
			await route.adapter.sendText(route.target, body, options);
			return route;
		} catch (err) {
			log.error("sending from session {sessionId} failed: {error}", { sessionId, error: err });
			return undefined;
		}
	}

	async #sendFinal(sessionId: string, text: string | ((m: BotMessages) => string)): Promise<void> {
		const draft = this.#drafts.get(sessionId);
		if (draft) {
			draft.suppressed = true;
			this.#clearDraftKeepalive(draft);
		}
		if (await this.#send(sessionId, text)) await this.markChatReplyRead(sessionId, true);
	}

	async #showProgress(sessionId: string, status: (m: BotMessages) => string): Promise<void> {
		if (!(await this.#options.textPushAllowed(sessionId))) return;
		const route = await this.#options.routeForSession(sessionId);
		if (!route?.adapter.capabilities.progress) return;
		const binding =
			route.thread ??
			(await channelThread(this.#options.db, route.channelRow.id, route.adapter.platform, route.target.chatId));
		if (binding?.session_id !== sessionId) return;
		const settings = await getUserSettings(this.#options.db, route.account.user_id);
		if (!settings.showProgress || this.#options.isStopped()) return;
		const locale = botLocale(settings.locale, route.account.language_code);
		const m = messagesFor(locale);
		const text = status(m);
		const now = this.#options.now();
		if (route.adapter.capabilities.drafts && route.adapter.sendDraft) {
			let draft = this.#drafts.get(sessionId);
			if (draft && (draft.adapterName !== route.adapterName || draft.target.chatId !== route.target.chatId)) {
				this.dropDraft(sessionId);
				draft = undefined;
			}
			if (draft) {
				draft.step = text;
				if (draft.suppressed) {
					draft.suppressed = false;
					draft.lastSentAt = 0;
					draft.lastText = "";
				}
			} else {
				draft = {
					draftId: this.#nextDraftId(),
					adapterName: route.adapterName,
					target: route.target,
					lastSentAt: 0,
					lastText: "",
					step: text,
					suppressed: false,
				};
				this.#drafts.set(sessionId, draft);
			}
			if (now - draft.lastSentAt < this.#options.progressIntervalMs) return;
			if (draft.lastText === draft.step) return;
			await this.#sendProgressDraft(sessionId, draft);
			return;
		}
		const existing = this.#statuses.get(sessionId);
		if (existing && now - existing.lastSentAt < this.#options.progressIntervalMs) return;
		if (existing?.lastText === text) return;
		try {
			if (!existing) {
				const sent = await route.adapter.sendText(route.target, text, { disablePreview: true });
				if (this.#options.isStopped()) return;
				this.#statuses.set(sessionId, {
					adapterName: route.adapterName,
					target: route.target,
					messageId: sent.messageId,
					lastSentAt: now,
					lastText: text,
				});
			} else {
				await route.adapter.editText(existing.target, existing.messageId, text, { disablePreview: true });
				existing.lastSentAt = now;
				existing.lastText = text;
			}
		} catch (err) {
			log.error("showing progress failed: {error}", { error: err });
		}
	}

	async #resendDraft(sessionId: string): Promise<void> {
		if (!this.#runs.has(sessionId)) return;
		const draft = this.#drafts.get(sessionId);
		if (draft) await this.#sendProgressDraft(sessionId, draft);
	}

	async #sendProgressDraft(sessionId: string, draft: DraftState): Promise<void> {
		await this.#draftSends.run(sessionId, async () => {
			if (this.#options.isStopped() || this.#drafts.get(sessionId) !== draft || draft.suppressed) return;
			const adapter = this.#options.adapterFor(draft.adapterName);
			if (!adapter?.sendDraft) return;
			const shown = draft.step;
			try {
				await adapter.sendDraft(draft.target, draft.draftId, shown);
				draft.lastSentAt = this.#options.now();
				draft.lastText = shown;
				this.#armDraftKeepalive(sessionId, draft);
			} catch (err) {
				log.error("sending a progress draft failed: {error}", { error: err });
			}
		});
	}

	async #clearProgress(sessionId: string): Promise<void> {
		const status = this.#statuses.get(sessionId);
		if (!status) return;
		this.#statuses.delete(sessionId);
		const adapter = this.#options.adapterFor(status.adapterName);
		if (!adapter) return;
		try {
			await adapter.deleteMessage(status.target, status.messageId);
		} catch (err) {
			log.error("removing a progress message failed: {error}", { error: err });
		}
	}

	#armDraftKeepalive(sessionId: string, draft: DraftState): void {
		this.#clearDraftKeepalive(draft);
		if (this.#options.isStopped() || this.#drafts.get(sessionId) !== draft || draft.suppressed) return;
		draft.keepalive = setTimeout(() => {
			draft.keepalive = undefined;
			if (this.#drafts.get(sessionId) === draft) {
				void this.#resendDraft(sessionId).catch((err: unknown) => {
					log.error("keeping a progress draft alive failed: {error}", { error: err });
				});
			}
		}, this.#options.draftKeepaliveMs);
		draft.keepalive.unref();
	}

	#clearDraftKeepalive(draft: DraftState): void {
		if (draft.keepalive) clearTimeout(draft.keepalive);
		draft.keepalive = undefined;
	}

	#nextDraftId(): number {
		this.#draftSeq += 1;
		if (this.#draftSeq > 2 ** 31 - 1) this.#draftSeq = 1;
		return this.#draftSeq;
	}
}
