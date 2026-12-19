/**
 * Chat slash commands, link-code verification, session switching/pagination, history replay, and
 * button callback routing (doc/design/channels.md "Commands" and "Conversations").
 */
import type { ResolvedNewSessionDefaults, RulePreset, UserSettingsLocale } from "@crh/api";
import type { AgentRuntime } from "../agent/runtime.ts";
import type { Audit } from "../audit/audit.ts";
import { LoginLimiter } from "../auth/login-limiter.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { findInvokedSkillFile, invokedSkillName } from "../library/invoked-skill.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { Db } from "../storage/db.ts";
import { errorText } from "../util/errors.ts";
import type { ChannelApprovals } from "./approvals.ts";
import { clip, numberedItem, parseListArgs } from "./command-helpers.ts";
import { type BotMessages, botLocale, displaySessionTitle, localeFromLanguageCode, messagesFor } from "./messages.ts";
import type { ButtonPress, ChannelAdapter, ChannelButton, ChannelTarget, InboundMessage } from "./model.ts";
import type { ChannelSessionSettings } from "./session-settings.ts";
import type { ChannelSessionWatcher } from "./session-watcher.ts";
import {
	accountByPlatform,
	bindThread,
	type ChannelAccountRow,
	type ChannelDraft,
	type ChannelRow,
	channelThread,
	consumeLinkCode,
	linkAccount,
	saveDraftThread,
	sessionOwner,
} from "./store.ts";

const log = getServerLogger("channels");

const SESSION_PAGE_SIZE = 5;

export interface ChannelCommandsOptions {
	db: Db;
	runtime: AgentRuntime;
	audit: Audit;
	approvals: ChannelApprovals;
	sessionSettings: ChannelSessionSettings;
	watcher: ChannelSessionWatcher;
	historyLimit: number;
	unlinkedReplyLimit: number;
	adapterFor: (name: string) => ChannelAdapter | undefined;
	unlinkAccount: (user: SessionUser, accountId: string) => Promise<void>;
	sessionDefaults: (user: SessionUser) => Promise<ResolvedNewSessionDefaults & { rulePreset: RulePreset }>;
	sessionUser: (account: ChannelAccountRow) => Promise<SessionUser | undefined>;
	userLocale: (userId: string) => Promise<UserSettingsLocale | null>;
	rememberLanguage: (account: ChannelAccountRow, code: string | null | undefined) => Promise<void>;
	localeForAccount: (account: ChannelAccountRow, code: string | null | undefined) => Promise<UserSettingsLocale>;
}

export class ChannelCommands {
	readonly #options: ChannelCommandsOptions;
	readonly #unlinkedReplied = new Set<string>();
	/** Wrong link codes are online guesses: the login limiter's per-key failure count fits the chat account. */
	readonly #linkCodeLimiter = new LoginLimiter();

	constructor(options: ChannelCommandsOptions) {
		this.#options = options;
	}

	/** Number of remembered unlinked senders (tests). */
	unlinkedReplyCount(): number {
		return this.#unlinkedReplied.size;
	}

	async replyUnlinked(adapter: ChannelAdapter, row: ChannelRow, message: InboundMessage): Promise<void> {
		const key = `${row.id}:${message.platformUserId}`;
		if (this.#unlinkedReplied.has(key)) return;
		this.#unlinkedReplied.add(key);
		if (this.#unlinkedReplied.size > this.#options.unlinkedReplyLimit) {
			const oldest = this.#unlinkedReplied.values().next().value;
			if (oldest !== undefined) this.#unlinkedReplied.delete(oldest);
		}
		const m = messagesFor(localeFromLanguageCode(message.languageCode));
		await adapter.sendText({ chatId: message.chatId }, m.linkHelp);
	}

	/** Runs a built-in, returns a sender for a matching Library skill, or answers with the unknown-command hint. */
	async runCommand(
		adapter: ChannelAdapter,
		row: ChannelRow,
		message: InboundMessage,
		command: { name: string; args: string[] },
		target: ChannelTarget,
	): Promise<{ user: SessionUser; locale: UserSettingsLocale } | undefined> {
		if (command.name === "link") {
			await this.#link(adapter, row, message, command.args[0] ?? "");
			return;
		}
		const account = await accountByPlatform(this.#options.db, row.id, adapter.platform, message.platformUserId);
		if (!account) {
			await this.replyUnlinked(adapter, row, message);
			return;
		}
		await this.#options.rememberLanguage(account, message.languageCode);
		const user = await this.#options.sessionUser(account);
		if (!user) {
			await this.replyUnlinked(adapter, row, message);
			return;
		}
		const locale = await this.#options.localeForAccount(account, message.languageCode);
		const m = messagesFor(locale);
		if (command.name === "unlink") {
			await this.#unlinkFromChat(adapter, account, user, target, m);
			return;
		}
		if (command.name === "help" || command.name === "start") {
			await adapter.sendText(target, m.help);
			return;
		}
		if (command.name === "approve" || command.name === "reject") {
			await this.#options.approvals.decideFromCommand(adapter, row, message, user, target, command, m);
			return;
		}
		if (command.name === "sessions") {
			await this.#showSessions(adapter, row, message, user, target, m, command.args);
			return;
		}
		if (command.name === "model") {
			await this.#options.sessionSettings.modelCommand(row, adapter, user, target, m, command.args);
			return;
		}
		if (command.name === "think") {
			await this.#options.sessionSettings.thinkCommand(row, adapter, user, target, m, command.args);
			return;
		}
		if (command.name === "rules") {
			await this.#options.sessionSettings.rulesCommand(row, adapter, user, target, m, command.args);
			return;
		}
		if (command.name === "extensions") {
			await this.#options.sessionSettings.extensionsCommand(row, adapter, user, target, m, command.args);
			return;
		}
		if (command.name === "new") {
			await this.#newSession(adapter, row, message, user, target, locale);
			return;
		}
		if (command.name === "quota") {
			await this.#options.approvals.quotaCommand(adapter, row, message, user, target, command.args, m);
			return;
		}
		if (command.name === "stop") {
			await this.#stopCommand(adapter, row, message, user, target, m);
			return;
		}
		const skillName = invokedSkillName(message.text ?? "");
		if (skillName !== undefined && (await findInvokedSkillFile(this.#options.db, user.userId, skillName))) {
			return { user, locale };
		}
		await adapter.sendText(target, m.unknownCommand(command.name));
	}

	async onButton(row: ChannelRow, press: ButtonPress): Promise<void> {
		const adapter = this.#options.adapterFor(row.name);
		if (!adapter) return;
		const target: ChannelTarget = { chatId: press.chatId };
		const account = await accountByPlatform(this.#options.db, row.id, adapter.platform, press.platformUserId);
		const user = account ? await this.#options.sessionUser(account) : undefined;
		if (!user || !account) {
			await adapter.sendText(target, messagesFor(localeFromLanguageCode(press.languageCode)).linkHelp);
			return;
		}
		await this.#options.rememberLanguage(account, press.languageCode);
		const locale = await this.#options.localeForAccount(account, press.languageCode);
		const m = messagesFor(locale);
		if (press.data.startsWith("switch:")) {
			const sessionId = press.data.slice("switch:".length);
			await this.#switchToSession(row, adapter, user, sessionId, target, m);
			return;
		}
		if (press.data.startsWith("sessions:")) {
			const page = Number.parseInt(press.data.slice("sessions:".length), 10);
			await this.#editSessionPage(row, adapter, press, user, target, Number.isSafeInteger(page) ? page : 1, m);
			return;
		}
		if (press.data.startsWith("model:")) {
			await this.#options.sessionSettings.pressModel(row, press, user, adapter, target, press.data, m);
			return;
		}
		if (press.data.startsWith("modelp:")) {
			await this.#options.sessionSettings.pressModelPage(row, press, user, adapter, target, press.data, m);
			return;
		}
		if (press.data.startsWith("think:")) {
			await this.#options.sessionSettings.pressThink(row, press, user, adapter, target, press.data, m);
			return;
		}
		if (press.data.startsWith("rules:")) {
			await this.#options.sessionSettings.pressRules(row, press, user, adapter, target, press.data, m);
			return;
		}
		if (press.data.startsWith("ext:")) {
			await this.#options.sessionSettings.pressExtension(row, press, user, adapter, target, press.data, m);
			return;
		}
		if (press.data.startsWith("extp:")) {
			await this.#options.sessionSettings.pressExtensionPage(row, press, user, adapter, target, press.data, m);
			return;
		}
		if (press.data.startsWith("ap:")) {
			await this.#options.approvals.pressDecision(row, press, user, adapter, target, locale, m);
		}
	}

	async #link(adapter: ChannelAdapter, row: ChannelRow, message: InboundMessage, code: string): Promise<void> {
		const target: ChannelTarget = { chatId: message.chatId };
		const platform = messagesFor(localeFromLanguageCode(message.languageCode));
		if (code.trim() === "") {
			await adapter.sendText(target, platform.linkMissingCode);
			return;
		}
		const attemptKey = `channel-link:${row.id}:${message.platformUserId}`;
		if (!this.#linkCodeLimiter.reserve([attemptKey])) {
			await adapter.sendText(target, platform.linkInvalidCode);
			return;
		}
		const userId = await consumeLinkCode(this.#options.db, code);
		if (!userId) {
			await adapter.sendText(target, platform.linkInvalidCode);
			return;
		}
		this.#linkCodeLimiter.reset([attemptKey]);
		const userRow = await this.#options.db
			.selectFrom("users")
			.select(["id", "username", "kind", "status"])
			.where("id", "=", userId)
			.executeTakeFirst();
		if (userRow?.status !== "active") {
			await adapter.sendText(target, platform.accountNotActive);
			return;
		}
		const m = messagesFor(botLocale(await this.#options.userLocale(userId), message.languageCode));
		try {
			const { account, created } = await linkAccount(
				this.#options.db,
				row.id,
				adapter.platform,
				message.platformUserId,
				message.chatId,
				userId,
				message.displayName,
			);
			if (created) {
				void this.#options.audit.record({
					actor: { type: "user", id: userId, onBehalfOfUserId: userId },
					action: "channel_account.linked",
					target: { type: "channel_account", id: account.id },
					detail: { channel: row.name, platform: adapter.platform, display_name: message.displayName },
				});
			}
			this.#unlinkedReplied.delete(`${row.id}:${message.platformUserId}`);
			await adapter.sendText(target, created ? m.linked : m.alreadyLinked);
		} catch (err) {
			await adapter.sendText(target, errorText(err));
		}
	}

	async #unlinkFromChat(
		adapter: ChannelAdapter,
		account: ChannelAccountRow,
		user: SessionUser,
		target: ChannelTarget,
		m: BotMessages,
	): Promise<void> {
		await this.#options.unlinkAccount(user, account.id);
		this.#unlinkedReplied.delete(`${account.channel_id}:${account.platform_user_id}`);
		await adapter.sendText(target, m.unlinked);
	}

	async #showSessions(
		adapter: ChannelAdapter,
		row: ChannelRow,
		message: InboundMessage,
		user: SessionUser,
		target: ChannelTarget,
		m: BotMessages,
		args: readonly string[] = [],
	): Promise<void> {
		const parsed = parseListArgs(args);
		if (parsed.kind === "invalid") {
			await adapter.sendText(target, m.invalidChoice("sessions"));
			return;
		}
		if (parsed.kind === "index") {
			const session = await this.#sessionAt(user, parsed.index);
			if (!session) {
				await adapter.sendText(target, m.invalidChoice("sessions"));
				return;
			}
			await this.#switchToSession(row, adapter, user, session.id, target, m);
			return;
		}
		const page = await this.#sessionPage(row, adapter, user, message.chatId, parsed.page, m);
		if (!page) {
			await adapter.sendText(target, m.noSessions);
			return;
		}
		await adapter.sendText(target, page.text, { buttons: page.buttons });
	}

	async #sessionAt(user: SessionUser, index: number): Promise<{ id: string; title: string | null } | undefined> {
		return this.#options.db
			.selectFrom("sessions")
			.select(["id", "title"])
			.where("owner_user_id", "=", user.userId)
			.where("parent_session_id", "is", null)
			.where("status", "=", "active")
			.orderBy("updated_at", "desc")
			.orderBy("id")
			.limit(1)
			.offset(index - 1)
			.executeTakeFirst();
	}

	async #sessionPage(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		chatId: string,
		page: number,
		m: BotMessages,
	): Promise<{ text: string; buttons: ChannelButton[][] } | undefined> {
		const count = await this.#options.db
			.selectFrom("sessions")
			.select((eb) => eb.fn.countAll<string>().as("count"))
			.where("owner_user_id", "=", user.userId)
			.where("parent_session_id", "is", null)
			.where("status", "=", "active")
			.executeTakeFirstOrThrow();
		const total = Number(count.count);
		if (total === 0) return undefined;
		const pages = Math.ceil(total / SESSION_PAGE_SIZE);
		const currentPage = Math.min(Math.max(page, 1), pages);
		const sessions = await this.#options.db
			.selectFrom("sessions")
			.select(["id", "title"])
			.where("owner_user_id", "=", user.userId)
			.where("parent_session_id", "is", null)
			.where("status", "=", "active")
			.orderBy("updated_at", "desc")
			.orderBy("id")
			.limit(SESSION_PAGE_SIZE)
			.offset((currentPage - 1) * SESSION_PAGE_SIZE)
			.execute();
		const current = await channelThread(this.#options.db, row.id, adapter.platform, chatId);
		const buttons: ChannelButton[][] = sessions.map((session) => [
			{
				text: `${session.id === current?.session_id ? "✓ " : ""}${clip(displaySessionTitle(session.title, m), 40)}`,
				data: `switch:${session.id}`,
			},
		]);
		const nav: ChannelButton[] = [];
		if (currentPage > 1) nav.push({ text: m.previousPage, data: `sessions:${currentPage - 1}` });
		if (currentPage < pages) nav.push({ text: m.nextPage, data: `sessions:${currentPage + 1}` });
		if (nav.length > 0) buttons.push(nav);
		const title = pages > 1 ? m.sessionsTitle(currentPage, pages) : m.sessionsTitleSingle;
		const lines = sessions.map((session, index) =>
			numberedItem(
				(currentPage - 1) * SESSION_PAGE_SIZE + index,
				clip(displaySessionTitle(session.title, m), 40),
				session.id === current?.session_id,
			),
		);
		const text = `${title}\n\n${lines.join("\n")}\n\n${m.choiceHint("sessions", currentPage, pages)}`;
		return { text, buttons };
	}

	/** `/new` records a draft, like the WebUI's new-session page; the first message creates the session. */
	async #newSession(
		adapter: ChannelAdapter,
		row: ChannelRow,
		message: InboundMessage,
		user: SessionUser,
		target: ChannelTarget,
		locale: UserSettingsLocale,
	): Promise<void> {
		const m = messagesFor(locale);
		const defaults = await this.#options.sessionDefaults(user);
		if (!defaults.model) {
			await adapter.sendText(target, m.noDefaultModel);
			return;
		}
		const draft: ChannelDraft = {
			model: defaults.model,
			rulePreset: defaults.rulePreset,
			disabledExtensions: [],
		};
		const previous = await channelThread(this.#options.db, row.id, adapter.platform, message.chatId);
		await saveDraftThread(this.#options.db, {
			channelId: row.id,
			platform: adapter.platform,
			chatId: message.chatId,
			draft,
		});
		if (previous?.session_id) {
			await this.#options.watcher.releaseReplacedBinding(previous.session_id, row.name, target);
		}
		await adapter.sendText(
			target,
			m.draftStarted(
				this.#options.sessionSettings.modelName(draft.model),
				this.#options.sessionSettings.thinkingLevelName(defaults.model, defaults.model.thinkingLevel),
				this.#options.sessionSettings.rulePresetName(draft.rulePreset),
			),
		);
	}

	async #stopCommand(
		adapter: ChannelAdapter,
		row: ChannelRow,
		message: InboundMessage,
		user: SessionUser,
		target: ChannelTarget,
		m: BotMessages,
	): Promise<void> {
		const thread = await channelThread(this.#options.db, row.id, adapter.platform, message.chatId);
		if (
			!thread ||
			thread.session_id === null ||
			(await sessionOwner(this.#options.db, thread.session_id)) !== user.userId
		) {
			await adapter.sendText(target, m.noRunningSession);
			return;
		}
		try {
			const account = await accountByPlatform(this.#options.db, row.id, adapter.platform, message.platformUserId);
			await this.#options.runtime.abort(thread.session_id, user, {
				source: "channel_command",
				channel: row.name,
				platform: adapter.platform,
				...(account ? { accountId: account.id } : {}),
				threadId: thread.id,
			});
			await adapter.sendText(target, m.stopped);
		} catch (err) {
			await adapter.sendText(target, m.couldNotStop(errorText(err)));
		}
	}

	async #switchToSession(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		sessionId: string,
		target: ChannelTarget,
		m: BotMessages,
	): Promise<void> {
		const session = await this.#options.runtime.getSession(sessionId);
		if (!session || session.ownerUserId !== user.userId || session.parentSessionId !== null) {
			await adapter.sendText(target, m.sessionNotYours);
			return;
		}
		const previous = await channelThread(this.#options.db, row.id, adapter.platform, target.chatId);
		await bindThread(this.#options.db, {
			channelId: row.id,
			platform: adapter.platform,
			chatId: target.chatId,
			sessionId: session.id,
		});
		await this.#options.watcher.ensureWatcher(session.id);
		if (previous?.session_id && previous.session_id !== session.id) {
			await this.#options.watcher.releaseReplacedBinding(previous.session_id, row.name, target);
		}
		await adapter.sendText(target, m.sessionSwitched(displaySessionTitle(session.title, m)));
		await this.#replayHistory(adapter, target, session.id, m);
	}

	async #editSessionPage(
		row: ChannelRow,
		adapter: ChannelAdapter,
		press: ButtonPress,
		user: SessionUser,
		target: ChannelTarget,
		page: number,
		m: BotMessages,
	): Promise<void> {
		const view = await this.#sessionPage(row, adapter, user, press.chatId, page, m);
		try {
			if (!view) await adapter.editText(target, press.messageId, m.noSessions);
			else await adapter.editText(target, press.messageId, view.text, { buttons: view.buttons });
		} catch (err) {
			log.error("editing the session list failed: {error}", { error: err });
		}
	}

	async #replayHistory(
		adapter: ChannelAdapter,
		target: ChannelTarget,
		sessionId: string,
		m: BotMessages,
	): Promise<void> {
		let messages: Awaited<ReturnType<AgentRuntime["chatHistory"]>>;
		try {
			messages = await this.#options.runtime.chatHistory(sessionId, this.#options.historyLimit);
		} catch (err) {
			await adapter.sendText(target, m.couldNotReadHistory(errorText(err)));
			return;
		}
		for (const message of messages) {
			const body = message.role === "user" ? m.historyUser(message.text) : m.historyAssistant(message.text);
			try {
				await adapter.sendText(target, body, { disablePreview: true });
			} catch (err) {
				log.error("replaying a history message failed: {error}", { error: err });
				return;
			}
		}
	}
}
