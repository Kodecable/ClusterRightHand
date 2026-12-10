import type { ChatAttachment, ResolvedModelRef } from "@crh/api";
import type { Conversation, EntryId } from "@earendil-works/pi-durable";
import { sessionDecisionWaits } from "../approvals/waits.ts";
import { userActor } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { extensionNamesForUser, parseDisabledExtensionNames } from "../extensions/store.ts";
import { getServerLogger } from "../logging/logging.ts";
import { ruleRefs } from "../policy/refs.ts";
import type { Rule, RulePreset } from "../policy/rules.ts";
import { createRootRuleSet, deleteRuleSet, getRuleSet, setRulePreset } from "../policy/store.ts";
import { type SessionRow, sessionChain, sessionDescendants } from "../sessions/session-chain.ts";
import { forkedSessionTitle, writeSessionTitle } from "../sessions/titles.ts";
import { defaultOrgId } from "../storage/org.ts";
import { parseStoredTodos } from "../todos/todos.ts";
import { getUserSettings } from "../users/settings.ts";
import { isUniqueViolation, UserError } from "../util/errors.ts";
import { newId } from "../util/id.ts";
import { sessionExtensionViews } from "./extension.ts";
import { cancelInterruption, finishInterruption, outstandingInterruptions, reserveInterruption } from "./insert-now.ts";
import type { ModelRef } from "./models.ts";
import { exhaustedLevel, setQuota } from "./quota.ts";
import type { RuntimeHost, SessionInfo, SessionView } from "./runtime-core.ts";
import { conversationOf, loadConversation } from "./runtime-core.ts";
import { assertForkableReply } from "./runtime-history.ts";
import { abortWithDeadline } from "./runtime-host/stop-deadline.ts";
import { endSessionWork, refreshState } from "./runtime-state.ts";
import { submit } from "./runtime-submissions.ts";
import { markSessionsIdle, setSessionState } from "./session-state.ts";

const log = getServerLogger("agent");

/**
 * Session lifecycle (doc/design/agent-runtime.md): creating a root (a user's session or a schedule run's), reading
 * and configuring it, and stopping it. Run state lives in runtime-state.ts and transcript reads in runtime-history.ts.
 */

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
				thinkingLevel: model.thinkingLevel,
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
			if (!host.closing()) log.error("aborting an unowned conversation failed: {error}", { error: abortError });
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
			log.error("could not remove the session after its first message failed: {error}", { error: cleanupError });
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
				thinkingLevel: model.thinkingLevel,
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
			if (!host.closing()) {
				log.error("aborting an unowned forked conversation failed: {error}", { error: abortError });
			}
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
				if (!host.closing()) log.error("aborting a failed session's conversation failed: {error}", { error: err });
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
				thinkingLevel: model.thinkingLevel,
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
			if (!host.closing()) log.error("aborting an unowned conversation failed: {error}", { error: abortError });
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
		model: host.models.modelRefView(JSON.parse(row.model) as ModelRef),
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
	const model: ResolvedModelRef | undefined =
		change.model === undefined ? undefined : host.models.resolveRef(change.model);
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
					thinkingLevel: model.thinkingLevel,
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
				log.error("restoring a session after a failed model change failed: {error}", { error: restoreError });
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
	/** Wait for every aborted conversation to go idle, even past the deadline (an insert-now places input next). */
	settle?: boolean;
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
		await host.goals.pause(host, sessionId, conversation);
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
		// A tool call that ignores its abort would hold the stop until it ends on its own: past the deadline the stop
		// warns and goes on, so the rest of the work below (which may unstick the call) still runs.
		const pending: Promise<void>[] = [];
		const own = await abortWithDeadline(host, sessionId, conversation);
		if (own.late) pending.push(own.late);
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
			if (!child) continue;
			const { late } = await abortWithDeadline(host, id, child);
			if (late) pending.push(late);
		}
		// Stopping means stopping the work too. This is done here, not on the tool's abort signal, which also
		// fires when crhs shuts down: after a restart the call reattaches to its task instead.
		await endSessionWork(host, sessions, "the session was stopped", { includeRunning: true, ...(by ? { by } : {}) });
		// Every job of the tree stops through its record's own path: tasks and groups above, calls through the
		// runner, subagents through their conversation, and anything else a kind adds (doc/design/jobs.md
		// "Lifecycle and retention").
		for (const id of sessions) await host.jobs?.cancelSessionJobs(id);
		// An insert-now places its input next, which needs the old run gone: it waits out a late conversation.
		if (stop.settle) await Promise.all(pending);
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
	await stopSession(host, sessionId, conversation, by, { source: "web", settle: true });
	// The latest submission is still pending. Restore the row before scheduling the new run so that a fast
	// answer's completion watcher can settle it normally, including on a Harness reopened after failure.
	await setSessionState(host.db, sessionId, "running", null);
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
