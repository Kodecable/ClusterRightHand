import { createHash } from "node:crypto";
import type { AvailableModel, ModelRef, RulePreset, ThinkingLevel, UserSettingsUpdate } from "@crh/api";
import type { ModelConfig } from "../agent/models.ts";
import type { AgentRuntime, SessionView as AgentSessionView } from "../agent/runtime.ts";
import type { Audit } from "../audit/audit.ts";
import { userActor } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import type { Cluster } from "../cluster/cluster.ts";
import type { TaskGroups } from "../cluster/task-groups.ts";
import { reevaluateExternalCalls } from "../extensions/external-calls.ts";
import { extensionsForUser, parseDisabledExtensionNames } from "../extensions/store.ts";
import type { Db } from "../storage/db.ts";
import { patchUserSettingsWithBefore, userSettingsAuditChange } from "../users/settings.ts";
import { errorText } from "../util/errors.ts";
import { clip, numberedItem, parseListArgs } from "./command-helpers.ts";
import { type BotMessages, escapeMarkdown } from "./messages.ts";
import type { ChannelAdapter, ChannelTarget } from "./model.ts";
import {
	type ChannelDraft,
	type ChannelRow,
	type ChannelThreadRow,
	channelThread,
	parseThreadDraft,
	updateThreadDraft,
} from "./store.ts";

const MODEL_PAGE_SIZE = 5;
const EXTENSION_PAGE_SIZE = 5;

/** The rule presets with the WebUI's product names (doc/design/webui.md "Composer"); the raw values stay internal. */
const RULE_PRESET_CHOICES: readonly { value: RulePreset; label: string }[] = [
	{ value: "ask", label: "Ask" },
	{ value: "auto_review", label: "Auto Review" },
	{ value: "yolo", label: "Yolo" },
];

const sameModel = (a: ModelRef, b: ModelRef): boolean => a.provider === b.provider && a.modelId === b.modelId;

/** A ModelRef with an explicit level; `off` is omitted, matching the stored shape. */
export function withThinkingLevel(model: ModelRef, level: ThinkingLevel): ModelRef {
	return {
		provider: model.provider,
		modelId: model.modelId,
		...(level === "off" ? {} : { thinkingLevel: level }),
	};
}

/** A short, stable digest of a list a button's page showed, so a press after the list changed acts on nothing. */
function listHash(parts: readonly string[]): string {
	return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 8);
}

function modelListHash(available: readonly AvailableModel[]): string {
	return listHash(available.map((model) => `${model.provider}/${model.modelId}`));
}

function modelRefHash(model: ModelRef): string {
	return listHash([`${model.provider}/${model.modelId}`]);
}

/** A short digest of the session or draft a settings button was shown for, so a press after `/sessions` does nothing. */
function targetTag(state: Extract<ChatTarget, { state: "draft" | "session" }>): string {
	return listHash([state.state === "draft" ? `${state.thread.id}draft` : state.session.id]);
}

/** A chat thread with the session or draft its commands act on. */
type ChatTarget =
	| { state: "none" }
	| { state: "missing" }
	| { state: "notYours" }
	| { state: "draft"; thread: ChannelThreadRow; draft: ChannelDraft }
	| { state: "session"; thread: ChannelThreadRow; session: AgentSessionView };

interface ChannelSessionSettingsOptions {
	db: Db;
	runtime: AgentRuntime;
	models: ModelConfig;
	cluster: Cluster;
	taskGroups: TaskGroups;
	audit: Audit;
}

/** The commands and buttons that configure a chat’s active session or new-session draft. */
export class ChannelSessionSettings {
	readonly #options: ChannelSessionSettingsOptions;

	constructor(options: ChannelSessionSettingsOptions) {
		this.#options = options;
	}

	/** The session or draft this chat's management commands act on. */
	async #chatTarget(
		adapter: ChannelAdapter,
		row: ChannelRow,
		user: SessionUser,
		chatId: string,
		topicId: string | null,
	): Promise<ChatTarget> {
		const thread = await channelThread(this.#options.db, row.id, adapter.platform, chatId, topicId);
		if (!thread) return { state: "none" };
		if (thread.session_id === null) {
			const draft = parseThreadDraft(thread.draft);
			return draft ? { state: "draft", thread, draft } : { state: "none" };
		}
		const session = await this.#options.runtime.getSession(thread.session_id);
		if (!session) return { state: "missing" };
		if (session.ownerUserId !== user.userId) return { state: "notYours" };
		return { state: "session", thread, session };
	}

	/** The reply a management command sends when the chat has no session or draft to act on. */
	async #replyNoTarget(
		adapter: ChannelAdapter,
		state: ChatTarget["state"],
		target: ChannelTarget,
		m: BotMessages,
	): Promise<void> {
		const text = state === "missing" ? m.noSessionInChat : state === "notYours" ? m.sessionNotYours : m.noSessionYet;
		await adapter.sendText(target, text);
	}

	modelName(model: ModelRef): string {
		const offered = this.#options.models.available().find((candidate) => sameModel(candidate, model));
		return offered ? `${offered.name} (${offered.providerName})` : `${model.provider}/${model.modelId}`;
	}

	thinkingLevelName(model: ModelRef, level: ThinkingLevel): string {
		const offered = this.#options.models.available().find((candidate) => sameModel(candidate, model));
		return offered?.thinkingLabels?.[level] ?? level;
	}

	rulePresetName(rulePreset: RulePreset): string {
		return RULE_PRESET_CHOICES.find((choice) => choice.value === rulePreset)?.label ?? rulePreset;
	}

	/** One page of offered models with the current one marked; the page a press showed is digested in each button. */
	#modelPage(
		available: readonly AvailableModel[],
		current: ModelRef,
		page: number,
		m: BotMessages,
		tag: string,
	): {
		text: string;
		buttons: import("./model.ts").ChannelButton[][];
		models: readonly AvailableModel[];
		page: number;
	} {
		const pages = Math.max(1, Math.ceil(available.length / MODEL_PAGE_SIZE));
		const currentPage = Math.min(Math.max(page, 1), pages);
		const models = available.slice((currentPage - 1) * MODEL_PAGE_SIZE, currentPage * MODEL_PAGE_SIZE);
		const hash = modelListHash(available);
		const buttons: import("./model.ts").ChannelButton[][] = models.map((model, index) => [
			{
				text: `${sameModel(model, current) ? "✓ " : ""}${clip(`${model.name} (${model.providerName})`, 60)}`,
				data: `model:${currentPage}:${index}:${hash}:${tag}`,
			},
		]);
		const nav: import("./model.ts").ChannelButton[] = [];
		if (currentPage > 1) nav.push({ text: m.previousPage, data: `modelp:${currentPage - 1}:${hash}:${tag}` });
		if (currentPage < pages) nav.push({ text: m.nextPage, data: `modelp:${currentPage + 1}:${hash}:${tag}` });
		if (nav.length > 0) buttons.push(nav);
		const title = pages > 1 ? m.modelTitle(currentPage, pages) : m.modelTitleSingle;
		const lines = models.map((model, index) =>
			numberedItem(
				(currentPage - 1) * MODEL_PAGE_SIZE + index,
				`${model.name} (${model.providerName})`,
				sameModel(model, current),
			),
		);
		return {
			text: `${title}\n\n${lines.join("\n")}\n\n${m.choiceHint("model", currentPage, pages)}`,
			buttons,
			models,
			page: currentPage,
		};
	}

	/** Writes a model choice to the thread's draft and the user's defaults, or to the session. */
	async #applyModel(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		state: Extract<ChatTarget, { state: "draft" | "session" }>,
		ref: ModelRef,
		m: BotMessages,
		target: ChannelTarget,
	): Promise<boolean> {
		try {
			if (state.state === "draft") {
				await updateThreadDraft(this.#options.db, state.thread.id, { ...state.draft, model: ref });
				await this.#writeUserDefaults(user, { defaultModel: ref }, row, adapter, state.thread);
			} else {
				await this.#options.runtime.configure(state.session.id, { model: ref });
			}
		} catch (err) {
			await adapter.sendText(target, m.couldNotChange(errorText(err)));
			return false;
		}
		await this.#auditSettingsChange(user, row, adapter, state.thread, ref, {
			model: ref,
			...(state.state === "session" ? { draft: false } : { draft: true }),
		});
		return true;
	}

	async modelCommand(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		target: ChannelTarget,
		m: BotMessages,
		args: readonly string[] = [],
	): Promise<void> {
		const state = await this.#chatTarget(adapter, row, user, target.chatId, target.topicId ?? null);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const available = this.#options.models.available();
		if (available.length === 0) {
			await adapter.sendText(target, m.noDefaultModel);
			return;
		}
		const parsed = parseListArgs(args);
		if (parsed.kind === "invalid") {
			await adapter.sendText(target, m.invalidChoice("model"));
			return;
		}
		if (parsed.kind === "index") {
			const model = available[parsed.index - 1];
			if (!model) {
				await adapter.sendText(target, m.invalidChoice("model"));
				return;
			}
			const ref: ModelRef = { provider: model.provider, modelId: model.modelId };
			if (await this.#applyModel(row, adapter, user, state, ref, m, target)) {
				await adapter.sendText(target, m.modelSet(this.modelName(ref)));
			}
			return;
		}
		const current = state.state === "draft" ? state.draft.model : state.session.model;
		const view = this.#modelPage(available, current, parsed.page, m, targetTag(state));
		await adapter.sendText(target, view.text, { buttons: view.buttons });
	}

	async pressModel(
		row: ChannelRow,
		press: import("./model.ts").ButtonPress,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		data: string,
		m: BotMessages,
	): Promise<void> {
		const [, rawPage, rawIndex, hash, tag] = data.split(":");
		const page = Number.parseInt(rawPage ?? "", 10);
		const index = Number.parseInt(rawIndex ?? "", 10);
		const state = await this.#chatTarget(adapter, row, user, press.chatId, press.topicId);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const available = this.#options.models.available();
		const current = state.state === "draft" ? state.draft.model : state.session.model;
		const currentTag = targetTag(state);
		const view = this.#modelPage(available, current, Number.isSafeInteger(page) ? page : 1, m, currentTag);
		// The target switched or the offered list changed since the press: show the list as it is now instead
		// of acting on an index that belonged to another session or another list.
		if (tag !== currentTag || hash !== modelListHash(available) || !Number.isSafeInteger(index)) {
			await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
			return;
		}
		const model = view.models[index];
		if (!model) {
			await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
			return;
		}
		const ref: ModelRef = { provider: model.provider, modelId: model.modelId };
		if (!(await this.#applyModel(row, adapter, user, state, ref, m, target))) return;
		await this.#editPage(adapter, target, press.messageId, m.modelSet(this.modelName(ref)));
	}

	async pressModelPage(
		row: ChannelRow,
		press: import("./model.ts").ButtonPress,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		data: string,
		m: BotMessages,
	): Promise<void> {
		const [, rawPage] = data.split(":");
		const page = Number.parseInt(rawPage ?? "", 10);
		const state = await this.#chatTarget(adapter, row, user, press.chatId, press.topicId);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const current = state.state === "draft" ? state.draft.model : state.session.model;
		const view = this.#modelPage(
			this.#options.models.available(),
			current,
			Number.isSafeInteger(page) ? page : 1,
			m,
			targetTag(state),
		);
		await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
	}

	async thinkCommand(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		target: ChannelTarget,
		m: BotMessages,
		args: readonly string[] = [],
	): Promise<void> {
		const state = await this.#chatTarget(adapter, row, user, target.chatId, target.topicId ?? null);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const model = state.state === "draft" ? state.draft.model : state.session.model;
		const offered = this.#options.models.available().find((candidate) => sameModel(candidate, model));
		const levels = offered?.thinkingLevels ?? ["off"];
		const raw = args[0]?.toLowerCase();
		if (raw !== undefined) {
			const level = levels.find((candidate) => candidate.toLowerCase() === raw);
			if (level === undefined) {
				await adapter.sendText(target, m.invalidChoice("think"));
				return;
			}
			if (await this.#applyThinking(row, adapter, user, state, level, m, target)) {
				await adapter.sendText(target, m.thinkingSet(offered?.thinkingLabels?.[level] ?? level));
			}
			return;
		}
		if (levels.length <= 1) {
			await adapter.sendText(target, m.thinkingNone(this.modelName(model)));
			return;
		}
		const view = this.#thinkingPage(model, offered, levels, m, targetTag(state));
		await adapter.sendText(target, view.text, { buttons: view.buttons });
	}

	#thinkingPage(
		model: ModelRef,
		offered: AvailableModel | undefined,
		levels: readonly ThinkingLevel[],
		m: BotMessages,
		tag: string,
	): { text: string; buttons: import("./model.ts").ChannelButton[][] } {
		const current = model.thinkingLevel ?? "off";
		const hash = modelRefHash(model);
		const buttons: import("./model.ts").ChannelButton[][] = levels.map((level) => [
			{
				text: `${level === current ? "✓ " : ""}${offered?.thinkingLabels?.[level] ?? level}`,
				data: `think:${level}:${hash}:${tag}`,
			},
		]);
		const lines = levels.map((level) => {
			const label = offered?.thinkingLabels?.[level] ?? level;
			// A built-in model's label is already the raw id; only a custom label needs the id beside it.
			const id = label === level ? "" : ` (${level})`;
			return `- ${level === current ? "✓ " : ""}${escapeMarkdown(label)}${id}`;
		});
		const text = `${m.thinkingTitle(this.modelName(model))}\n\n${lines.join("\n")}\n\n${m.thinkingHint}`;
		return { text, buttons };
	}

	/** Writes a thinking level to the thread's draft and the user's defaults, or to the session. */
	async #applyThinking(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		state: Extract<ChatTarget, { state: "draft" | "session" }>,
		level: ThinkingLevel,
		m: BotMessages,
		target: ChannelTarget,
	): Promise<boolean> {
		const model = state.state === "draft" ? state.draft.model : state.session.model;
		const next = withThinkingLevel(model, level);
		try {
			if (state.state === "draft") {
				await updateThreadDraft(this.#options.db, state.thread.id, { ...state.draft, model: next });
				await this.#writeUserDefaults(user, { defaultModel: next }, row, adapter, state.thread);
			} else {
				await this.#options.runtime.configure(state.session.id, {
					model: { provider: model.provider, modelId: model.modelId, thinkingLevel: level },
				});
			}
		} catch (err) {
			await adapter.sendText(target, m.couldNotChange(errorText(err)));
			return false;
		}
		await this.#auditSettingsChange(user, row, adapter, state.thread, next, {
			thinking_level: level,
			draft: state.state === "draft",
		});
		return true;
	}

	async pressThink(
		row: ChannelRow,
		press: import("./model.ts").ButtonPress,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		data: string,
		m: BotMessages,
	): Promise<void> {
		const [, rawLevel, hash, tag] = data.split(":");
		const state = await this.#chatTarget(adapter, row, user, press.chatId, press.topicId);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const model = state.state === "draft" ? state.draft.model : state.session.model;
		const offered = this.#options.models.available().find((candidate) => sameModel(candidate, model));
		const levels = offered?.thinkingLevels ?? ["off"];
		const level = levels.find((candidate) => candidate === rawLevel);
		const currentTag = targetTag(state);
		if (tag !== currentTag || hash !== modelRefHash(model) || level === undefined) {
			// The target or model changed, or the level is no longer offered: show the current levels.
			const view =
				levels.length <= 1
					? { text: m.thinkingNone(this.modelName(model)), buttons: [] }
					: this.#thinkingPage(model, offered, levels, m, currentTag);
			await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
			return;
		}
		if (!(await this.#applyThinking(row, adapter, user, state, level, m, target))) return;
		await this.#editPage(adapter, target, press.messageId, m.thinkingSet(offered?.thinkingLabels?.[level] ?? level));
	}

	async rulesCommand(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		target: ChannelTarget,
		m: BotMessages,
		args: readonly string[] = [],
	): Promise<void> {
		const state = await this.#chatTarget(adapter, row, user, target.chatId, target.topicId ?? null);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const raw = args[0]?.toLowerCase();
		if (raw !== undefined) {
			const choice = RULE_PRESET_CHOICES.find((candidate) => candidate.value === raw);
			if (!choice) {
				await adapter.sendText(target, m.invalidChoice("rules"));
				return;
			}
			if (await this.#applyRules(row, adapter, user, state, choice.value, m, target)) {
				await adapter.sendText(target, m.rulesSet(choice.label));
			}
			return;
		}
		const current = state.state === "draft" ? state.draft.rulePreset : (state.session.rules?.rulePreset ?? "ask");
		const view = this.#rulesPage(current, m, targetTag(state));
		await adapter.sendText(target, view.text, { buttons: view.buttons });
	}

	#rulesPage(
		current: RulePreset,
		m: BotMessages,
		tag: string,
	): { text: string; buttons: import("./model.ts").ChannelButton[][] } {
		const buttons = RULE_PRESET_CHOICES.map((choice) => [
			{ text: `${choice.value === current ? "✓ " : ""}${choice.label}`, data: `rules:${choice.value}:${tag}` },
		]);
		const lines = RULE_PRESET_CHOICES.map(
			(choice) => `- ${choice.value === current ? "✓ " : ""}${escapeMarkdown(choice.label)} (${choice.value})`,
		);
		return { text: `${m.rulesTitle}\n\n${lines.join("\n")}\n\n${m.rulesHint}`, buttons };
	}

	/** Writes a rule preset to the thread's draft and the user's defaults, or to the session. */
	async #applyRules(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		state: Extract<ChatTarget, { state: "draft" | "session" }>,
		value: RulePreset,
		m: BotMessages,
		target: ChannelTarget,
	): Promise<boolean> {
		try {
			if (state.state === "draft") {
				await updateThreadDraft(this.#options.db, state.thread.id, {
					...state.draft,
					rulePreset: value,
				});
				await this.#writeUserDefaults(user, { defaultRulePreset: value }, row, adapter, state.thread);
			} else {
				await this.#options.runtime.configure(state.session.id, { rulePreset: value });
				void this.#options.audit.record({
					actor: userActor(user),
					action: "rules.changed",
					target: { type: "session", id: state.session.id },
					detail: {
						rule_preset: value,
						channel: row.name,
						via: adapter.platform,
						thread_id: state.thread.id,
					},
				});
				// Waiting work may not need approval any more (doc/design/access-control.md "Approvals").
				await this.#reevaluateRules(state.session.id);
			}
		} catch (err) {
			await adapter.sendText(target, m.couldNotChange(errorText(err)));
			return false;
		}
		await this.#auditSettingsChange(user, row, adapter, state.thread, value, {
			rule_preset: value,
			draft: state.state === "draft",
		});
		return true;
	}

	async pressRules(
		row: ChannelRow,
		press: import("./model.ts").ButtonPress,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		data: string,
		m: BotMessages,
	): Promise<void> {
		const [, value, tag] = data.split(":");
		const state = await this.#chatTarget(adapter, row, user, press.chatId, press.topicId);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const current = state.state === "draft" ? state.draft.rulePreset : (state.session.rules?.rulePreset ?? "ask");
		const currentTag = targetTag(state);
		const choice = RULE_PRESET_CHOICES.find((candidate) => candidate.value === value);
		if (tag !== currentTag || !choice) {
			// The chat now acts on another session, or the preset is unknown: show the current target's list.
			const view = this.#rulesPage(current, m, currentTag);
			await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
			return;
		}
		if (!(await this.#applyRules(row, adapter, user, state, choice.value, m, target))) return;
		await this.#editPage(adapter, target, press.messageId, m.rulesSet(choice.label));
	}

	async extensionsCommand(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		target: ChannelTarget,
		m: BotMessages,
		args: readonly string[] = [],
	): Promise<void> {
		const state = await this.#chatTarget(adapter, row, user, target.chatId, target.topicId ?? null);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const names = await this.#extensionNames(user);
		if (names.length === 0) {
			await adapter.sendText(target, m.noExtensions);
			return;
		}
		const parsed = parseListArgs(args);
		if (parsed.kind === "invalid") {
			await adapter.sendText(target, m.invalidChoice("extensions"));
			return;
		}
		const disabled = await this.#disabledExtensions(state);
		if (parsed.kind === "index") {
			const name = names[parsed.index - 1];
			if (!name) {
				await adapter.sendText(target, m.invalidChoice("extensions"));
				return;
			}
			const enabled = await this.#toggleExtension(row, adapter, user, state, name, disabled, m, target);
			if (enabled !== undefined) await adapter.sendText(target, m.extensionSet(name, enabled));
			return;
		}
		const view = this.#extensionPage(names, disabled, parsed.page, m, targetTag(state));
		await adapter.sendText(target, view.text, { buttons: view.buttons });
	}

	/** Toggles one extension; undefined when the write failed (the user was told). */
	async #toggleExtension(
		row: ChannelRow,
		adapter: ChannelAdapter,
		user: SessionUser,
		state: Extract<ChatTarget, { state: "draft" | "session" }>,
		name: string,
		disabled: readonly string[],
		m: BotMessages,
		target: ChannelTarget,
	): Promise<boolean | undefined> {
		const nextDisabled = disabled.includes(name) ? disabled.filter((entry) => entry !== name) : [...disabled, name];
		try {
			if (state.state === "draft") {
				await updateThreadDraft(this.#options.db, state.thread.id, {
					...state.draft,
					disabledExtensions: nextDisabled,
				});
			} else {
				await this.#options.runtime.configure(state.session.id, { disabledExtensions: nextDisabled });
			}
		} catch (err) {
			await adapter.sendText(target, m.couldNotChange(errorText(err)));
			return undefined;
		}
		const enabled = !nextDisabled.includes(name);
		await this.#auditSettingsChange(user, row, adapter, state.thread, name, {
			extension: name,
			enabled,
			draft: state.state === "draft",
		});
		return enabled;
	}

	async #extensionNames(user: SessionUser): Promise<string[]> {
		return (await extensionsForUser(this.#options.db, user.userId)).map((row) => row.name);
	}

	async #disabledExtensions(state: Extract<ChatTarget, { state: "draft" | "session" }>): Promise<string[]> {
		if (state.state === "draft") return state.draft.disabledExtensions;
		const row = await this.#options.db
			.selectFrom("sessions")
			.select("disabled_extensions")
			.where("id", "=", state.session.id)
			.executeTakeFirst();
		return parseDisabledExtensionNames(row?.disabled_extensions ?? null);
	}

	#extensionPage(
		names: readonly string[],
		disabled: readonly string[],
		page: number,
		m: BotMessages,
		tag: string,
	): { text: string; buttons: import("./model.ts").ChannelButton[][]; names: readonly string[]; page: number } {
		const pages = Math.max(1, Math.ceil(names.length / EXTENSION_PAGE_SIZE));
		const currentPage = Math.min(Math.max(page, 1), pages);
		const pageNames = names.slice((currentPage - 1) * EXTENSION_PAGE_SIZE, currentPage * EXTENSION_PAGE_SIZE);
		const hash = listHash([...names, "|", ...[...disabled].sort()]);
		const buttons: import("./model.ts").ChannelButton[][] = pageNames.map((name, index) => [
			{
				text: `${disabled.includes(name) ? "" : "✓ "}${clip(name, 60)}`,
				data: `ext:${currentPage}:${index}:${hash}:${tag}`,
			},
		]);
		const nav: import("./model.ts").ChannelButton[] = [];
		if (currentPage > 1) nav.push({ text: m.previousPage, data: `extp:${currentPage - 1}:${hash}:${tag}` });
		if (currentPage < pages) nav.push({ text: m.nextPage, data: `extp:${currentPage + 1}:${hash}:${tag}` });
		if (nav.length > 0) buttons.push(nav);
		const title = pages > 1 ? m.extensionsTitle(currentPage, pages) : m.extensionsTitleSingle;
		const lines = pageNames.map((name, index) =>
			numberedItem((currentPage - 1) * EXTENSION_PAGE_SIZE + index, clip(name, 60), !disabled.includes(name)),
		);
		return {
			text: `${title}\n\n${lines.join("\n")}\n\n${m.choiceHint("extensions", currentPage, pages)}`,
			buttons,
			names: pageNames,
			page: currentPage,
		};
	}

	async pressExtension(
		row: ChannelRow,
		press: import("./model.ts").ButtonPress,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		data: string,
		m: BotMessages,
	): Promise<void> {
		const [, rawPage, rawIndex, hash, tag] = data.split(":");
		const page = Number.parseInt(rawPage ?? "", 10);
		const index = Number.parseInt(rawIndex ?? "", 10);
		const state = await this.#chatTarget(adapter, row, user, press.chatId, press.topicId);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const names = await this.#extensionNames(user);
		const disabled = await this.#disabledExtensions(state);
		const currentTag = targetTag(state);
		const view = this.#extensionPage(names, disabled, Number.isSafeInteger(page) ? page : 1, m, currentTag);
		const hashNow = listHash([...names, "|", ...[...disabled].sort()]);
		if (tag !== currentTag || hash !== hashNow || !Number.isSafeInteger(index)) {
			await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
			return;
		}
		const name = view.names[index];
		if (!name) {
			await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
			return;
		}
		const enabled = await this.#toggleExtension(row, adapter, user, state, name, disabled, m, target);
		if (enabled === undefined) return;
		const nextDisabled = enabled ? disabled.filter((entry) => entry !== name) : [...disabled, name];
		const after = this.#extensionPage(names, nextDisabled, view.page, m, currentTag);
		await this.#editPage(adapter, target, press.messageId, after.text, after.buttons);
	}

	async pressExtensionPage(
		row: ChannelRow,
		press: import("./model.ts").ButtonPress,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		data: string,
		m: BotMessages,
	): Promise<void> {
		const [, rawPage] = data.split(":");
		const page = Number.parseInt(rawPage ?? "", 10);
		const state = await this.#chatTarget(adapter, row, user, press.chatId, press.topicId);
		if (state.state !== "draft" && state.state !== "session") {
			await this.#replyNoTarget(adapter, state.state, target, m);
			return;
		}
		const names = await this.#extensionNames(user);
		const disabled = await this.#disabledExtensions(state);
		const view = this.#extensionPage(names, disabled, Number.isSafeInteger(page) ? page : 1, m, targetTag(state));
		await this.#editPage(adapter, target, press.messageId, view.text, view.buttons);
	}

	async #editPage(
		adapter: ChannelAdapter,
		target: ChannelTarget,
		messageId: string,
		text: string,
		buttons?: readonly (readonly import("./model.ts").ChannelButton[])[],
	): Promise<void> {
		try {
			await adapter.editText(target, messageId, text, buttons ? { buttons } : {});
		} catch (err) {
			console.error("channels: editing a settings message failed:", err);
		}
	}

	/** Writes a draft's change to the user's defaults, like the WebUI new-session page, and audits it. */
	async #writeUserDefaults(
		user: SessionUser,
		change: UserSettingsUpdate,
		row: ChannelRow,
		adapter: ChannelAdapter,
		thread: ChannelThreadRow,
	): Promise<void> {
		const patch = await patchUserSettingsWithBefore(this.#options.db, user.userId, change);
		const detail = userSettingsAuditChange(patch, change);
		if (!detail) return;
		void this.#options.audit.record({
			actor: userActor(user),
			action: "user_settings.changed",
			target: { type: "user", id: user.userId },
			detail: {
				...detail,
				channel: row.name,
				via: adapter.platform,
				thread_id: thread.id,
				draft: true,
			},
		});
	}

	/** Records a settings change made from chat, with the channel like the other chat decisions. */
	async #auditSettingsChange(
		user: SessionUser,
		row: ChannelRow,
		adapter: ChannelAdapter,
		thread: ChannelThreadRow,
		target: unknown,
		detail: Record<string, unknown>,
	): Promise<void> {
		void this.#options.audit.record({
			actor: userActor(user),
			action: "channel.settings_changed",
			target:
				thread.session_id === null
					? { type: "channel_thread", id: thread.id }
					: { type: "session", id: thread.session_id },
			detail: { channel: row.name, via: adapter.platform, thread_id: thread.id, target, ...detail },
		});
	}

	/** A rule change may settle what was waiting for approval (doc/design/access-control.md "Approvals"). */
	async #reevaluateRules(sessionId: string): Promise<void> {
		const ref = { type: "session" as const, id: sessionId };
		await this.#options.cluster.reevaluate(ref);
		await this.#options.taskGroups.reevaluate(ref);
		await reevaluateExternalCalls(this.#options.db, ref);
	}
}
