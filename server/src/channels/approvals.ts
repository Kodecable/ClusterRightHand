import type { UserSettingsLocale } from "@crh/api";
import { quotaStatus } from "@crh/api";
import { decideQuota, type QuotaDecider, type QuotaScheduler } from "../agent/quota-decision.ts";
import {
	approvalRequestForExternalCall,
	approvalRequestForPty,
	approvalRequestForTask,
	approvalRequestForTaskGroup,
} from "../approvals/request.ts";
import type { SessionDecision } from "../approvals/waits.ts";
import type { Audit } from "../audit/audit.ts";
import { userActor } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { approvalPhaseOf } from "../cluster/approval.ts";
import { AUTHORIZATION_DECLINED } from "../cluster/authorization/reject.ts";
import type { Cluster } from "../cluster/cluster.ts";
import type { TaskGroups } from "../cluster/task-groups.ts";
import {
	decideExternalCall,
	externalCallApproval,
	externalCallApprovalAudit,
	externalCallViews,
	getExternalCall,
} from "../extensions/external-calls.ts";
import { getServerLogger } from "../logging/logging.ts";
import { parseTaskAuthorization } from "../privilege/task-authorization.ts";
import { rootSessionIdOf } from "../sessions/session-chain.ts";
import type { Db } from "../storage/db.ts";
import type { TerminalService } from "../terminals/registry.ts";
import { errorText } from "../util/errors.ts";
import { KeyedReconciler } from "../util/keyed-reconciler.ts";
import { type CardFormat, type ChatCard, renderCard, renderCardLine } from "./card.ts";
import { clip } from "./command-helpers.ts";
import { type BotMessages, botLocale, displaySessionTitle, messagesFor } from "./messages.ts";
import type { ChannelAdapter, ChannelTarget, SentMessage } from "./model.ts";
import {
	type ChannelAccountRow,
	type ChannelRow,
	type ChannelThreadRow,
	channelThread,
	sessionOwner,
} from "./store.ts";

const log = getServerLogger("channels");

interface TrackedMessage {
	key: string;
	/** The root session, or null for an approval without one (an API token's or a user's direct request). */
	rootSessionId: string | null;
	adapterName: string;
	target: ChannelTarget;
	messageId: string;
	/** The card the message shows, so a final edit can replace only its hints. */
	card: ChatCard;
	/** The rows of buttons the message was sent with, kept so a refreshed card keeps them. */
	buttons: readonly (readonly import("./model.ts").ChannelButton[])[];
	/** A line the manager appended after the card (the session link); kept when the card is edited. */
	suffix: string;
	/** The language the message was written in; its ending is written in the same one. */
	locale: UserSettingsLocale;
	/**
	 * What the card asks for: an approval decision, or an authorization (signature) of an approved
	 * task. Each ends on its own: an approval card when the decision is made, a signature card when the
	 * task stops waiting for its authorization (doc/design/channels.md "Approvals").
	 */
	kind: TrackedKind;
	/**
	 * A signature card's tasks: those that waited for their authorization while the card was up. Its
	 * ending reads only these, so a group member that ran before the wait does not decide it.
	 */
	members: readonly string[];
}

type TrackedKind = "approval" | "signature";

/** Approval messages tracked for a final edit; a root that never changes state again must not grow it forever. */
const TRACKED_MESSAGES_LIMIT = 1000;

/**
 * The options a signature card lists, from the task records of a waiting task or task group; null while
 * the authorization is still being prepared (no options written yet): no card is sent for that.
 */
function signatureCardOptions(
	records: readonly ({ options: readonly { kind: string; nodeName?: string }[] } | null | undefined)[],
): { sign: boolean; localWindows: string[]; awaitingNode: boolean } | null {
	let sign = false;
	let awaitingNode = false;
	const localWindows: string[] = [];
	for (const record of records) {
		if (!record) continue;
		for (const option of record.options) {
			if (option.kind === "sign") sign = true;
			else if (option.kind === "awaiting_node") awaitingNode = true;
			else if (option.kind === "local_window" && option.nodeName && !localWindows.includes(option.nodeName)) {
				localWindows.push(option.nodeName);
			}
		}
	}
	return sign || awaitingNode || localWindows.length > 0 ? { sign, localWindows, awaitingNode } : null;
}

function approvalKey(kind: "task" | "task_group" | "external_call" | "pty", id: string): string {
	return `${kind}:${id}`;
}

/**
 * What a chat decision may target: an approval of a task, group, external call or terminal, or the
 * signature wait of a task or task group (`authorization_task`/`authorization_task_group`, rejected only).
 */
type WaitingKind = "task" | "task_group" | "external_call" | "pty" | "authorization_task" | "authorization_task_group";

/** The `channel.approval` audit reads an authorization wait as the task or group it belongs to. */
function auditKindOf(kind: WaitingKind): "task" | "task_group" | "external_call" | "pty" {
	if (kind === "authorization_task") return "task";
	if (kind === "authorization_task_group") return "task_group";
	return kind;
}

type WaitRow = {
	id: string;
	state: string;
	handler_type: string | null;
	on_behalf_of_user_id: string;
	approval: string | null;
};

/**
 * Ids of task groups with a member still waiting for a signature, for a session root or, with null, for
 * tasks of no session. `= value` and `is null` are separate: PostgreSQL accepts `is` only before null,
 * true, false or `distinct from`, never before a parameter.
 */
export async function waitingAuthorizationGroupIds(db: Db, rootId: string | null): Promise<string[]> {
	const rows = await db
		.selectFrom("tasks")
		.select("task_group_id")
		.where((eb) => (rootId === null ? eb("root_session_id", "is", null) : eb("root_session_id", "=", rootId)))
		.where("task_group_id", "is not", null)
		.where("state", "=", "awaiting_authorization")
		.groupBy("task_group_id")
		.execute();
	return rows.flatMap((row) => (row.task_group_id === null ? [] : [row.task_group_id]));
}

/**
 * Whether a session's chat messages wait for the user: an approval or signature that is shown in the chat.
 * An approval routed to an agent is not shown there.
 */
function hasWait(
	tasks: readonly WaitRow[],
	groups: readonly WaitRow[],
	calls: readonly WaitRow[],
	owner: string,
	authorizationWaitingGroups?: ReadonlySet<string>,
): boolean {
	for (const task of tasks) {
		if (task.on_behalf_of_user_id !== owner) continue;
		if (task.state === "awaiting_authorization") return true;
		if (
			task.state === "awaiting_approval" &&
			task.handler_type === "user" &&
			approvalPhaseOf(task.state, task.handler_type, task.approval) === "awaiting_user"
		) {
			return true;
		}
	}
	for (const group of groups) {
		if (group.on_behalf_of_user_id !== owner) continue;
		if (group.state === "awaiting_authorization") return true;
		// A partly dispatched group is `running` while a member still waits for a signature.
		if (authorizationWaitingGroups?.has(group.id)) return true;
		if (
			group.state === "awaiting_approval" &&
			group.handler_type === "user" &&
			approvalPhaseOf(group.state, group.handler_type, group.approval) === "awaiting_user"
		) {
			return true;
		}
	}
	for (const call of calls) {
		if (call.on_behalf_of_user_id !== owner) continue;
		if (
			call.handler_type !== null &&
			approvalPhaseOf(call.state, call.handler_type, call.approval) === "awaiting_user"
		) {
			return true;
		}
	}
	return false;
}

interface ApprovalRoute {
	adapterName: string;
	adapter: ChannelAdapter;
	target: ChannelTarget;
	thread: ChannelThreadRow | undefined;
	notification?: boolean;
	account: Pick<ChannelAccountRow, "language_code">;
}

interface ChannelApprovalsOptions {
	db: Db;
	cluster: Cluster;
	taskGroups: TaskGroups;
	audit: Audit;
	runtime: QuotaDecider;
	terminals?: TerminalService;
	scheduler?: QuotaScheduler;
	adapterFor: (name: string) => ChannelAdapter | undefined;
	routeForOwner: (ownerId: string) => Promise<ApprovalRoute | undefined>;
	routeForSession: (sessionId: string) => Promise<ApprovalRoute | undefined>;
	userLocale: (userId: string) => Promise<UserSettingsLocale | null>;
	webUrl: (path: string) => string | null;
	dropDraft: (sessionId: string) => void;
	isStopped: () => boolean;
}

/** The chat decisions and the lifecycle of approval, signature and quota cards. */
export class ChannelApprovals {
	readonly #options: ChannelApprovalsOptions;
	readonly #tracked = new Map<string, TrackedMessage>();
	/** A decision and a sweep claim the same key before either settles its card. */
	readonly #settling = new Set<string>();
	/** A change during a sync requests another pass with the latest waits. */
	readonly #waitSyncs = new KeyedReconciler<void>();
	readonly #fullSyncs = new KeyedReconciler<void>();
	readonly #orphanSyncs = new KeyedReconciler<void>();
	#scheduler: QuotaScheduler | undefined;

	constructor(options: ChannelApprovalsOptions) {
		this.#options = options;
		this.#scheduler = options.scheduler;
	}

	setScheduler(scheduler: QuotaScheduler | undefined): void {
		this.#scheduler = scheduler;
	}

	async quotaCommand(
		adapter: ChannelAdapter,
		row: ChannelRow,
		message: import("./model.ts").InboundMessage,
		user: SessionUser,
		target: ChannelTarget,
		args: readonly string[],
		m: BotMessages,
	): Promise<void> {
		const thread = await channelThread(this.#options.db, row.id, adapter.platform, message.chatId);
		if (!thread) {
			await adapter.sendText(target, m.noSessionInChat);
			return;
		}
		if (thread.session_id === null) {
			// A draft has no session and so nothing that could run or wait.
			await adapter.sendText(target, m.noRunningSession);
			return;
		}
		if ((await sessionOwner(this.#options.db, thread.session_id)) !== user.userId) {
			await adapter.sendText(target, m.noSessionInChat);
			return;
		}
		const rootId = (await rootSessionIdOf(this.#options.db, thread.session_id)) ?? thread.session_id;
		const root = await this.#options.db
			.selectFrom("sessions")
			.select(["id", "title", "quota_tokens", "budget_used_tokens", "state", "waiting_kind"])
			.where("id", "=", rootId)
			.executeTakeFirst();
		if (!root) {
			await adapter.sendText(target, m.noSessionInChat);
			return;
		}
		const sub = args[0]?.toLowerCase();
		if (sub === "add") {
			const tokens = Number(args[1]);
			if (!Number.isSafeInteger(tokens) || tokens <= 0) {
				await adapter.sendText(target, m.quotaAddUsage);
				return;
			}
			try {
				await decideQuota(this.#options.audit, user, this.#options.runtime, {
					rootId,
					decision: "approve",
					tokens,
					via: { channel: row.name, platform: adapter.platform, threadId: thread.id },
					...(this.#scheduler ? { scheduler: this.#scheduler } : {}),
				});
				await adapter.sendText(target, m.quotaAdded(tokens));
			} catch (err) {
				await adapter.sendText(target, errorText(err));
			}
			return;
		}
		if (sub === "stop") {
			try {
				await decideQuota(this.#options.audit, user, this.#options.runtime, {
					rootId,
					decision: "deny",
					via: { channel: row.name, platform: adapter.platform, threadId: thread.id },
					...(this.#scheduler ? { scheduler: this.#scheduler } : {}),
				});
				await adapter.sendText(target, m.quotaEnded);
			} catch (err) {
				await adapter.sendText(target, errorText(err));
			}
			return;
		}
		if (root.quota_tokens === null) {
			await adapter.sendText(target, m.noQuota);
			return;
		}
		const status = quotaStatus(Number(root.quota_tokens), Number(root.budget_used_tokens));
		await adapter.sendText(
			target,
			status.kind === "exhausted"
				? m.quotaUsedUp(status.over, status.used)
				: m.quotaRemaining(status.used, status.remaining),
		);
	}

	async decideFromCommand(
		adapter: ChannelAdapter,
		row: ChannelRow,
		message: import("./model.ts").InboundMessage,
		user: SessionUser,
		target: ChannelTarget,
		command: { name: string; args: string[] },
		m: BotMessages,
	): Promise<void> {
		const decision = command.name === "approve" ? "approved" : "rejected";
		// `/approve` never decides a signature wait: only rejecting one is a decision the chat may make.
		const authorizations = command.name === "reject";
		const explicit = command.args[0];
		let id: string | undefined;
		let reason = "";
		if (explicit !== undefined && (await this.#waitingApprovalKind(user, explicit, { authorizations })) !== undefined) {
			id = explicit;
			reason = command.name === "reject" ? command.args.slice(1).join(" ").trim().slice(0, 1000) : "";
		} else if (explicit !== undefined && command.name === "reject") {
			// `/reject <reason…>` without an id: a reason's first word is not a request id. If exactly one
			// request waits in this chat, every argument is the reason.
			const waiting = await this.#waitingApprovalsInChat(row, user, target, { authorizations });
			if (waiting.length === 1) {
				id = waiting[0]?.id;
				reason = command.args.join(" ").trim().slice(0, 1000);
			} else {
				await adapter.sendText(target, m.decideUsage(command.name, true));
				return;
			}
		} else if (command.args.length > 0) {
			await adapter.sendText(target, m.noWaitingApproval);
			return;
		} else {
			const waiting = await this.#waitingApprovalsInChat(row, user, target, { authorizations });
			if (waiting.length !== 1) {
				await adapter.sendText(target, m.decideUsage(command.name, command.name === "reject"));
				return;
			}
			id = waiting[0]?.id;
		}
		if (id === undefined) {
			await adapter.sendText(target, m.decideUsage(command.name, command.name === "reject"));
			return;
		}
		const thread = await channelThread(this.#options.db, row.id, adapter.platform, message.chatId);
		const result = await this.#decideApproval(user, id, decision, reason || undefined);
		if (!result) {
			await adapter.sendText(target, m.noWaitingApproval);
			return;
		}
		await this.#auditChannelApproval(user, result.kind, id, decision, row.name, adapter.platform, thread?.id);
		await this.#editDecided(result.key, decision, user.username, reason || undefined);
		await this.#sendResult(
			adapter,
			target,
			decision === "approved" ? m.approvedResult(user.username) : m.rejectedResult(user.username, reason || null),
		);
	}

	/**
	 * The wait a command may decide: a user's, still waiting, past Auto Review and with a rule chain. With
	 * `authorizations`, a signature wait of the user's task or task group is a valid target for a rejection.
	 */
	async #waitingApprovalKind(
		user: SessionUser,
		id: string,
		options: { authorizations: boolean },
	): Promise<WaitingKind | undefined> {
		const task = await this.#options.cluster.getTask(id);
		if (task && task.onBehalfOfUserId === user.userId) {
			if (
				task.state === "awaiting_approval" &&
				task.handlerType === "user" &&
				task.phase !== "reviewing" &&
				task.ruleChain
			) {
				return "task";
			}
			if (options.authorizations && task.state === "awaiting_authorization") return "authorization_task";
		}
		const group = await this.#options.taskGroups.get(id);
		if (group && group.onBehalfOfUserId === user.userId) {
			if (
				group.state === "awaiting_approval" &&
				group.handlerType === "user" &&
				group.phase !== "reviewing" &&
				group.ruleChain
			) {
				return "task_group";
			}
			// A group with running members keeps its own state `running` while other members still wait.
			if (
				options.authorizations &&
				(group.state === "awaiting_authorization" ||
					group.tasks.some((member) => member.state === "awaiting_authorization"))
			) {
				return "authorization_task_group";
			}
		}
		const call = await getExternalCall(this.#options.db, id);
		if (
			call &&
			call.on_behalf_of_user_id === user.userId &&
			call.state === "awaiting_approval" &&
			call.handler_type === "user" &&
			approvalPhaseOf(call.state, call.handler_type, call.approval) === "awaiting_user" &&
			call.rule_chain
		) {
			return "external_call";
		}
		// A terminal rule approval belongs to the terminal's user, like every other approval to its owner.
		const pty = this.#options.terminals?.pendingApprovalOf(id);
		if (pty && pty.terminal.userId === user.userId) return "pty";
		return undefined;
	}

	/** Waiting requests whose card is tracked for this chat: `/approve` and `/reject` without an id use them. */
	async #waitingApprovalsInChat(
		row: ChannelRow,
		user: SessionUser,
		target: ChannelTarget,
		options: { authorizations: boolean },
	): Promise<{ id: string; kind: WaitingKind }[]> {
		const waiting: { id: string; kind: WaitingKind }[] = [];
		for (const [key, tracked] of this.#tracked) {
			if (tracked.adapterName !== row.name) continue;
			if (tracked.target.chatId !== target.chatId) continue;
			if (key.startsWith("quota:")) continue;
			const [kind, id] = key.split(":");
			if (!id || (kind !== "task" && kind !== "task_group" && kind !== "external_call" && kind !== "pty")) continue;
			if (waiting.some((entry) => entry.id === id)) continue;
			const actual = await this.#waitingApprovalKind(user, id, options);
			if (actual !== undefined) waiting.push({ id, kind: actual });
		}
		return waiting;
	}

	/** The result line after a decision, rendered natively for the adapter (never Markdown converted). */
	async #sendResult(adapter: ChannelAdapter, target: ChannelTarget, line: string): Promise<void> {
		await adapter.sendText(target, renderCardLine(line, this.#formatOf(adapter)), this.#plainOption(adapter));
	}

	async #decideApproval(
		user: SessionUser,
		id: string,
		decision: "approved" | "rejected",
		reason?: string,
		expectedKind?: WaitingKind,
	): Promise<{ kind: WaitingKind; key: string } | undefined> {
		// An authorization wait can only be rejected; `/approve` and an approve button never target one.
		const kind = await this.#waitingApprovalKind(user, id, { authorizations: decision === "rejected" });
		if (!kind || (expectedKind !== undefined && expectedKind !== kind)) return undefined;
		const by = { type: "user" as const, id: user.userId, onBehalfOfUserId: user.userId };
		if (kind === "authorization_task") {
			// The same server function as POST /tasks/{id}/authorization/reject.
			const ok = await this.#options.cluster.rejectAuthorization(id, reason ?? "", by);
			if (!ok) return undefined;
			return { kind, key: approvalKey("task", id) };
		}
		if (kind === "authorization_task_group") {
			// The same server function as POST /task-groups/{id}/authorization/reject.
			const ok = await this.#options.taskGroups.rejectAuthorization(id, reason ?? "", by);
			if (!ok) return undefined;
			return { kind, key: approvalKey("task_group", id) };
		}
		if (kind === "pty") {
			const found = this.#options.terminals?.pendingApprovalOf(id);
			if (!found) return undefined;
			try {
				await this.#options.terminals?.decideApproval(found.terminal, user, {
					decision: decision === "approved" ? "approve" : "reject",
					...(reason ? { reason } : {}),
				});
			} catch {
				return undefined;
			}
			return { kind, key: approvalKey("pty", id) };
		}
		const record = {
			decision,
			by,
			at: new Date().toISOString(),
			...(reason ? { reason } : {}),
		};
		if (kind === "task") {
			const ok = await this.#options.cluster.decide(id, record, { handlerType: "user" });
			if (!ok) return undefined;
			return { kind, key: approvalKey("task", id) };
		}
		if (kind === "task_group") {
			const ok = await this.#options.taskGroups.decide(id, record, { handlerType: "user" });
			if (!ok) return undefined;
			return { kind, key: approvalKey("task_group", id) };
		}
		const ok = await decideExternalCall(this.#options.db, id, record, reason, { handlerType: "user" });
		if (!ok) return undefined;
		return { kind, key: approvalKey("external_call", id) };
	}

	async #auditChannelApproval(
		user: SessionUser,
		kind: WaitingKind,
		id: string,
		decision: string,
		channel: string,
		platform: string,
		threadId: string | undefined,
	): Promise<void> {
		await this.#options.audit.record({
			actor: userActor(user),
			action: "channel.approval",
			target: { type: "approval", id },
			detail: {
				channel,
				via: platform,
				...(threadId ? { thread_id: threadId } : {}),
				approval_kind: auditKindOf(kind),
				decision,
			},
		});
		// An external call's decision is the call's own event too, like the WebUI route's (doc/design/extensions.md).
		if (kind === "external_call") {
			// The decided row keeps its extension, tool and approval record; only its arguments are cleared.
			const row = await getExternalCall(this.#options.db, id);
			if (row) {
				await this.#options.audit.record(
					externalCallApprovalAudit(
						userActor(user),
						row,
						decision === "approved" ? "approve" : "reject",
						externalCallApproval(row)?.decision?.reason,
						{ channel, platform, ...(threadId ? { threadId } : {}) },
					),
				);
			}
		}
	}

	async #editDecided(
		key: string,
		decision: "approved" | "rejected",
		by: string,
		reason: string | undefined,
		pressed?: { adapterName: string; target: ChannelTarget; messageId: string; locale: UserSettingsLocale },
	): Promise<void> {
		if (this.#settling.has(key)) return;
		const tracked = this.#tracked.get(key);
		if (tracked) {
			this.#settling.add(key);
			try {
				this.#tracked.delete(key);
				const m = messagesFor(tracked.locale);
				const ending = decision === "approved" ? m.approvedResult(by) : m.rejectedResult(by, reason ?? null);
				await this.#replaceMessage(
					tracked.adapterName,
					tracked.target,
					tracked.messageId,
					tracked.card,
					tracked.suffix,
					ending,
					tracked.locale,
				);
			} finally {
				this.#settling.delete(key);
			}
			return;
		}
		// The tracked entry may have been evicted; the pressed message itself is still worth clearing.
		if (!pressed) return;
		const m = messagesFor(pressed.locale);
		const ending = decision === "approved" ? m.approvedResult(by) : m.rejectedResult(by, reason ?? null);
		await this.#replaceMessage(
			pressed.adapterName,
			pressed.target,
			pressed.messageId,
			null,
			null,
			ending,
			pressed.locale,
		);
	}

	async pressDecision(
		row: ChannelRow,
		press: import("./model.ts").ButtonPress,
		user: SessionUser,
		adapter: ChannelAdapter,
		target: ChannelTarget,
		locale: UserSettingsLocale,
		m: BotMessages,
	): Promise<void> {
		const [, kind, id, action] = press.data.split(":");
		if (!kind || !id || !action) return;
		const approvalKind =
			kind === "t"
				? "task"
				: kind === "g"
					? "task_group"
					: kind === "e"
						? "external_call"
						: kind === "p"
							? "pty"
							: undefined;
		if (!approvalKind || (action !== "a" && action !== "r")) return;
		const decision = action === "a" ? "approved" : "rejected";
		const thread = await channelThread(this.#options.db, row.id, adapter.platform, press.chatId);
		const result = await this.#decideApproval(user, id, decision);
		if (!result) {
			await adapter.sendText(target, m.approvalNoLongerWaiting);
			return;
		}
		await this.#auditChannelApproval(user, result.kind, id, decision, row.name, adapter.platform, thread?.id);
		// Delete the card (or edit it if the platform cannot delete), never leaving a stale approval.
		await this.#editDecided(result.key, decision, user.username, undefined, {
			adapterName: row.name,
			target,
			messageId: press.messageId,
			locale,
		});
	}

	async rejectInterruptedWaits(
		waits: readonly SessionDecision[],
		user: SessionUser,
		via: { channel: string; platform: string; threadId: string },
	): Promise<void> {
		for (const wait of waits) {
			if (wait.kind === "authorization_pty") {
				const terminals = this.#options.terminals;
				if (terminals?.pendingAuthorizations().includes(wait.terminal)) {
					terminals.rejectAuthorization(wait.terminal, undefined);
				}
				continue;
			}
			const decided = await this.#decideApproval(user, wait.id, "rejected", undefined, wait.kind);
			if (!decided) continue;
			await this.#auditChannelApproval(
				user,
				decided.kind,
				wait.id,
				"rejected",
				via.channel,
				via.platform,
				via.threadId,
			);
			await this.#editDecided(decided.key, "rejected", user.username, undefined);
		}
	}

	/** Re-reads the current waits for the session's root. */
	async refreshWaits(sessionId: string): Promise<void> {
		const rootId = (await rootSessionIdOf(this.#options.db, sessionId)) ?? sessionId;
		try {
			// A state change during a sync is a hint that the waits changed again: the reconciler runs the sync
			// once more after the current pass, so the last pass reads data newer than the last request.
			await this.#waitSyncs.run(rootId, () => this.#syncRootWaits(rootId));
		} catch (err) {
			log.error("syncing waits of root {rootId} failed: {error}", { rootId, error: err });
		}
	}

	/** Re-reads waits that have no session. */
	async refreshOrphanWaits(): Promise<void> {
		// Do not wait behind a slow full sweep: an orphan's card must settle as soon as its row does.
		await this.#settleTrackedMessages();
		await this.#orphanSyncs.run("orphans", () => this.#syncOrphanWaits());
	}

	/** Starts one full wait sweep in the background, coalescing changes that arrive while it runs. */
	queueSync(): void {
		void this.#fullSyncs
			.run("all", () => this.#syncAllWaits())
			.catch((err: unknown) => {
				log.error("syncing waiting approvals failed: {error}", { error: err });
			});
	}

	async #syncAllWaits(): Promise<void> {
		if (this.#options.isStopped()) return;
		await this.#settleTrackedMessages();
		const rows = await this.#options.db
			.selectFrom("sessions")
			.select("root_session_id")
			.where("state", "=", "awaiting")
			.groupBy("root_session_id")
			.execute();
		for (const row of rows) {
			try {
				await this.#waitSyncs.run(row.root_session_id, () => this.#syncRootWaits(row.root_session_id));
			} catch (err) {
				log.error("syncing waits of root {rootId} failed: {error}", { rootId: row.root_session_id, error: err });
			}
		}
		await this.#orphanSyncs.run("orphans", () => this.#syncOrphanWaits());
	}

	async #syncRootWaits(rootId: string): Promise<void> {
		await this.#settleTrackedMessages(rootId);
		const owner = await sessionOwner(this.#options.db, rootId);
		if (!owner) return;
		const route = await this.#options.routeForSession(rootId);
		// Pushed texts follow the account they are routed to when the user has no saved locale.
		const locale = botLocale(await this.#options.userLocale(owner), route?.account.language_code);
		const m = messagesFor(locale);
		// A task that belongs to a task group is authorized through the group, so only the group's card is sent.
		const tasks = await this.#options.db
			.selectFrom("tasks")
			.select(["id", "state", "handler_type", "on_behalf_of_user_id", "approval"])
			.where("root_session_id", "=", rootId)
			.where("task_group_id", "is", null)
			.where("state", "in", ["awaiting_approval", "awaiting_authorization"])
			.execute();
		for (const task of tasks) await this.#syncTaskWait(rootId, task, owner, route, locale, m);
		// A partly dispatched group is `running`, so its signature wait is found through its waiting members.
		const waitingGroupIds = await waitingAuthorizationGroupIds(this.#options.db, rootId);
		const groups = await this.#options.db
			.selectFrom("task_groups")
			.select(["id", "state", "handler_type", "on_behalf_of_user_id", "approval"])
			.where("root_session_id", "=", rootId)
			.where((eb) =>
				waitingGroupIds.length === 0
					? eb("state", "in", ["awaiting_approval", "awaiting_authorization"])
					: eb.or([
							eb("state", "in", ["awaiting_approval", "awaiting_authorization"]),
							eb("id", "in", waitingGroupIds),
						]),
			)
			.execute();
		for (const group of groups) await this.#syncGroupWait(rootId, group, owner, route, locale, m);
		const calls = await this.#options.db
			.selectFrom("external_calls")
			.select(["id", "state", "handler_type", "on_behalf_of_user_id", "approval"])
			.where("root_session_id", "=", rootId)
			.where("state", "=", "awaiting_approval")
			.execute();
		for (const call of calls) await this.#syncCallWait(rootId, call, owner, route, locale, m);
		const ptyWaiting = await this.#syncPtyWaits(rootId, owner, route, locale, m);
		await this.#syncQuotaWait(rootId, owner, route, locale, m);
		// A run waiting for the user shows no draft: drop any draft that a progress update created before the wait.
		if (ptyWaiting || hasWait(tasks, groups, calls, owner, new Set(waitingGroupIds))) this.#options.dropDraft(rootId);
	}

	/**
	 * Sends and settles the terminal rule approvals of one root session (doc/design/pty.md "Rules"): a
	 * memory-only wait, found through the acting session and rendered from the same compact request every
	 * other approval carries. Returns whether one is waiting.
	 */
	async #syncPtyWaits(
		rootId: string,
		owner: string,
		route: ApprovalRoute | undefined,
		locale: UserSettingsLocale,
		m: BotMessages,
	): Promise<boolean> {
		const terminals = this.#options.terminals;
		if (!terminals) return false;
		const waiting = terminals.pendingApprovals();
		if (waiting.length === 0) return false;
		const sessions = await this.#options.db
			.selectFrom("sessions")
			.select("id")
			.where((eb) => eb.or([eb("id", "=", rootId), eb("root_session_id", "=", rootId)]))
			.execute();
		const ids = new Set(sessions.map((row) => row.id));
		let any = false;
		for (const { terminal, approval } of waiting) {
			if (!ids.has(approval.sessionId) || terminal.userId !== owner) continue;
			any = true;
			const key = approvalKey("pty", terminal.id);
			if (!route || this.#tracked.has(key)) continue;
			const request = await approvalRequestForPty(this.#options.db, terminal, approval);
			const card = m.approvalCard(request, {
				withButtons: route.adapter.capabilities.buttons,
				withSource: route.notification === true,
			});
			const buttons = route.adapter.capabilities.buttons
				? [
						[
							{ text: m.approveButton, data: `ap:p:${terminal.id}:a` },
							{ text: m.rejectButton, data: `ap:p:${terminal.id}:r` },
						],
					]
				: [];
			await this.#sendTracked(key, rootId, route, card, buttons, locale, true);
		}
		return any;
	}

	async #syncTaskWait(
		rootId: string,
		task: {
			id: string;
			state: string;
			handler_type: string | null;
			on_behalf_of_user_id: string;
			approval: string | null;
		},
		owner: string,
		route: ApprovalRoute | undefined,
		locale: UserSettingsLocale,
		m: BotMessages,
	): Promise<void> {
		if (task.on_behalf_of_user_id !== owner) return;
		const key = approvalKey("task", task.id);
		if (task.state === "awaiting_authorization") {
			// The approval card of the same task is settled first; the signature card follows it.
			const tracked = this.#tracked.get(key);
			if (tracked?.kind === "approval") return;
			const view = await this.#options.cluster.getTask(task.id);
			if (!view) return;
			const options = signatureCardOptions([view.authorization]);
			if (!options) return;
			const request = await approvalRequestForTask(this.#options.db, view);
			const link = this.#options.webUrl(`/approvals/tasks/${task.id}`);
			const card = m.signatureCard(request, link, {
				...options,
				withButtons: route?.adapter.capabilities.buttons === true,
				withSource: route?.notification === true,
			});
			if (tracked) {
				// A sync pass may write new options while the wait goes on: show the current ones.
				await this.#refreshSignatureCard(tracked, card, [task.id]);
				return;
			}
			if (!route) return;
			const buttons = route.adapter.capabilities.buttons ? [[{ text: m.rejectButton, data: `ap:t:${task.id}:r` }]] : [];
			await this.#sendTracked(key, rootId, route, card, buttons, locale, true, "signature", [task.id]);
			return;
		}
		if (task.handler_type !== "user") return;
		if (approvalPhaseOf(task.state, task.handler_type, task.approval) === "reviewing") return;
		if (!route || this.#tracked.has(key)) return;
		const view = await this.#options.cluster.getTask(task.id);
		if (!view) return;
		const request = await approvalRequestForTask(this.#options.db, view);
		const card = m.approvalCard(request, {
			withButtons: route.adapter.capabilities.buttons,
			withSource: route.notification === true,
		});
		const buttons = route.adapter.capabilities.buttons
			? [
					[
						{ text: m.approveButton, data: `ap:t:${task.id}:a` },
						{ text: m.rejectButton, data: `ap:t:${task.id}:r` },
					],
				]
			: [];
		await this.#sendTracked(key, rootId, route, card, buttons, locale, true);
	}

	async #syncGroupWait(
		rootId: string,
		group: {
			id: string;
			state: string;
			handler_type: string | null;
			on_behalf_of_user_id: string;
			approval: string | null;
		},
		owner: string,
		route: ApprovalRoute | undefined,
		locale: UserSettingsLocale,
		m: BotMessages,
	): Promise<void> {
		if (group.on_behalf_of_user_id !== owner) return;
		const key = approvalKey("task_group", group.id);
		// A group whose members are partly running keeps the state `running`; it still waits when one member
		// is in `awaiting_authorization` (doc/design/execution.md "Task groups").
		if (group.state === "awaiting_authorization" || group.state === "running") {
			const tracked = this.#tracked.get(key);
			if (tracked?.kind === "approval") return;
			const view = await this.#options.taskGroups.get(group.id);
			if (!view) return;
			const waiting = view.tasks.filter((member) => member.state === "awaiting_authorization");
			const options = signatureCardOptions(waiting.map((member) => member.authorization));
			if (!options) return;
			const request = await approvalRequestForTaskGroup(this.#options.db, view);
			const link = this.#options.webUrl(`/approvals/task-groups/${group.id}`);
			const card = m.signatureCard(request, link, {
				...options,
				withButtons: route?.adapter.capabilities.buttons === true,
				withSource: route?.notification === true,
			});
			if (tracked) {
				// A sync pass may write new shared options while the wait goes on: show the current ones.
				await this.#refreshSignatureCard(
					tracked,
					card,
					waiting.map((member) => member.id),
				);
				return;
			}
			if (!route) return;
			const buttons = route.adapter.capabilities.buttons
				? [[{ text: m.rejectButton, data: `ap:g:${group.id}:r` }]]
				: [];
			await this.#sendTracked(
				key,
				rootId,
				route,
				card,
				buttons,
				locale,
				true,
				"signature",
				waiting.map((member) => member.id),
			);
			return;
		}
		if (group.handler_type !== "user") return;
		if (approvalPhaseOf(group.state, group.handler_type, group.approval) === "reviewing") return;
		if (!route || this.#tracked.has(key)) return;
		const view = await this.#options.taskGroups.get(group.id);
		if (!view) return;
		const request = await approvalRequestForTaskGroup(this.#options.db, view);
		const card = m.approvalCard(request, {
			withButtons: route.adapter.capabilities.buttons,
			withSource: route.notification === true,
		});
		const buttons = route.adapter.capabilities.buttons
			? [
					[
						{ text: m.approveButton, data: `ap:g:${group.id}:a` },
						{ text: m.rejectButton, data: `ap:g:${group.id}:r` },
					],
				]
			: [];
		await this.#sendTracked(key, rootId, route, card, buttons, locale, true);
	}

	async #syncCallWait(
		rootId: string,
		call: {
			id: string;
			state: string;
			handler_type: string | null;
			on_behalf_of_user_id: string;
			approval: string | null;
		},
		owner: string,
		route: ApprovalRoute | undefined,
		locale: UserSettingsLocale,
		m: BotMessages,
	): Promise<void> {
		if (call.on_behalf_of_user_id !== owner || call.handler_type !== "user") return;
		if (approvalPhaseOf(call.state, call.handler_type, call.approval) === "reviewing") return;
		const key = approvalKey("external_call", call.id);
		if (!route || this.#tracked.has(key)) return;
		const row = await getExternalCall(this.#options.db, call.id);
		if (!row) return;
		const view = (await externalCallViews(this.#options.db, [row]))[0];
		if (!view) return;
		const request = await approvalRequestForExternalCall(this.#options.db, view);
		const card = m.approvalCard(request, {
			withButtons: route.adapter.capabilities.buttons,
			withSource: route.notification === true,
		});
		const buttons = route.adapter.capabilities.buttons
			? [
					[
						{ text: m.approveButton, data: `ap:e:${call.id}:a` },
						{ text: m.rejectButton, data: `ap:e:${call.id}:r` },
					],
				]
			: [];
		await this.#sendTracked(key, rootId, route, card, buttons, locale, true);
	}

	/**
	 * Sends the waiting requests that have no root session (an API token's task, a user's direct task, an
	 * extension called outside a session) where their owner is notified (doc/design/channels.md "Approvals").
	 * They are tracked under the same `kind:id` keys and settled with the session-held cards.
	 */
	async #syncOrphanWaits(): Promise<void> {
		if (this.#options.isStopped()) return;
		const routes = new Map<string, Promise<ApprovalRoute | undefined>>();
		const routeFor = (owner: string): Promise<ApprovalRoute | undefined> => {
			let route = routes.get(owner);
			if (!route) {
				route = this.#options.routeForOwner(owner);
				routes.set(owner, route);
			}
			return route;
		};
		const context = async (owner: string) => {
			const route = await routeFor(owner);
			if (!route) return undefined;
			const locale = botLocale(await this.#options.userLocale(owner), route.account.language_code);
			return { route, locale, m: messagesFor(locale) };
		};
		const tasks = await this.#options.db
			.selectFrom("tasks")
			.select(["id", "state", "handler_type", "on_behalf_of_user_id", "approval"])
			.where("root_session_id", "is", null)
			.where("task_group_id", "is", null)
			.where("state", "in", ["awaiting_approval", "awaiting_authorization"])
			.execute();
		for (const task of tasks) {
			const key = approvalKey("task", task.id);
			const signature = task.state === "awaiting_authorization";
			const tracked = this.#tracked.get(key);
			// An approval card is settled before its signature card follows; an approval card never changes.
			if (tracked?.kind === "approval") continue;
			if (!signature) {
				if (tracked) continue;
				if (task.handler_type !== "user") continue;
				if (approvalPhaseOf(task.state, task.handler_type, task.approval) === "reviewing") continue;
			}
			const view = await this.#options.cluster.getTask(task.id);
			if (!view) continue;
			const options = signature ? signatureCardOptions([view.authorization]) : null;
			if (signature && !options) continue;
			const sent = await context(task.on_behalf_of_user_id);
			if (!sent) continue;
			const request = await approvalRequestForTask(this.#options.db, view);
			const card = options
				? sent.m.signatureCard(request, this.#options.webUrl(`/approvals/tasks/${task.id}`), {
						...options,
						withButtons: sent.route.adapter.capabilities.buttons,
						withSource: sent.route.notification === true,
					})
				: sent.m.approvalCard(request, {
						withButtons: sent.route.adapter.capabilities.buttons,
						withSource: sent.route.notification === true,
					});
			if (tracked) {
				// A sync pass changed the options of a waiting task without a session: edit its card.
				await this.#refreshSignatureCard(tracked, card, [task.id]);
				continue;
			}
			const buttons = signature
				? sent.route.adapter.capabilities.buttons
					? [[{ text: sent.m.rejectButton, data: `ap:t:${task.id}:r` }]]
					: []
				: sent.route.adapter.capabilities.buttons
					? [
							[
								{ text: sent.m.approveButton, data: `ap:t:${task.id}:a` },
								{ text: sent.m.rejectButton, data: `ap:t:${task.id}:r` },
							],
						]
					: [];
			await this.#sendTracked(
				key,
				null,
				sent.route,
				card,
				buttons,
				sent.locale,
				true,
				signature ? "signature" : "approval",
				signature ? [task.id] : [],
			);
		}
		const waitingGroupIds = await waitingAuthorizationGroupIds(this.#options.db, null);
		const groups = await this.#options.db
			.selectFrom("task_groups")
			.select(["id", "state", "handler_type", "on_behalf_of_user_id", "approval"])
			.where("root_session_id", "is", null)
			.where((eb) =>
				waitingGroupIds.length === 0
					? eb("state", "in", ["awaiting_approval", "awaiting_authorization"])
					: eb.or([
							eb("state", "in", ["awaiting_approval", "awaiting_authorization"]),
							eb("id", "in", waitingGroupIds),
						]),
			)
			.execute();
		for (const group of groups) {
			const key = approvalKey("task_group", group.id);
			const view = await this.#options.taskGroups.get(group.id);
			if (!view) continue;
			// A partly dispatched group is `running` while a member still waits for a signature.
			const waiting = view.tasks.filter((member) => member.state === "awaiting_authorization");
			const signature = group.state === "awaiting_authorization" || waiting.length > 0;
			const tracked = this.#tracked.get(key);
			if (tracked?.kind === "approval") continue;
			if (!signature) {
				if (tracked) continue;
				if (group.handler_type !== "user") continue;
				if (approvalPhaseOf(group.state, group.handler_type, group.approval) === "reviewing") continue;
			}
			const options = signature ? signatureCardOptions(waiting.map((member) => member.authorization)) : null;
			if (signature && !options) continue;
			const sent = await context(group.on_behalf_of_user_id);
			if (!sent) continue;
			const request = await approvalRequestForTaskGroup(this.#options.db, view);
			const card = options
				? sent.m.signatureCard(request, this.#options.webUrl(`/approvals/task-groups/${group.id}`), {
						...options,
						withButtons: sent.route.adapter.capabilities.buttons,
						withSource: sent.route.notification === true,
					})
				: sent.m.approvalCard(request, {
						withButtons: sent.route.adapter.capabilities.buttons,
						withSource: sent.route.notification === true,
					});
			if (tracked) {
				// A sync pass changed the shared options of a group without a session: edit its card.
				await this.#refreshSignatureCard(
					tracked,
					card,
					waiting.map((member) => member.id),
				);
				continue;
			}
			const buttons = signature
				? sent.route.adapter.capabilities.buttons
					? [[{ text: sent.m.rejectButton, data: `ap:g:${group.id}:r` }]]
					: []
				: sent.route.adapter.capabilities.buttons
					? [
							[
								{ text: sent.m.approveButton, data: `ap:g:${group.id}:a` },
								{ text: sent.m.rejectButton, data: `ap:g:${group.id}:r` },
							],
						]
					: [];
			await this.#sendTracked(
				key,
				null,
				sent.route,
				card,
				buttons,
				sent.locale,
				true,
				signature ? "signature" : "approval",
				waiting.map((member) => member.id),
			);
		}
		const callRows = await this.#options.db
			.selectFrom("external_calls")
			.selectAll()
			.where("root_session_id", "is", null)
			.where("state", "=", "awaiting_approval")
			.where("handler_type", "=", "user")
			.execute();
		for (const view of await externalCallViews(this.#options.db, callRows)) {
			const key = approvalKey("external_call", view.id);
			if (this.#tracked.has(key) || view.phase === "reviewing") continue;
			const sent = await context(view.onBehalfOfUserId);
			if (!sent) continue;
			const request = await approvalRequestForExternalCall(this.#options.db, view);
			const card = sent.m.approvalCard(request, {
				withButtons: sent.route.adapter.capabilities.buttons,
				withSource: sent.route.notification === true,
			});
			const buttons = sent.route.adapter.capabilities.buttons
				? [
						[
							{ text: sent.m.approveButton, data: `ap:e:${view.id}:a` },
							{ text: sent.m.rejectButton, data: `ap:e:${view.id}:r` },
						],
					]
				: [];
			await this.#sendTracked(key, null, sent.route, card, buttons, sent.locale, true);
		}
	}

	async #syncQuotaWait(
		rootId: string,
		owner: string,
		route: ApprovalRoute | undefined,
		locale: UserSettingsLocale,
		m: BotMessages,
	): Promise<void> {
		const key = `quota:${rootId}`;
		const root = await this.#options.db
			.selectFrom("sessions")
			.select(["id", "title", "quota_tokens", "budget_used_tokens", "owner_user_id"])
			.where("id", "=", rootId)
			.executeTakeFirst();
		if (!root || root.owner_user_id !== owner) return;
		const paused = await this.#options.db
			.selectFrom("sessions")
			.select("id")
			.where("waiting_level_id", "=", rootId)
			.where("waiting_kind", "=", "quota")
			.where("state", "=", "awaiting")
			.limit(1)
			.executeTakeFirst();
		if (!paused) return;
		if (!route || this.#tracked.has(key)) return;
		const card = m.quotaCard(
			clip(displaySessionTitle(root.title, m), 80),
			quotaStatus(root.quota_tokens === null ? null : Number(root.quota_tokens), Number(root.budget_used_tokens)),
		);
		await this.#sendTracked(key, rootId, route, card, [], locale);
	}

	#formatOf(adapter: ChannelAdapter): CardFormat {
		return adapter.capabilities.markdown ? "markdown" : "plain";
	}

	/** A plain surface's card text has already been rendered as plain; do not run it through Markdown. */
	#plainOption(adapter: ChannelAdapter): { plain: true } | undefined {
		return adapter.capabilities.markdown ? undefined : { plain: true };
	}

	/**
	 * Edits a tracked signature card whose options changed (a sync pass wrote new options: a window closed,
	 * a payload was refreshed, a member left the group's wait), keeping the message, its buttons and its suffix.
	 */
	async #refreshSignatureCard(tracked: TrackedMessage, card: ChatCard, members: readonly string[]): Promise<void> {
		// Every task that waited while the card was up decides its ending, also when the text stays the same.
		tracked.members = [...new Set([...tracked.members, ...members])];
		if (this.#settling.has(tracked.key) || JSON.stringify(tracked.card) === JSON.stringify(card)) return;
		const adapter = this.#options.adapterFor(tracked.adapterName);
		if (!adapter) return;
		const m = messagesFor(tracked.locale);
		const text = renderCard(card, m.card, this.#formatOf(adapter));
		const body = tracked.suffix === "" ? text : `${text}\n\n${tracked.suffix}`;
		try {
			await adapter.editText(tracked.target, tracked.messageId, body, {
				...(this.#plainOption(adapter) ?? {}),
				buttons: tracked.buttons,
			});
			tracked.card = card;
		} catch (err) {
			log.error("refreshing a signature card failed: {error}", { error: err });
		}
	}

	async #sendTracked(
		key: string,
		rootId: string | null,
		route: ApprovalRoute,
		card: ChatCard,
		buttons: readonly (readonly import("./model.ts").ChannelButton[])[],
		locale: UserSettingsLocale,
		waiting?: boolean,
		kind: TrackedKind = "approval",
		members: readonly string[] = [],
	): Promise<void> {
		// The run now waits for the user: its draft expires on its own and is not shown again until the run goes on.
		if (waiting === true && rootId !== null) this.#options.dropDraft(rootId);
		const m = messagesFor(locale);
		const buttonsOn = route.adapter.capabilities.buttons;
		const withSwitch =
			rootId !== null && route.thread === undefined && buttonsOn
				? [...buttons, [{ text: m.openSession, data: `switch:${rootId}` }]]
				: buttons;
		// The card is rendered natively for the surface: Markdown for Telegram, plain text for Satori.
		const format = this.#formatOf(route.adapter);
		const text = renderCard(card, m.card, format);
		// A card already names the request; the session link is only for a notification without a thread and
		// without buttons. A signature card carries its own WebUI link.
		const link =
			kind === "approval" && rootId !== null && route.thread === undefined && !buttonsOn
				? this.#options.webUrl(`/sessions/${rootId}`)
				: null;
		const suffix = link === null ? "" : m.openSessionLink(link);
		const body = suffix === "" ? text : `${text}\n\n${suffix}`;
		let sent: SentMessage;
		try {
			sent = await route.adapter.sendText(route.target, body, {
				buttons: withSwitch,
				...(this.#plainOption(route.adapter) ?? {}),
			});
		} catch (err) {
			log.error("sending an approval message failed: {error}", { error: err });
			return;
		}
		if (this.#tracked.size >= TRACKED_MESSAGES_LIMIT && !this.#tracked.has(key)) {
			const oldest = this.#tracked.keys().next().value;
			if (oldest !== undefined) this.#tracked.delete(oldest);
		}
		this.#tracked.set(key, {
			key,
			rootSessionId: rootId,
			adapterName: route.adapterName,
			target: route.target,
			messageId: sent.messageId,
			card,
			buttons: withSwitch,
			suffix,
			locale,
			kind,
			members,
		});
		// A decision can land while the card is being sent, before its message id is known. Check once more
		// after this tick so the card is not left behind until the fallback sweep.
		setTimeout(() => {
			if (!this.#options.isStopped()) {
				void this.#settleTrackedMessages().catch((err: unknown) => {
					log.error("settling a just-sent wait message failed: {error}", { error: err });
				});
			}
		}, 0).unref?.();
	}

	/**
	 * Settles tracked messages whose wait is over, saying how it ended (doc/design/channels.md
	 * "Approvals"): one root session's cards, or every card when `rootId` is undefined. A full sweep
	 * reaches a decision made elsewhere even when the session's state did not change (or it has no
	 * session). The key is claimed before the ending is read, so a decision made at the same moment (a
	 * button, a command, `#editDecided`) cannot settle the same card too and post a second result.
	 */
	async #settleTrackedMessages(rootId?: string): Promise<void> {
		if (rootId === undefined && this.#options.isStopped()) return;
		for (const [key, tracked] of [...this.#tracked]) {
			if (rootId !== undefined && tracked.rootSessionId !== rootId) continue;
			if (this.#settling.has(key)) continue;
			this.#settling.add(key);
			try {
				const ending = await this.#waitEnding(tracked, messagesFor(tracked.locale));
				if (ending === undefined) continue;
				this.#tracked.delete(key);
				await this.#replaceMessage(
					tracked.adapterName,
					tracked.target,
					tracked.messageId,
					tracked.card,
					tracked.suffix,
					ending,
					tracked.locale,
				);
			} finally {
				this.#settling.delete(key);
			}
		}
	}

	/**
	 * A decided wait message is removed (doc/design/channels.md "Approvals"). A platform that cannot delete
	 * falls back to replacing only the card's hints with the one-line result, so the body stays; when it cannot
	 * edit either, the result is sent as a new message.
	 */
	async #replaceMessage(
		adapterName: string,
		target: ChannelTarget,
		messageId: string,
		card: ChatCard | null,
		suffix: string | null,
		ending: string,
		locale: UserSettingsLocale,
	): Promise<void> {
		const adapter = this.#options.adapterFor(adapterName);
		if (!adapter) return;
		const m = messagesFor(locale);
		const format = this.#formatOf(adapter);
		const plain = this.#plainOption(adapter);
		try {
			await adapter.deleteMessage(target, messageId);
			return;
		} catch (err) {
			log.error("deleting a decided wait message failed; editing it instead: {error}", { error: err });
		}
		const body =
			card === null ? renderCardLine(ending, format) : renderCard({ ...card, hints: [ending] }, m.card, format);
		const text = suffix === null || suffix === "" ? body : `${body}\n\n${suffix}`;
		try {
			await adapter.editText(target, messageId, text, plain);
			return;
		} catch (err) {
			log.error("editing a decided wait message failed; sending the result instead: {error}", { error: err });
		}
		try {
			await adapter.sendText(target, renderCardLine(ending, format), plain);
		} catch (err) {
			log.error("sending a decided wait result failed: {error}", { error: err });
		}
	}

	/** `undefined` while the wait goes on; otherwise how it ended. */
	async #waitEnding(tracked: TrackedMessage, m: BotMessages): Promise<string | undefined> {
		const { key, kind: card } = tracked;
		if (key.startsWith("quota:")) {
			const rootId = key.slice("quota:".length);
			const row = await this.#options.db
				.selectFrom("sessions")
				.select("state")
				.where("id", "=", rootId)
				.executeTakeFirst();
			if (!row) return m.expiredResult;
			if (row.state === "awaiting") {
				const paused = await this.#options.db
					.selectFrom("sessions")
					.select("id")
					.where("waiting_level_id", "=", rootId)
					.where("waiting_kind", "=", "quota")
					.where("state", "=", "awaiting")
					.limit(1)
					.executeTakeFirst();
				return paused ? undefined : m.expiredResult;
			}
			return m.expiredResult;
		}
		const [kind, id] = key.split(":");
		if (!kind || !id) return m.expiredResult;
		if (kind === "task") {
			const row = await this.#options.db
				.selectFrom("tasks")
				.select(["state", "approval", "error_code", "error_message", "authorization", "on_behalf_of_user_id"])
				.where("id", "=", id)
				.executeTakeFirst();
			if (!row) return m.expiredResult;
			if (card === "signature") {
				if (row.state === "awaiting_authorization") return undefined;
				return this.#authorizationEnding([row], m);
			}
			if (row.state === "awaiting_approval") return undefined;
			return this.#decisionEnding(row.approval, m);
		}
		if (kind === "task_group") {
			const row = await this.#options.db
				.selectFrom("task_groups")
				.select(["state", "approval"])
				.where("id", "=", id)
				.executeTakeFirst();
			if (!row) return m.expiredResult;
			if (card === "signature") {
				// The group still waits while any member does, also one that only began waiting since.
				const waiting = await this.#options.db
					.selectFrom("tasks")
					.select("id")
					.where("task_group_id", "=", id)
					.where("state", "=", "awaiting_authorization")
					.limit(1)
					.executeTakeFirst();
				if (waiting) return undefined;
				// Only the members that waited while the card was up decide how it ended.
				const members =
					tracked.members.length === 0
						? []
						: await this.#options.db
								.selectFrom("tasks")
								.select(["state", "error_code", "error_message", "authorization", "on_behalf_of_user_id"])
								.where("task_group_id", "=", id)
								.where("id", "in", tracked.members)
								.execute();
				return this.#authorizationEnding(members, m);
			}
			if (row.state === "awaiting_approval") return undefined;
			return this.#decisionEnding(row.approval, m);
		}
		if (kind === "pty") {
			const terminal = this.#options.terminals?.get(id);
			if (!terminal) return m.expiredResult;
			if (terminal.approval) return undefined;
			const last = terminal.approvalDecision;
			if (last?.by.type === "user" && last.by.id !== "system") {
				const username = (await this.#username(last.by.id)) ?? last.by.id;
				return last.decision === "approved"
					? m.approvedResult(username)
					: m.rejectedResult(username, last.reason ?? null);
			}
			return m.expiredResult;
		}
		const row = await getExternalCall(this.#options.db, id);
		if (!row) return m.expiredResult;
		if (row.state === "awaiting_approval") return undefined;
		return this.#decisionEnding(row.approval, m);
	}

	/**
	 * A decision names its decider: a user's decision reads their username, Auto Review reads its own name,
	 * and every other way a wait ended (rules changed, the row was cancelled, the session stopped) is
	 * "Expired".
	 */
	/**
	 * How a signature wait ended, from the tasks it covered: the owner rejected it, it ran out of time, the
	 * task was sent to its node, or nothing could authorize it.
	 */
	async #authorizationEnding(
		rows: readonly {
			state: string;
			error_code: string | null;
			error_message: string | null;
			authorization: string | null;
			on_behalf_of_user_id: string;
		}[],
		m: BotMessages,
	): Promise<string> {
		const rejected = rows.find((row) => row.error_code === AUTHORIZATION_DECLINED);
		if (rejected) {
			// Only the owner can reject a signature wait.
			const owner = await this.#options.db
				.selectFrom("users")
				.select("username")
				.where("id", "=", rejected.on_behalf_of_user_id)
				.executeTakeFirst();
			return m.rejectedResult(owner?.username ?? rejected.on_behalf_of_user_id, rejected.error_message);
		}
		if (rows.some((row) => parseTaskAuthorization(row.authorization)?.dispatchedPath != null)) {
			return m.authorizedResult;
		}
		if (rows.length > 0 && rows.every((row) => row.error_code === "authorization_wait_expired")) {
			return m.expiredResult;
		}
		const failed = rows.find((row) => row.error_message);
		return failed?.error_message ? m.authorizationFailedResult(failed.error_message) : m.expiredResult;
	}

	async #decisionEnding(approvalJson: string | null, m: BotMessages): Promise<string> {
		if (!approvalJson) return m.expiredResult;
		try {
			const record = JSON.parse(approvalJson) as {
				decision?: { decision?: string; reason?: string; by?: { type?: string; id?: string } };
			};
			const decision = record.decision;
			if (!decision?.decision || !decision.by) return m.expiredResult;
			if (decision.by.type === "system" && decision.by.id === "auto-review" && decision.decision === "approved") {
				return m.approvedResult(m.card.autoReview);
			}
			if (decision.by.type !== "user" || decision.by.id === undefined || decision.by.id === "system") {
				return m.expiredResult;
			}
			const username = (await this.#username(decision.by.id)) ?? decision.by.id;
			return decision.decision === "approved"
				? m.approvedResult(username)
				: m.rejectedResult(username, decision.reason ?? null);
		} catch {
			return m.expiredResult;
		}
	}

	/** Re-reads every waiting approval, including those without a session (a test or manual sync). */
	async refreshAllWaits(): Promise<void> {
		await this.#fullSyncs.run("all", () => this.#syncAllWaits());
	}

	/** The decider's username for a card's result line; a deleted user keeps the id the decision stored. */
	async #username(userId: string): Promise<string | undefined> {
		const user = await this.#options.db
			.selectFrom("users")
			.select("username")
			.where("id", "=", userId)
			.executeTakeFirst();
		return user?.username;
	}
}
