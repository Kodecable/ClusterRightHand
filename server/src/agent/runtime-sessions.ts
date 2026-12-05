import type { ChatAttachment, SessionEntriesPage, SessionOutlinePage, SessionOutlineTurn, TurnUsage } from "@crh/api";
import { withAbortSignal } from "@earendil-works/chord/context";
import {
	type AgentEvent,
	type Conversation,
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord as PiEntryRecord,
	type SnapshotEvent as PiSnapshotEvent,
	type TaskId,
	ToolTask,
	type ToolTaskInput,
	watchEvents,
} from "@earendil-works/pi-durable";
import { sessionDecisionWaits } from "../approvals/waits.ts";
import { userActor } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { extensionNamesForUser, parseDisabledExtensionNames } from "../extensions/store.ts";
import { ruleRefs } from "../policy/refs.ts";
import type { Rule, RulePreset } from "../policy/rules.ts";
import { createRootRuleSet, deleteRuleSet, getRuleSet, setRulePreset } from "../policy/store.ts";
import { type SessionRow, sessionChain, sessionDescendants } from "../sessions/session-chain.ts";
import { forkedSessionTitle, writeSessionTitle } from "../sessions/titles.ts";
import { defaultOrgId } from "../storage/org.ts";
import { parseStoredTodos } from "../todos/todos.ts";
import { getUserSettings } from "../users/settings.ts";
import { encodeCursor } from "../util/cursor.ts";
import { isUniqueViolation, UserError } from "../util/errors.ts";
import { newId } from "../util/id.ts";
import { sessionExtensionViews } from "./extension.ts";
import { cancelInterruption, finishInterruption, outstandingInterruptions, reserveInterruption } from "./insert-now.ts";
import { type ModelRef, modelRefView, thinkingLevelOf } from "./models.ts";
import { pendingInputs } from "./pending-inputs.ts";
import { exhaustedLevel, setQuota } from "./quota.ts";
import { type ReviewHistoryEntry, type ReviewToolCallRecord, reviewHistoryEntries } from "./review-history.ts";
import type { RuntimeHost, SessionEvent, SessionInfo, SessionView } from "./runtime-core.ts";
import { conversationOf, loadConversation, loadSession } from "./runtime-core.ts";
import { endSessionWork, refreshState } from "./runtime-state.ts";
import { submit } from "./runtime-submissions.ts";
import { toEntryRecord, toSessionEvent, toSnapshotEvent } from "./session-events.ts";
import { markSessionsIdle, setSessionState } from "./session-state.ts";
import { isFinalAssistantEntry, isTurnStart, MAX_TURN_USAGE_ENTRIES, turnUsageOfEntries } from "./turn-usage.ts";

/**
 * Session lifecycle (doc/design/agent-runtime.md): creating a root (a user's session or a schedule run's), reading
 * and configuring it, stopping it, and reading its transcript. The session's run state lives in
 * runtime-state.ts; this module owns the row and the conversation around it.
 */

/** Entries a snapshot carries; older ones are paged through `GET /api/sessions/:id/entries`. */
const SNAPSHOT_ENTRIES = 100;

/** Whether a pi message is shown in the chat; the system prompt and tool schemas are not. */
function isShownMessage(message: { readonly role?: string }): boolean {
	return message.role !== "system";
}

/** System messages (the prompt and tool schemas) are not shown in the chat; neither is the entry that holds them. */
function isShownEntry(entry: { readonly model?: readonly { readonly role?: string }[] }): boolean {
	return (entry.model ?? []).every(isShownMessage);
}

/**
 * Whether a live pi event may reach the WebUI. The snapshot drops unseen entries; a live event that carries a
 * message or a full entry must apply the same rule here, or the system prompt would leak onto the live path only.
 */
function isShownEvent(event: AgentEvent): boolean {
	switch (event.type) {
		case "message_start":
			// `message_start` carries only the entry's first message (pi-durable emits `entry.model[0]`) while
			// `message_end` is judged on the whole entry; with today's one-message entries (the system prompt is
			// its own entry) they agree. If an entry ever mixed a shown first message with a later system
			// message, the start would pass while the end is dropped.
			return isShownMessage(event.message);
		case "message_end":
		case "entry_appended":
			return isShownEntry(event.entry);
		case "tool_execution_end":
			return event.entry === undefined || isShownEntry(event.entry);
		default:
			return true;
	}
}

/**
 * Drops each session's in-flight generation timing (doc/design/agent-runtime.md "Session statistics"). The timings are keyed by
 * provider session id, so each crh session id is resolved through the session cache first.
 */
function clearTimings(host: RuntimeHost, sessionIds: readonly string[]): void {
	for (const id of sessionIds) {
		const providerSessionId = host.sessionCaches.providerSessionIdFor(id);
		if (providerSessionId) host.generationTimings.clear(providerSessionId);
	}
}

export async function createSession(
	host: RuntimeHost,
	owner: SessionUser,
	input: {
		title?: string;
		model: ModelRef;
		rulePreset: RulePreset;
		instructions?: string;
		budgetRemaining?: number | null;
		/** The extensions the owner turned off on the draft; omitted means all available extensions are on. */
		disabledExtensions?: string[];
		/** The client request id that created this session and its first message. */
		createRequestId?: string;
	},
): Promise<SessionView> {
	const model = host.models.resolveRef(input.model);
	// The session selects the extensions its owner may use; the tool list is the same for its whole life
	// (doc/design/extensions.md "Tools for the model"). A draft may start with some turned off, so the row
	// carries the same list the session settings would and the first turn already leaves them out.
	const disabledExtensions = [...new Set(input.disabledExtensions ?? [])];
	const availableExtensions = await extensionNamesForUser(host.db, owner.userId);
	for (const name of disabledExtensions) {
		if (!availableExtensions.includes(name)) {
			throw new UserError(`no extension named ${name} is available to the session's owner`);
		}
	}
	const extensionNames = availableExtensions.filter((name) => !disabledExtensions.includes(name));
	const conversation = await host.harness().createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				model: { provider: model.provider, modelId: model.modelId },
				thinkingLevel: thinkingLevelOf(model),
				extensions: host.extensionsFor(extensionNames),
				...(input.instructions ? { instructions: input.instructions } : {}),
			},
		},
		host.context,
	);
	const id = newId();
	const now = new Date().toISOString();
	try {
		const orgId = await defaultOrgId(host.db);
		await host.db.transaction().execute(async (trx) => {
			await trx
				.insertInto("sessions")
				.values({
					id,
					org_id: orgId,
					owner_user_id: owner.userId,
					conversation_id: String(conversation.id),
					parent_session_id: null,
					root_session_id: id,
					create_request_id: input.createRequestId ?? null,
					model: JSON.stringify(model),
					status: "active",
					created_at: now,
					updated_at: now,
					archived_at: null,
					// A root without a remaining budget is unlimited and never charged; any level may have one.
					quota_tokens: input.budgetRemaining ?? null,
					disabled_extensions: disabledExtensions.length === 0 ? null : JSON.stringify(disabledExtensions),
					state: "idle",
					waiting_kind: null,
					waiting_level_id: null,
					waiting_handler_id: null,
					state_changed_at: now,
				})
				.execute();
			// A user-created root without a title wants one generated at its first run end.
			await writeSessionTitle(trx, id, input.title ?? null);
			await createRootRuleSet(trx, orgId, { type: "session", id }, input.rulePreset);
		});
	} catch (err) {
		// The row did not commit (a concurrent create with the same request id, or a database failure): no
		// session owns this conversation, so stop it rather than leave it running unattached.
		await conversation.abort(host.context).catch((abortError: unknown) => {
			if (!host.closing()) console.error("agent runtime: aborting an unowned conversation failed:", abortError);
		});
		throw err;
	}
	void host.audit?.record({
		// An internal api_request carries the agent session as its actor on behalf of the owner.
		actor: userActor(owner),
		action: "session.created",
		target: { type: "session", id },
		detail: { model, rule_preset: input.rulePreset },
	});
	host.sessionList.publishSession(id);
	return (await getSession(host, id)) as SessionView;
}

/** What the client sent to create a session and submit its first message in one request. */
export interface CreateSessionWithMessageInput {
	/** The client-generated idempotency key: one request id creates one session and one submission. */
	requestId: string;
	message: string;
	title?: string;
	model: ModelRef;
	rulePreset: RulePreset;
	budgetRemaining?: number | null;
	/** The first message's content blocks and attachments (doc/design/library.md "Chat attachments"). */
	content?: { type: "text"; text: string }[];
	attachments?: ChatAttachment[];
	/** The extensions the owner turned off on the draft; the first turn already leaves them out. */
	disabledExtensions?: string[];
	/** Where the first message came from: `web`, a chat thread id, or null. */
	lastUsedFrom?: string | null;
	/** The sender's IANA time zone for the first message's sent time; absent uses the server's. */
	timeZone?: string;
}

/**
 * Creates a session and submits its first message (doc/design/agent-runtime.md "Sessions"). The create request id is
 * stored on the session and makes a retry return the session the first attempt made, without a second
 * submission. The submission's own request id is derived from it, so retrying the submit is idempotent too.
 *
 * A failure after the row exists removes the session again: there is no durable conversation deletion, so its
 * conversation is aborted first (nothing of it may keep running unattached) and then forgotten; the row and its
 * rule set are deleted in one transaction.
 */
export async function createSessionWithMessage(
	host: RuntimeHost,
	owner: SessionUser,
	input: CreateSessionWithMessageInput,
): Promise<{ session: SessionView; created: boolean }> {
	const existing = await findSessionByCreateRequestId(host, owner.userId, input.requestId);
	if (existing) return { session: existing, created: false };

	let session: SessionView;
	try {
		session = await createSession(host, owner, {
			...(input.title === undefined ? {} : { title: input.title }),
			model: input.model,
			rulePreset: input.rulePreset,
			...(input.budgetRemaining === undefined ? {} : { budgetRemaining: input.budgetRemaining }),
			...(input.disabledExtensions === undefined ? {} : { disabledExtensions: input.disabledExtensions }),
			createRequestId: input.requestId,
		});
	} catch (err) {
		// A concurrent request with the same id won the unique index: return its session, not a second one.
		const raced = await findSessionByCreateRequestId(host, owner.userId, input.requestId).catch(() => undefined);
		if (raced) return { session: raced, created: false };
		throw err;
	}

	try {
		await submit(host, session.id, owner, input.message, submissionRequestIdFor(input.requestId), {
			...(input.content ? { content: input.content } : {}),
			...(input.attachments ? { attachments: input.attachments } : {}),
			...(input.lastUsedFrom === undefined ? {} : { lastUsedFrom: input.lastUsedFrom }),
			...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
		});
	} catch (err) {
		await removeCreatedSession(host, session.id).catch((cleanupError: unknown) => {
			console.error("agent runtime: removing a session whose first message failed failed:", cleanupError);
		});
		throw err;
	}
	return { session: (await getSession(host, session.id)) ?? session, created: true };
}

/** The session a user created with this request id, if one exists. */
export async function findSessionByCreateRequestId(
	host: RuntimeHost,
	ownerUserId: string,
	requestId: string,
): Promise<SessionView | undefined> {
	const row = await host.db
		.selectFrom("sessions")
		.select("id")
		.where("owner_user_id", "=", ownerUserId)
		.where("create_request_id", "=", requestId)
		.executeTakeFirst();
	return row ? getSession(host, row.id) : undefined;
}

/** The submission request id derived from the create one; the same create id always retries the same submit. */
function submissionRequestIdFor(createRequestId: string): string {
	return `create:${createRequestId}`;
}

/** What the client sent to fork a session at one of its final replies. */
export interface ForkSessionInput {
	/** The source's final assistant reply: a visible entry of the source conversation. */
	entryId: number;
	/** The client idempotency key: one request id creates one fork. */
	requestId: string;
}

/** A user's request to fork a session (doc/design/agent-runtime.md "Forking"). */
export async function forkSession(
	host: RuntimeHost,
	owner: SessionUser,
	sourceId: string,
	input: ForkSessionInput,
): Promise<{ session: SessionView; created: boolean }> {
	const requestId = input.requestId.trim();
	if (requestId === "" || requestId.length > 128) {
		throw new UserError("requestId is required and must be at most 128 characters");
	}
	const existing = await findSessionByCreateRequestId(host, owner.userId, requestId);
	if (existing) return { session: existing, created: false };

	const { row: source, conversation } = await loadConversation(host, sourceId);
	// The route checks ownership; the runtime checks again so an internal caller cannot fork someone else's session.
	if (source.owner_user_id !== owner.userId) throw new UserError("only the session owner can fork it");
	await assertForkableReply(host, conversation, source, input.entryId);

	// The fork copies the source's current agent configuration, not the state at the fork entry: a model,
	// thinking level or extension change the owner made after the reply still applies to the new session.
	const model = host.models.resolveRef(JSON.parse(source.model) as ModelRef);
	const sourceAgent = await conversation.agent(host.context);
	const sourceExtensions = sourceAgent.extensions.flatMap((extension) =>
		extension.name.startsWith("ext:") ? [extension.name.slice("ext:".length)] : [],
	);
	const availableExtensions = await extensionNamesForUser(host.db, owner.userId);
	const enabledExtensions = availableExtensions.filter((name) => sourceExtensions.includes(name));
	// The row lists every available extension the fork has off, so a root shows the same toggles as the source.
	const disabledExtensions = availableExtensions.filter((name) => !enabledExtensions.includes(name));
	// `null` clears a copied instruction: the fork keeps the source's *current* instructions, not the ones its
	// agent document had at the fork entry, which durable copies as of that entry.
	const instructions = sourceAgent.instructions ?? null;
	const id = newId();
	const locale = (await getUserSettings(host.db, owner.userId)).locale;
	const title = forkedSessionTitle(source.title, locale);
	const now = new Date().toISOString();

	// pi-durable forks the history by reference: the new conversation inherits the source's entries up to and
	// including the reply, copies the agent document as of that entry, and starts a fresh provider document
	// (`pi.provider` has fork: "initial"). The `agent` options below replace that copied configuration with the
	// source's current one.
	const forked = await conversation.fork(
		input.entryId as unknown as EntryId,
		{
			ownership: { kind: "ownerless" },
			agent: {
				model: { provider: model.provider, modelId: model.modelId },
				thinkingLevel: thinkingLevelOf(model),
				extensions: host.extensionsFor(enabledExtensions),
				instructions,
			},
		},
		host.context,
	);

	try {
		const orgId = await defaultOrgId(host.db);
		await host.db.transaction().execute(async (trx) => {
			await trx
				.insertInto("sessions")
				.values({
					id,
					org_id: orgId,
					owner_user_id: source.owner_user_id,
					conversation_id: String(forked.id),
					// A fork is a new root, never a subagent of its source, and no chat thread or schedule owns it.
					parent_session_id: null,
					forked_from_session_id: sourceId,
					forked_from_entry_id: input.entryId,
					root_session_id: id,
					schedule_id: null,
					create_request_id: requestId,
					model: JSON.stringify(model),
					status: "active",
					created_at: now,
					updated_at: now,
					archived_at: null,
					last_submission_id: null,
					disabled_extensions: disabledExtensions.length === 0 ? null : JSON.stringify(disabledExtensions),
					// A fork starts idle with no waits, quota, unread marker or usage of its own.
					state: "idle",
					waiting_kind: null,
					waiting_level_id: null,
					waiting_handler_id: null,
					state_changed_at: now,
					reply_at: null,
					owner_read_at: null,
					last_used_from: null,
					// The list is session state and comes with the conversation; the summary's frozen copy comes too.
					todos: source.todos,
					todos_at_compaction: source.todos_at_compaction,
					quota_tokens: null,
					budget_used_tokens: 0,
					usage_tokens: 0,
					context_tokens: null,
					stat_turns: 0,
					stat_steps: 0,
					stat_ttft_ms: 0,
					stat_ttft_steps: 0,
					stat_decode_ms: 0,
					stat_decode_tokens: 0,
					counted_submission_id: null,
					prompt_tokens: 0,
					cache_read_tokens: 0,
				})
				.execute();
			// The source root's rule set is copied, never shared: a later edit to either side leaves the other
			// alone. A fork is a new root, so it starts from the chain root's preset and custom rules
			// (doc/design/access-control.md "Rule chain"). A scheduled run's root is an ordinary session too.
			const rootId = (await sessionChain(trx, sourceId)).at(-1);
			const copiedRules = rootId === undefined ? undefined : await getRuleSet(trx, { type: "session", id: rootId });
			// The title is settled when the row is written; the fork never generates one.
			await writeSessionTitle(trx, id, title);
			if (copiedRules?.rulePreset == null) throw new UserError("the source session has no rule set to copy");
			await createRootRuleSet(trx, orgId, { type: "session", id }, copiedRules.rulePreset, copiedRules.rules);
		});
	} catch (err) {
		// The row did not commit: nothing owns the conversation, so stop it rather than leave it running.
		await forked.abort(host.context).catch((abortError: unknown) => {
			if (!host.closing()) console.error("agent runtime: aborting an unowned forked conversation failed:", abortError);
		});
		// A concurrent fork with the same request id won the unique index: return its session, not a second one.
		const raced = await findSessionByCreateRequestId(host, owner.userId, requestId).catch(() => undefined);
		if (raced) return { session: raced, created: false };
		throw err;
	}
	void host.audit?.record({
		actor: userActor(owner),
		action: "session.forked",
		target: { type: "session", id },
		detail: { source_session_id: sourceId, entry_id: input.entryId, session_id: id },
	});
	host.sessionList.publishSession(id);
	return { session: (await getSession(host, id)) as SessionView, created: true };
}

/** Whether the entry is a final assistant reply: one completed assistant message, no tool call, and answer text. */
function isFinalReplyEntry(entry: PiEntryRecord): boolean {
	if (entry.kind !== "pi.assistant" || entry.model?.length !== 1) return false;
	const message = entry.model[0];
	if (message?.role !== "assistant") return false;
	// A failed or interrupted message is not a final answer (doc/design/webui.md "Message view"); neither is an
	// intermediate message that announced a tool call, or one that has not finished yet.
	const stop = message.stopReason;
	if (stop === "toolUse" || stop === "error" || stop === "aborted" || stop === "pending" || stop === "deferred") {
		return false;
	}
	if (message.content.some((block) => block.type === "toolCall")) return false;
	return message.content.some((block) => block.type === "text" && block.text.trim() !== "");
}

/**
 * Whether the entry starts a user turn; a compaction summary is a user message but not a turn start, and
 * neither is a `crh.notice` wake, which no display surface and no transcript reader treats as a user message
 * (doc/design/jobs.md "Completion notices").
 */
function isUserTurnEntry(entry: PiEntryRecord): boolean {
	return entry.kind !== "pi.compaction" && entry.kind !== "crh.notice" && entry.model?.[0]?.role === "user";
}

/**
 * Validates that `entryId` is the final reply of an ended turn of this conversation (fork-aware history). The
 * checks mirror the WebUI's final-answer rule (doc/design/webui.md "Message view"): an assistant message that
 * ended without tool calls, as the last non-compaction entry before the next user turn, and either a later user
 * turn exists or the session is idle. A compaction committed after the reply does not end its turn.
 */
async function assertForkableReply(
	host: RuntimeHost,
	conversation: Conversation,
	source: SessionRow,
	entryId: number,
): Promise<void> {
	if (!Number.isSafeInteger(entryId) || entryId < 0) throw new UserError("entryId must be an entry id");
	const page = await conversation.entries(
		{
			order: "ascending",
			minEntryId: entryId as unknown as EntryId,
			maxEntryId: entryId as unknown as EntryId,
		},
		1,
		undefined,
		host.context,
	);
	const entry = page.items[0];
	// The id may name an entry of another conversation, or no entry at all: neither is visible here.
	if (!entry) throw new UserError("no such entry in this session");
	if (!isFinalReplyEntry(entry)) throw new UserError("the entry is not a final assistant reply");

	let cursor: Cursor | undefined;
	let endedByUserTurn = false;
	for (;;) {
		const next = await conversation.entries(
			{ order: "ascending", minEntryId: (entryId + 1) as unknown as EntryId },
			200,
			cursor,
			host.context,
		);
		for (const later of next.items) {
			if (isUserTurnEntry(later)) {
				endedByUserTurn = true;
				break;
			}
			// Anything but a compaction after the reply means the reply is not the last item of its turn.
			if (later.kind !== "pi.compaction") {
				throw new UserError("the entry is not the last item of its turn");
			}
		}
		if (endedByUserTurn || !next.next) break;
		cursor = next.next;
	}
	if (!endedByUserTurn && source.state !== "idle") throw new UserError("the turn has not ended yet");
}

/**
 * Drops this process's caches of a session that no longer exists (a creation that failed, or any later
 * removal): the conversation mapping, the provider session ids learned from it, the subagent marker, its
 * request inbox and the waits and wakes held for it. Each is a lookup for work that can still arrive, so
 * none of them may outlive the row it describes. Durable keeps the conversation's records.
 */
export function forgetSessionCaches(host: RuntimeHost, sessionId: string, conversationId?: string): void {
	// Clear the timing before the cache mapping is forgotten: the map is keyed by the provider session id.
	clearTimings(host, [sessionId]);
	host.sessionCaches.forgetSession(sessionId, conversationId);
	host.inboxes.forget(sessionId);
	host.wakes.forget(sessionId);
	host.noticeActivity.forget(sessionId);
	host.sessionFlags.endTitle(sessionId);
	host.quotaWaits.forget(sessionId);
}

/**
 * Removes a session whose creation did not finish. Durable has no conversation deletion, so the conversation is
 * aborted (a submission admitted just before the failure must not keep running without its session) and then
 * forgotten by this process; its records stay in durable storage. The rule set is deleted before the row in one
 * transaction, and the list stream is told about the removal before the row goes away.
 */
async function removeCreatedSession(host: RuntimeHost, sessionId: string): Promise<void> {
	const row = await host.db
		.selectFrom("sessions")
		.select(["conversation_id", "owner_user_id"])
		.where("id", "=", sessionId)
		.executeTakeFirst();
	const conversationId = row?.conversation_id;
	// Mark the jobs silent before anything stops, so a call or child that settles during the abort cannot wake
	// the session that is being removed; the marker is durable (doc/design/jobs.md "Lifecycle and retention").
	await host.jobs?.silenceSessionJobs([sessionId]);
	if (conversationId !== undefined) {
		const conversation = await conversationOf(host, { conversation_id: conversationId });
		if (conversation) {
			try {
				await conversation.abort(host.context);
			} catch (err) {
				if (!host.closing()) console.error("agent runtime: aborting a failed session's conversation failed:", err);
			}
		}
	}
	forgetSessionCaches(host, sessionId, conversationId);
	// The session's jobs go with the row (the foreign key cascades), but only after they are stopped: a running
	// call or child session must not outlive the session it belonged to (doc/design/jobs.md "Lifecycle and
	// retention").
	if (row) {
		await host.jobs?.cancelSessionJobs(sessionId, {
			type: "system",
			id: "session-deleted",
			onBehalfOfUserId: row.owner_user_id,
		});
		host.noticeActivity.notify(sessionId);
	}
	await host.sessionList.publishSessionRemoved(sessionId);
	await host.db.transaction().execute(async (trx) => {
		await deleteRuleSet(trx, { type: "session", id: sessionId });
		await trx.deleteFrom("sessions").where("id", "=", sessionId).execute();
	});
	// The terminal subsystem keeps only memory: the creating session closes its terminals, an
	// associated one loses the association (doc/design/pty.md "The terminal object").
	host.options.onSessionDeleted?.(sessionId);
}

/**
 * Creates the session a schedule run submits to (doc/design/scheduling.md): an ordinary root session with a fixed id
 * derived from the run, `schedule_id` recording which schedule it belongs to, `token_budget` as its root quota,
 * and its own root rule set copied from the schedule's preset and custom rules. The schedule is never part of a
 * rule chain. A retried call finds the session its first attempt created; when two concurrent calls build the
 * same derived id, the losing call aborts the conversation it opened and returns the winner's session.
 */
export async function createScheduledSession(
	host: RuntimeHost,
	owner: SessionUser,
	input: {
		id: string;
		title: string;
		model: ModelRef;
		budgetRemaining: number | null;
		scheduleId: string;
		rulePreset: RulePreset;
		rules?: Rule[];
	},
): Promise<SessionView> {
	const existing = await getSession(host, input.id);
	if (existing) return existing;
	const model = host.models.resolveRef(input.model);
	const extensionNames = await extensionNamesForUser(host.db, owner.userId);
	const conversation = await host.harness().createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				model: { provider: model.provider, modelId: model.modelId },
				thinkingLevel: thinkingLevelOf(model),
				extensions: host.extensionsFor(extensionNames),
			},
		},
		host.context,
	);
	const now = new Date().toISOString();
	try {
		const orgId = await defaultOrgId(host.db);
		await host.db.transaction().execute(async (trx) => {
			await trx
				.insertInto("sessions")
				.values({
					id: input.id,
					org_id: orgId,
					owner_user_id: owner.userId,
					conversation_id: String(conversation.id),
					parent_session_id: null,
					root_session_id: input.id,
					schedule_id: input.scheduleId,
					model: JSON.stringify(model),
					status: "active",
					created_at: now,
					updated_at: now,
					archived_at: null,
					// The budget is the new session's root remaining; null means unlimited.
					quota_tokens: input.budgetRemaining,
					state: "idle",
					waiting_kind: null,
					waiting_level_id: null,
					waiting_handler_id: null,
					state_changed_at: now,
				})
				.execute();
			// A scheduled run's title is its schedule's name; it never generates one.
			await writeSessionTitle(trx, input.id, input.title.trim() || "Scheduled run");
			// The run gets its own root rule set, copied from the schedule as it is now: the schedule is a template,
			// never a level of this session's chain (doc/design/scheduling.md "Rules and quotas").
			await createRootRuleSet(trx, orgId, { type: "session", id: input.id }, input.rulePreset, input.rules ?? []);
		});
	} catch (err) {
		// The row did not commit: no session owns this conversation, so stop it rather than leave it running
		// unattached. A unique conflict on the derived id means a concurrent call inserted it first; return that
		// session instead of failing the retry.
		await conversation.abort(host.context).catch((abortError: unknown) => {
			if (!host.closing()) console.error("agent runtime: aborting an unowned conversation failed:", abortError);
		});
		if (isUniqueViolation(err)) {
			const winner = await getSession(host, input.id);
			if (winner) return winner;
		}
		throw err;
	}
	void host.audit?.record({
		actor: { type: "schedule", id: input.scheduleId, onBehalfOfUserId: owner.userId },
		action: "session.created",
		target: { type: "session", id: input.id },
		detail: { model, rule_preset: input.rulePreset, schedule_id: input.scheduleId },
	});
	host.sessionList.publishSession(input.id);
	return (await getSession(host, input.id)) as SessionView;
}

export async function getSession(host: RuntimeHost, id: string): Promise<SessionView | undefined> {
	const row = await host.db.selectFrom("sessions").selectAll().where("id", "=", id).executeTakeFirst();
	return row ? sessionView(host, row) : undefined;
}

async function sessionView(host: RuntimeHost, row: SessionRow): Promise<SessionView> {
	const rules = (await getRuleSet(host.db, { type: "session", id: row.id })) ?? null;
	return {
		id: row.id,
		title: row.title,
		ownerUserId: row.owner_user_id,
		parentSessionId: row.parent_session_id,
		// The API resolves the source title and whether the caller may see it (doc/design/agent-runtime.md "Forking").
		forkedFrom:
			row.forked_from_session_id === null || row.forked_from_entry_id === null
				? null
				: { sessionId: row.forked_from_session_id, entryId: Number(row.forked_from_entry_id) },
		scheduleId: row.schedule_id,
		model: modelRefView(JSON.parse(row.model) as ModelRef),
		status: row.status,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		rules,
		refs: rules ? await ruleRefs(host.db, row.org_id, rules.rules) : {},
		state: row.state,
		todos: parseStoredTodos(row.todos),
		waitingKind: row.waiting_kind,
		waitingLevelId: row.waiting_level_id,
		budgetRemaining: row.quota_tokens === null ? null : Number(row.quota_tokens),
		// The row already carries the token counters `sessionTokens` would read, so `getSession` costs no extra query.
		budgetUsedTokens: Number(row.budget_used_tokens),
		usageTokens: Number(row.usage_tokens),
		contextTokens: row.context_tokens === null ? null : Number(row.context_tokens),
		// The session's own generation statistics (doc/design/agent-runtime.md "Session statistics"); prompt/cache are tree totals.
		stats: {
			turns: Number(row.stat_turns),
			steps: Number(row.stat_steps),
			ttftMs: Number(row.stat_ttft_ms),
			ttftSteps: Number(row.stat_ttft_steps),
			decodeMs: Number(row.stat_decode_ms),
			decodeTokens: Number(row.stat_decode_tokens),
			promptTokens: Number(row.prompt_tokens),
			cacheReadTokens: Number(row.cache_read_tokens),
		},
		extensions: await sessionExtensionViews(
			host.options,
			row.owner_user_id,
			parseDisabledExtensionNames(row.disabled_extensions),
		),
	};
}

export async function configure(
	host: RuntimeHost,
	sessionId: string,
	change: {
		title?: string;
		model?: ModelRef;
		rulePreset?: RulePreset;
		budgetRemaining?: number | null;
		disabledExtensions?: string[];
	},
): Promise<SessionView> {
	const { row, conversation } = await loadConversation(host, sessionId);
	// Only a chain root has a rule preset; a subagent's rules come from its parent (doc/design/access-control.md "Authorization rules").
	if (change.rulePreset !== undefined && row.parent_session_id !== null)
		throw new UserError("a subagent's rule preset is set by its parent");
	let disabledExtensions: string[] | undefined;
	if (change.disabledExtensions !== undefined) {
		const available = await extensionNamesForUser(host.db, row.owner_user_id);
		disabledExtensions = [...new Set(change.disabledExtensions)];
		for (const name of disabledExtensions) {
			if (!available.includes(name))
				throw new UserError(`no extension named ${name} is available to the session's owner`);
		}
		if (row.parent_session_id !== null) {
			// A subagent inherits its parent's set and can only turn more off (doc/design/extensions.md "Extensions").
			const parent = await host.db
				.selectFrom("sessions")
				.select("disabled_extensions")
				.where("id", "=", row.parent_session_id)
				.executeTakeFirst();
			for (const name of parseDisabledExtensionNames(parent?.disabled_extensions ?? null)) {
				if (!disabledExtensions.includes(name))
					throw new UserError(`the extension ${name} is turned off in the parent session`);
			}
		}
	}
	let model: ModelRef | undefined;
	if (change.model) {
		// A model change without a level keeps the session's level, clamped to the new model.
		const stored = JSON.parse(row.model) as ModelRef;
		model = host.models.resolveRef(change.model, thinkingLevelOf(stored));
	}
	const previousPreset =
		change.rulePreset === undefined
			? undefined
			: (await getRuleSet(host.db, { type: "session", id: sessionId }))?.rulePreset;
	const ref = { type: "session" as const, id: sessionId };
	const restoreRow = {
		...(model ? { model: row.model } : {}),
		...(change.budgetRemaining === undefined ? {} : { quota_tokens: row.quota_tokens }),
		...(disabledExtensions === undefined ? {} : { disabled_extensions: row.disabled_extensions }),
		updated_at: row.updated_at,
	};
	// All SQL writes go in one transaction. The session's conversation lives in pi-durable's storage on another
	// connection to the same SQLite file: that connection would wait for this transaction's write lock, which
	// cannot commit until the conversation call returns (doc/design/data-model.md), so the conversation is configured
	// after the commit and a failure there restores the SQL side with a compensating write.
	await host.db.transaction().execute(async (trx) => {
		// Setting the remaining budget replaces it at any level, the root included; null removes the limit.
		if (change.budgetRemaining !== undefined) await setQuota(trx, sessionId, change.budgetRemaining);
		await trx
			.updateTable("sessions")
			.set({
				...(model ? { model: JSON.stringify(model) } : {}),
				...(disabledExtensions === undefined
					? {}
					: { disabled_extensions: disabledExtensions.length === 0 ? null : JSON.stringify(disabledExtensions) }),
				updated_at: new Date().toISOString(),
			})
			.where("id", "=", sessionId)
			.execute();
		// Any manual title ends generation, a blank one included: null shows the default name and stays.
		if (change.title !== undefined) await writeSessionTitle(trx, sessionId, change.title, { pending: false });
		if (change.rulePreset !== undefined) await setRulePreset(trx, ref, change.rulePreset);
	});
	if (model) {
		try {
			await conversation.configure(
				{
					model: { provider: model.provider, modelId: model.modelId },
					thinkingLevel: thinkingLevelOf(model),
				},
				host.context,
			);
		} catch (err) {
			// The row now names a model the conversation did not take: put the previous values back, in one
			// transaction, so a reader never sees a configuration the conversation does not have.
			try {
				await host.db.transaction().execute(async (trx) => {
					await trx.updateTable("sessions").set(restoreRow).where("id", "=", sessionId).execute();
					if (change.title !== undefined) {
						await writeSessionTitle(trx, sessionId, row.title, {
							pending: row.title_pending === 1,
							updatedAt: row.updated_at,
						});
					}
					if (previousPreset) await setRulePreset(trx, ref, previousPreset);
				});
			} catch (restoreError) {
				console.error("agent runtime: restoring a session after a failed model change failed:", restoreError);
			}
			throw err;
		}
	}
	if (disabledExtensions !== undefined) {
		// The conversation's selected extensions follow the toggle; an MCP extension's tools appear once it is connected.
		const names = await extensionNamesForUser(host.db, row.owner_user_id, disabledExtensions);
		await conversation.configure({ extensions: host.extensionsFor(names) }, host.context);
	}
	if (change.budgetRemaining !== undefined) {
		host.quotaWaits.wakeAll();
		host.inboxes.clear();
		// A wait on this level (or on a root above it) may be over now.
		await refreshState(host, sessionId);
	}
	host.sessionList.publishSession(sessionId);
	return (await getSession(host, sessionId)) as SessionView;
}

/** Where a stop came from, recorded as `session.stop`'s source (doc/design/access-control.md "Recorded events"). */
export type SessionStopSource = "web" | "channel_command" | "channel_draft_stop" | "internal";

export interface SessionStopOptions {
	source?: SessionStopSource;
	/** The channel and chat account/thread the stop came from, when it came from a chat. */
	channel?: string;
	platform?: string;
	accountId?: string;
	threadId?: string;
}

/** Stops the current run: queued inputs are withdrawn and running tool calls aborted. */
export async function abort(
	host: RuntimeHost,
	sessionId: string,
	by?: SessionUser,
	stop: SessionStopOptions = {},
): Promise<void> {
	await host.submitQueue.run(sessionId, async () => {
		const { conversation } = await loadConversation(host, sessionId);
		await cancelInterruption(host, sessionId);
		await stopSession(host, sessionId, conversation, by, stop);
	});
}

async function stopSession(
	host: RuntimeHost,
	sessionId: string,
	conversation: Conversation,
	by: SessionUser | undefined,
	stop: SessionStopOptions,
): Promise<void> {
	const sessions = [sessionId, ...(await sessionDescendants(host.db, sessionId))];
	// A stopped message produces no timing; its attempt must not be read by a later run.
	clearTimings(host, sessions);
	for (const id of sessions) host.sessionFlags.beginStop(id);
	try {
		// A stopped session must not be woken by the jobs it is stopping: mark the tree's unsettled jobs
		// `collected` before endSessionWork aborts calls or cancels tasks, and durably, so a restart cannot
		// deliver the notice either (doc/design/jobs.md "Lifecycle and retention").
		await host.jobs?.silenceSessionJobs(sessions);
		await conversation.abort(host.context);
		// Subagents are ownerless conversations: their abort is explicit, and it must come before the work is
		// ended. A subagent that is still running can otherwise dispatch a task after the select below, which
		// nothing would cancel (doc/design/agent-runtime.md "Subagents").
		for (const id of sessions.slice(1)) {
			const row = await host.db
				.selectFrom("sessions")
				.select("conversation_id")
				.where("id", "=", id)
				.executeTakeFirst();
			if (!row) continue;
			const child = await conversationOf(host, row);
			await child?.abort(host.context);
		}
		// Stopping means stopping the work too. This is done here, not on the tool's abort signal, which also
		// fires when crhs shuts down: after a restart the call reattaches to its task instead.
		await endSessionWork(host, sessions, "the session was stopped", { includeRunning: true, ...(by ? { by } : {}) });
		// Every job of the tree stops through its record's own path: tasks and groups above, calls through the
		// runner, subagents through their conversation, and anything else a kind adds (doc/design/jobs.md
		// "Lifecycle and retention").
		for (const id of sessions) await host.jobs?.cancelSessionJobs(id);
		// The stop stays marked until every conversation and every wait of the tree is settled: a run that
		// ends after it is cleared would take the "run ended" path and miss its running tasks.
		await markSessionsIdle(host.db, sessions, (id) => host.jobs?.sessionChanged(id));
		for (const id of sessions) host.sessionList.publishSession(id);
		for (const id of sessions) host.quotaWaits.clearDenied(id);
		// Clear a quota wait of an ancestor that only the aborted subtree caused.
		const root = (await sessionChain(host.db, sessionId)).at(-1);
		if (root) await refreshState(host, root);
		host.quotaWaits.wakeAll();
		host.inboxes.clear();
		for (const id of sessions) {
			host.wakes.dropAll(id);
			host.noticeActivity.notify(id);
		}
		// One event for every stop path: the WebUI, /stop, a stopped progress draft and internal stops alike.
		void host.audit?.record({
			actor: by ? userActor(by) : { type: "system", id: "system" },
			action: "session.stop",
			target: { type: "session", id: sessionId },
			detail: {
				source: stop.source ?? "internal",
				...(stop.channel ? { channel: stop.channel } : {}),
				...(stop.platform ? { via: stop.platform } : {}),
				...(stop.accountId ? { channel_account: stop.accountId } : {}),
				...(stop.threadId ? { thread_id: stop.threadId } : {}),
				...(sessions.length > 1 ? { subagents: sessions.slice(1) } : {}),
			},
		});
	} finally {
		for (const id of sessions) host.sessionFlags.endStop(id);
		// A stream event may have landed after the first clear; nothing will read it for this stopped run.
		clearTimings(host, sessions);
	}
}

export type InsertNowResult =
	| { status: "placed"; submissionId: string }
	| { status: "not_queued" }
	| { status: "blocked"; kind: "quota" | "decision" }
	| { status: "not_owner" };

export async function insertNow(
	host: RuntimeHost,
	sessionId: string,
	submissionId: string,
	by: SessionUser,
): Promise<InsertNowResult> {
	return host.submitQueue.run(sessionId, async () => {
		const { row, conversation } = await loadConversation(host, sessionId);
		if (row.status !== "active") throw new UserError("the session is archived");
		if (row.owner_user_id !== by.userId) return { status: "not_owner" };
		if (row.parent_session_id !== null) return { status: "not_queued" };
		if (row.waiting_kind === "quota" || (await exhaustedLevel(host.db, sessionId))) {
			return { status: "blocked", kind: "quota" };
		}
		if ((await sessionDecisionWaits(host.db, host.options.terminals, by.userId, sessionId)).length > 0) {
			return { status: "blocked", kind: "decision" };
		}
		try {
			if (!(await reserveInterruption(host, conversation, sessionId, submissionId))) return { status: "not_queued" };
			await resumeInterruption(host, sessionId, conversation, by);
		} finally {
			host.sessionFlags.endStop(sessionId);
		}
		return { status: "placed", submissionId };
	});
}

async function resumeInterruption(
	host: RuntimeHost,
	sessionId: string,
	conversation: Conversation,
	by?: SessionUser,
): Promise<void> {
	await stopSession(host, sessionId, conversation, by, { source: "web" });
	// The latest submission is still pending. Restore the row before scheduling the new run so that a fast
	// answer's completion watcher can settle it normally, including on a Harness reopened after failure.
	await setSessionState(host.db, sessionId, "running", null);
	host.signals.clear(sessionId);
	await finishInterruption(host, conversation, sessionId);
	host.sessionList.publishSession(sessionId);
	host.stateChanged?.(sessionId);
}

export async function recoverInterruptions(host: RuntimeHost): Promise<void> {
	for (const sessionId of await outstandingInterruptions(host)) {
		await host.submitQueue.run(sessionId, async () => {
			const row = await host.db.selectFrom("sessions").selectAll().where("id", "=", sessionId).executeTakeFirst();
			if (!row) {
				await cancelInterruption(host, sessionId);
				return;
			}
			const conversation = await conversationOf(host, row);
			if (row.status !== "active" || !conversation) {
				await cancelInterruption(host, sessionId);
				return;
			}
			await resumeInterruption(host, sessionId, conversation);
		});
	}
}

/**
 * Streams the session's events: `onEvents` first gets a snapshot event, then batches as commits land.
 * Returns a function that stops the stream.
 */
export async function watch(
	host: RuntimeHost,
	sessionId: string,
	onEvents: (events: SessionEvent[]) => Promise<void> | void,
	signal?: AbortSignal,
	onWatchEnded?: () => void,
) {
	const { row, conversation } = await loadConversation(host, sessionId);
	const context = signal ? withAbortSignal(signal, host.context) : host.context;
	const stream = await watchEvents(host.harness(), Number(row.conversation_id) as unknown as ConversationId, context);
	let unsubscribe: (() => void) | undefined;
	const stop = () => {
		unsubscribe?.();
		void stream.stop();
	};
	if (onWatchEnded) {
		void stream.closed.then((end) => {
			if (end.reason !== "stopped" && end.reason !== "cancelled") onWatchEnded();
		});
	}
	try {
		await onEvents([await snapshotEvent(host, row, conversation, stream.snapshot)]);
		if (signal?.aborted) {
			stop();
			return stop;
		}
		unsubscribe = host.signals.subscribe(sessionId, (event) => {
			void Promise.resolve()
				.then(() => onEvents([event]))
				.catch(() => {});
		});
		const recent = host.signals.latest(sessionId);
		if (recent) await onEvents([recent]);
		if (signal?.aborted) {
			stop();
			return stop;
		}
		stream.start(async (events) => {
			const turnUsages = await liveTurnUsages(host, conversation, row, events);
			// The inbox's text and entry are not in the event: a batch that changes it carries the transcript's
			// pending inputs read from the conversation's view (doc/design/agent-runtime.md "Message delivery").
			const pending = events.some((event) => event.type === "inbox_update")
				? await pendingInputs(host, conversation)
				: undefined;
			const converted = events
				.filter(isShownEvent)
				.map((event) => toSessionEvent(event, turnUsages, pending))
				.filter((event): event is SessionEvent => event !== null);
			if (converted.length > 0) await onEvents(converted);
		});
		return stop;
	} catch (err) {
		stop();
		throw err;
	}
}

/** Entries one backward read asks for while completing the turn that starts before a page. */
const TURN_USAGE_READ_PAGE = 100;

/**
 * The usage of each turn whose final reply is in `entries`, keyed by that entry's id (doc/design/webui.md
 * "Message rendering"). A page can start inside a turn: its oldest segment is completed by reading older
 * entries, up to `MAX_TURN_USAGE_ENTRIES`; a longer turn gets no badge. Subagent sessions get none.
 */
async function turnUsageByEntry(
	host: RuntimeHost,
	conversation: Conversation,
	row: SessionRow,
	entries: readonly PiEntryRecord[],
): Promise<Map<number, TurnUsage>> {
	const result = new Map<number, TurnUsage>();
	if (row.parent_session_id !== null || entries.length === 0) return result;
	const segments: { entries: PiEntryRecord[]; startsBefore: boolean }[] = [];
	for (const entry of entries) {
		const last = segments[segments.length - 1];
		if (last === undefined || isTurnStart(entry)) {
			segments.push({ entries: [entry], startsBefore: last === undefined && !isTurnStart(entry) });
		} else {
			last.entries.push(entry);
		}
	}
	for (const segment of segments) {
		const final = [...segment.entries].reverse().find(isFinalAssistantEntry);
		if (final === undefined) continue;
		// The starting input is not a model call, so it is not one of the turn's usage entries.
		const turnEntries = segment.startsBefore ? [...segment.entries] : segment.entries.slice(1);
		let complete = !segment.startsBefore;
		let cursor: Cursor | undefined = segment.startsBefore
			? { after: Number(segment.entries[0]?.id), order: "descending" }
			: undefined;
		while (!complete && turnEntries.length <= MAX_TURN_USAGE_ENTRIES) {
			const page = await conversation.entries({ order: "descending" }, TURN_USAGE_READ_PAGE, cursor, host.context);
			for (const entry of page.items) {
				if (!isShownEntry(entry)) continue;
				if (isTurnStart(entry)) {
					complete = true;
					break;
				}
				turnEntries.push(entry);
				if (turnEntries.length > MAX_TURN_USAGE_ENTRIES) break;
			}
			if (complete) break;
			if (!page.next) {
				// The conversation starts here: the turn has no earlier entries.
				complete = true;
				break;
			}
			cursor = page.next;
		}
		if (!complete) continue;
		const turnUsage = turnUsageOfEntries(turnEntries);
		if (turnUsage === undefined) continue;
		result.set(Number(final.id), turnUsage);
	}
	return result;
}

/** One final reply's turn usage, reading backwards from it to the turn's start (bounded by the cap). */
async function liveTurnUsage(
	host: RuntimeHost,
	conversation: Conversation,
	row: SessionRow,
	final: PiEntryRecord,
): Promise<TurnUsage | undefined> {
	if (row.parent_session_id !== null || !isFinalAssistantEntry(final)) return undefined;
	const entries: PiEntryRecord[] = [final];
	let cursor: Cursor | undefined = { after: Number(final.id), order: "descending" };
	for (;;) {
		if (entries.length > MAX_TURN_USAGE_ENTRIES) return undefined;
		const page = await conversation.entries({ order: "descending" }, TURN_USAGE_READ_PAGE, cursor, host.context);
		for (const entry of page.items) {
			if (!isShownEntry(entry)) continue;
			if (isTurnStart(entry)) return turnUsageOfEntries(entries);
			entries.push(entry);
			if (entries.length > MAX_TURN_USAGE_ENTRIES) return undefined;
		}
		if (!page.next) return turnUsageOfEntries(entries);
		cursor = page.next;
	}
}

/** The turn usage for final replies in one live event batch, so their badge appears without a reload. */
async function liveTurnUsages(
	host: RuntimeHost,
	conversation: Conversation,
	row: SessionRow,
	events: readonly AgentEvent[],
): Promise<Map<number, TurnUsage>> {
	const result = new Map<number, TurnUsage>();
	if (row.parent_session_id !== null) return result;
	for (const event of events) {
		if (event.type !== "message_end" && event.type !== "entry_appended") continue;
		if (!isFinalAssistantEntry(event.entry)) continue;
		const id = Number(event.entry.id);
		if (result.has(id)) continue;
		const usage = await liveTurnUsage(host, conversation, row, event.entry);
		if (usage !== undefined) result.set(id, usage);
	}
	return result;
}

/**
 * The first event of a watch, cut down to what the WebUI renders: the newest `SNAPSHOT_ENTRIES` shown entries
 * (system messages are not shown) and a `historyCursor` for `GET /sessions/:id/entries` when older records
 * exist (doc/design/webui.md "Session event stream and history"). The cursor points just before the oldest returned entry, so the
 * snapshot and the pages that follow it never overlap or skip.
 */
async function snapshotEvent(
	host: RuntimeHost,
	row: SessionRow,
	conversation: Conversation,
	snapshot: PiSnapshotEvent,
): Promise<SessionEvent> {
	const entries = snapshot.entries.filter(isShownEntry);
	const kept = entries.slice(-SNAPSHOT_ENTRIES);
	let historyCursor: string | null = null;
	if (entries.length > SNAPSHOT_ENTRIES) {
		// The kept page starts inside the snapshot: the entries before its oldest one are the next page.
		const oldestKept = kept[0];
		if (oldestKept) historyCursor = encodeCursor([], Number(oldestKept.id));
	} else {
		// Everything shown in the snapshot is here; history can only start before the whole snapshot.
		const oldestEntry = snapshot.entries[0];
		if (oldestEntry && (await hasEntryBefore(host, conversation, Number(oldestEntry.id)))) {
			historyCursor = encodeCursor([], Number(oldestEntry.id));
		}
	}
	const ordered = [...kept].sort((a, b) => Number(a.id) - Number(b.id));
	const turnUsages = await turnUsageByEntry(host, conversation, row, ordered);
	return toSnapshotEvent(snapshot, kept, historyCursor, turnUsages, await pendingInputs(host, conversation));
}

/** Whether the conversation has any record (shown or not) older than `entryId`; one indexed read. */
async function hasEntryBefore(host: RuntimeHost, conversation: Conversation, entryId: number): Promise<boolean> {
	const page = await conversation.entries(
		{ order: "descending" },
		1,
		{ after: entryId, order: "descending" },
		host.context,
	);
	return page.items.length > 0;
}

/**
 * A page of a session's history for `GET /sessions/:id/entries`: shown entries only, oldest first, ending
 * immediately before `before`. The durable scan is indexed by (conversation, entry id), so a page costs
 * O(page) reads; fork chains are walked segment by segment. New entries append at higher ids and cannot
 * disturb pages that walk backwards.
 */
export async function entriesPage(
	host: RuntimeHost,
	sessionId: string,
	before: number | undefined,
	limit: number,
): Promise<SessionEntriesPage> {
	const { row, conversation } = await loadConversation(host, sessionId);
	const wanted = limit + 1;
	const collected: PiEntryRecord[] = [];
	let cursor: Cursor | undefined = before === undefined ? undefined : { after: before, order: "descending" };
	while (collected.length < wanted) {
		const page = await conversation.entries({ order: "descending" }, wanted - collected.length, cursor, host.context);
		for (const entry of page.items) if (isShownEntry(entry)) collected.push(entry);
		if (!page.next) break;
		cursor = page.next;
	}
	const pageEntries = collected.slice(0, limit);
	const oldest = pageEntries[pageEntries.length - 1];
	const ordered = [...pageEntries].reverse();
	const turnUsages = await turnUsageByEntry(host, conversation, row, ordered);
	return {
		entries: ordered.map((entry) => toEntryRecord(entry, turnUsages.get(Number(entry.id)))),
		historyCursor: collected.length > limit && oldest ? encodeCursor([], Number(oldest.id)) : null,
	};
}

/** How many code points of a user message the outline keeps (doc/design/webui.md "Turn rail"). */
const OUTLINE_TEXT_POINTS = 50;
/** The most entries, shown or not, one outline request reads, so a long run of tool output stays one bounded read. */
export const OUTLINE_SCAN_BUDGET = 2000;
const OUTLINE_SCAN_BATCH = 200;

/**
 * The outline line of an entry, or undefined when the entry is not a user message as the WebUI shows it: a
 * completion notice and a compaction summary are user-role messages but not turns. The text is the typed text,
 * which a user input carries first, before its attachments and the sent time.
 */
export function outlineTurn(entry: PiEntryRecord): SessionOutlineTurn | undefined {
	if (entry.kind === "pi.compaction" || entry.kind === "crh.notice" || !isShownEntry(entry)) return undefined;
	const message = entry.model?.[0];
	if (message?.role !== "user") return undefined;
	const content = message.content;
	const typed =
		typeof content === "string"
			? content
			: (content.find((block): block is { type: "text"; text: string } => block.type === "text")?.text ?? "");
	const points = Array.from(typed.replace(/\s+/g, " ").trim());
	return {
		entryId: Number(entry.id),
		text: points.slice(0, OUTLINE_TEXT_POINTS).join(""),
		truncated: points.length > OUTLINE_TEXT_POINTS,
	};
}

/**
 * A page of a session's outline for `GET /sessions/:id/outline` (doc/design/webui.md "Turn rail"): its user
 * messages immediately before `before`, oldest first, each cut to 50 code points. One request reads at most
 * `budget` entries; a page that stopped there may hold fewer than `limit` turns, and its cursor is the oldest entry
 * it read. The cursor has the history cursor's format, so the WebUI can start the outline where its loaded history
 * starts.
 */
export async function outlinePage(
	host: RuntimeHost,
	sessionId: string,
	before: number | undefined,
	limit: number,
	budget = OUTLINE_SCAN_BUDGET,
): Promise<SessionOutlinePage> {
	const { conversation } = await loadConversation(host, sessionId);
	const turns: SessionOutlineTurn[] = [];
	let scanned = 0;
	let oldestScanned: number | undefined;
	let cursor: Cursor | undefined = before === undefined ? undefined : { after: before, order: "descending" };
	let exhausted = false;
	// One turn past `limit` tells whether an older one exists, so the last page ends with a null cursor.
	while (turns.length <= limit) {
		if (scanned >= budget) break;
		const size = Math.min(OUTLINE_SCAN_BATCH, budget - scanned);
		const page = await conversation.entries({ order: "descending" }, size, cursor, host.context);
		for (const entry of page.items) {
			scanned += 1;
			oldestScanned = Number(entry.id);
			const turn = outlineTurn(entry);
			if (turn) turns.push(turn);
			if (turns.length > limit) break;
		}
		if (!page.next) {
			exhausted = true;
			break;
		}
		cursor = page.next;
	}
	const kept = turns.slice(0, limit);
	let next: string | null = null;
	if (turns.length > limit) {
		const oldestKept = kept[kept.length - 1];
		if (oldestKept) next = encodeCursor([], oldestKept.entryId);
	} else if (!exhausted && oldestScanned !== undefined) {
		next = encodeCursor([], oldestScanned);
	}
	return { turns: kept.reverse(), cursor: next };
}

/**
 * The newest visible entry id of a conversation; one indexed read. The image hook compares it with the id
 * its in-memory derivation covered, so new entries invalidate the cache (doc/design/library.md "view_image").
 */
export async function latestEntryId(host: RuntimeHost, conversationId: string): Promise<number | undefined> {
	const conversation = await conversationOf(host, { conversation_id: conversationId });
	if (!conversation) return undefined;
	const page = await conversation.entries({ order: "descending" }, 1, undefined, host.context);
	const newest = page.items[0];
	return newest === undefined ? undefined : Number(newest.id);
}

/** A conversation's visible entries, oldest first, including the system entries the chat does not show. */
export async function transcriptEntries(host: RuntimeHost, conversationId: string): Promise<PiEntryRecord[]> {
	const conversation = await conversationOf(host, { conversation_id: conversationId });
	if (!conversation) return [];
	const entries: PiEntryRecord[] = [];
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await conversation.entries({ order: "ascending" }, 200, cursor, host.context);
		entries.push(...page.items);
		if (!page.next) return entries;
		cursor = page.next;
	}
}

/** The reviewer's ordered history of a session: user instructions, the latest checkpoint and tool calls only. */
export async function reviewHistory(host: RuntimeHost, sessionId: string): Promise<ReviewHistoryEntry[]> {
	const row = await host.db
		.selectFrom("sessions")
		.select("conversation_id")
		.where("id", "=", sessionId)
		.executeTakeFirst();
	if (!row) return [];
	return reviewHistoryEntries(await transcriptEntries(host, row.conversation_id));
}

/**
 * The tool call behind a durable tool task, exactly as the model requested it, for the reviewer's operation
 * block. The task's input names the assistant entry and the call id, so a reused model call id cannot select
 * another call. Null when the task is unknown, too old for retention, belongs to another conversation or is
 * not a tool task, or when its entry no longer holds exactly one matching call.
 */
export async function reviewToolCall(
	host: RuntimeHost,
	sessionId: string,
	toolTaskId: string,
): Promise<ReviewToolCallRecord | null> {
	try {
		if (!/^\d+$/.test(toolTaskId)) return null;
		const id = Number(toolTaskId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;
		const row = await host.db
			.selectFrom("sessions")
			.select("conversation_id")
			.where("id", "=", sessionId)
			.executeTakeFirst();
		if (!row) return null;
		const task = await host.harness().getTask(id as unknown as TaskId, host.context);
		if (!task || task.kind !== ToolTask.definition.name) return null;
		if (String(task.conversationId) !== row.conversation_id) return null;
		const input = task.input as ToolTaskInput;
		if (input?.kind === "nested") {
			return { id: `${input.parentCallId}/${input.key}`, name: input.call.name, arguments: input.call.arguments };
		}
		if (input?.kind !== "model" || typeof input.callId !== "string") return null;
		const conversation = await conversationOf(host, row);
		if (!conversation) return null;
		const page = await conversation.entries(
			{ order: "ascending", minEntryId: input.assistant, maxEntryId: input.assistant },
			1,
			undefined,
			host.context,
		);
		const entry = page.items[0];
		if (entry?.kind !== "pi.assistant") return null;
		const blocks = entry.model?.[0]?.content;
		if (!Array.isArray(blocks)) return null;
		const matches = blocks.filter(
			(block) => block.type === "toolCall" && (block as { id?: unknown }).id === input.callId,
		);
		const call = matches[0] as { name?: unknown; arguments?: unknown } | undefined;
		if (matches.length !== 1 || !call || typeof call.name !== "string") return null;
		return { id: input.callId, name: call.name, arguments: call.arguments };
	} catch (err) {
		console.error(`review: reading the tool call ${toolTaskId} of session ${sessionId} failed:`, err);
		return null;
	}
}

/** One message of a chat's history replay (doc/design/channels.md "Conversations"). */
export interface ChatHistoryMessage {
	role: "user" | "assistant";
	text: string;
}

/**
 * The last messages a chat shows when it switches to a session: user messages and each turn's final answer, without
 * intermediate text, tool calls, thinking or attachments. A final answer is an assistant message with text and no
 * tool call; a message that streams text before its tool call therefore does not count. `limit` counts messages.
 */
export async function chatHistory(host: RuntimeHost, sessionId: string, limit = 10): Promise<ChatHistoryMessage[]> {
	const row = await loadSession(host, sessionId);
	const entries = await transcriptEntries(host, row.conversation_id);
	const messages: ChatHistoryMessage[] = [];
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message === undefined) continue;
		if (entry.kind === "pi.user" || entry.kind === "crh.user_input") {
			const text = userText(message);
			if (text !== null) messages.push({ role: "user", text });
			continue;
		}
		if (entry.kind === "pi.assistant") {
			const text = assistantFinalText(message);
			if (text !== null) messages.push({ role: "assistant", text });
		}
	}
	return messages.slice(-limit);
}

/** A file a finished run offered to the user, as the report links it (doc/design/library.md "Deliveries"). */
export interface RunReportDelivery {
	name: string;
	source: {
		library?: string;
		libraryId?: string;
		node?: string;
		nodeId?: string;
		path?: string;
	};
}

/** What a finished run's report shows: the first turn's final reply and the files it offered. */
export interface RunReportContent {
	/** The full final reply of the session's first turn; null when that turn produced none. */
	reply: string | null;
	deliveries: RunReportDelivery[];
}

/**
 * Reads a scheduled run's report content from its first turn (doc/design/scheduling.md "Reports"): the final
 * assistant reply, not a mid-turn text, and the `copy_file` deliveries the turn made. The first user turn is
 * the schedule's own prompt, so the scan stops at the next user turn.
 */
export async function runReport(host: RuntimeHost, sessionId: string): Promise<RunReportContent> {
	const row = await loadSession(host, sessionId);
	const entries = await transcriptEntries(host, row.conversation_id);
	const deliveries: RunReportDelivery[] = [];
	let started = false;
	for (const entry of entries) {
		if (!started) {
			if (isUserTurnEntry(entry)) started = true;
			continue;
		}
		if (isUserTurnEntry(entry)) break;
		if (isFinalReplyEntry(entry)) {
			const message = entry.model?.[0];
			if (message?.role !== "assistant") continue;
			const reply = message.content
				.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
				.join("");
			return { reply: reply === "" ? null : reply, deliveries };
		}
		const delivery = deliveryOf(entry);
		if (delivery) deliveries.push(delivery);
	}
	return { reply: null, deliveries };
}

/** The `details.delivery` of a tool result, if the turn offered a file to the user. */
function deliveryOf(entry: PiEntryRecord): RunReportDelivery | undefined {
	const message = entry.model?.[0];
	if (message?.role !== "toolResult") return undefined;
	const details = message.details;
	if (typeof details !== "object" || details === null || !("delivery" in details)) return undefined;
	const delivery = (details as { delivery?: { name?: unknown; source?: unknown } }).delivery;
	if (!delivery || typeof delivery.name !== "string") return undefined;
	const source = delivery.source;
	if (typeof source !== "object" || source === null) return undefined;
	const typed = source as { library?: unknown; libraryId?: unknown; node?: unknown; nodeId?: unknown; path?: unknown };
	if (typeof typed.path !== "string") return undefined;
	if (typeof typed.library !== "string" && typeof typed.node !== "string") return undefined;
	return {
		name: delivery.name,
		source: {
			...(typeof typed.library === "string" ? { library: typed.library } : {}),
			...(typeof typed.libraryId === "string" ? { libraryId: typed.libraryId } : {}),
			...(typeof typed.node === "string" ? { node: typed.node } : {}),
			...(typeof typed.nodeId === "string" ? { nodeId: typed.nodeId } : {}),
			path: typed.path,
		},
	};
}

/** The typed text of a user message; an attachment's note is not part of it. */
function userText(message: { readonly role?: string; readonly content?: unknown }): string | null {
	if (message.role !== "user") return null;
	const content = message.content;
	if (typeof content === "string") return content.trim() === "" ? null : content;
	if (!Array.isArray(content)) return null;
	const first = content.find(
		(block): block is { type: "text"; text: string } =>
			typeof block === "object" &&
			block !== null &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string",
	);
	return first === undefined || first.text.trim() === "" ? null : first.text;
}

/** A final answer's text: text blocks when the message has no tool call and no error. */
function assistantFinalText(message: {
	readonly role?: string;
	readonly content?: unknown;
	readonly stopReason?: string;
	readonly errorMessage?: string;
}): string | null {
	if (message.role !== "assistant" || message.errorMessage !== undefined) return null;
	if (!Array.isArray(message.content)) return null;
	const hasToolCall = message.content.some(
		(block) => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "toolCall",
	);
	if (hasToolCall) return null;
	const text = message.content
		.flatMap((block) => {
			if (typeof block !== "object" || block === null) return [];
			const typed = block as { type?: unknown; text?: unknown; thinking?: unknown };
			if (typed.type === "thinking") return [];
			return typed.type === "text" && typeof typed.text === "string" ? [typed.text] : [];
		})
		.join("");
	return text.trim() === "" ? null : text;
}

/** The session a conversation belongs to, for tool calls that only know their conversation id. */
export async function sessionAt(host: RuntimeHost, conversationId: string): Promise<SessionInfo | undefined> {
	const cached = host.sessionCaches.sessionFor(conversationId);
	if (cached) return cached;
	const row = await host.db
		.selectFrom("sessions")
		.select(["id", "owner_user_id", "org_id", "parent_session_id"])
		.where("conversation_id", "=", conversationId)
		.executeTakeFirst();
	if (!row) return undefined;
	const session = {
		id: row.id,
		ownerUserId: row.owner_user_id,
		orgId: row.org_id,
		parentSessionId: row.parent_session_id,
	};
	host.sessionCaches.rememberSession(conversationId, session);
	return session;
}

/** Whether the session's tools need to look for subagent requests; cached after the first check. */
export async function hasSubagents(host: RuntimeHost, sessionId: string): Promise<boolean> {
	if (host.sessionCaches.hasSubagentParent(sessionId)) return true;
	const row = await host.db
		.selectFrom("sessions")
		.select("id")
		.where("parent_session_id", "=", sessionId)
		.limit(1)
		.executeTakeFirst();
	if (row) host.sessionCaches.rememberSubagentParent(sessionId);
	return row !== undefined;
}
