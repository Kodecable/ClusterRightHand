import type { SessionGoal, SessionGoalCommand } from "@crh/api";
import { type Conversation, InboxDoc, LiveDoc, type SubmissionId } from "@earendil-works/pi-durable";
import { sql } from "kysely";
import type { SessionUser } from "../auth/sessions.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { Db } from "../storage/db.ts";
import type { SessionGoalRoundsTable, SessionGoalsTable } from "../storage/schema.ts";
import { UserError } from "../util/errors.ts";
import { newId } from "../util/id.ts";
import { KeyedReconciler } from "../util/keyed-reconciler.ts";
import { replaceInvalidText } from "../util/text.ts";
import { syncSessionExtensions } from "./extension.ts";
import { GOAL_MAX_CHARS, type GoalMessage, parseGoalMessage } from "./goal-text.ts";
import { interruptionReserved } from "./insert-now.ts";
import { exhaustedLevel } from "./quota.ts";
import { conversationOf, loadConversation, type RuntimeHost } from "./runtime-core.ts";
import { recordInput } from "./runtime-submissions.ts";
import { jobNoticeBusy, waitForSessionQuiet } from "./wakes.ts";

const log = getServerLogger("agent");

const ROUND_LIMIT = 16;
const USER_PAUSED = "Paused by the user.";
export const GOAL_ROUND_ENTRY = "crh.goal_round";

async function goalRow(db: Db, sessionId: string): Promise<SessionGoalsTable | undefined> {
	return db.selectFrom("session_goals").selectAll().where("session_id", "=", sessionId).executeTakeFirst();
}

/** A steer is in the live run only after durable has placed it at a boundary. */
async function* liveInputs(host: RuntimeHost, conversation: Conversation) {
	const live = await host.harness().snapshot(LiveDoc, conversation.id, host.context);
	for (const id of [...(live?.run?.inputs ?? [])].reverse()) {
		const submission = await host.harness().submission(id, host.context);
		const record = await submission?.status(host.context);
		if (record?.entry === undefined) continue;
		const { items } = await conversation.entries(
			{ minEntryId: record.entry, maxEntryId: record.entry },
			1,
			undefined,
			host.context,
		);
		if (items[0]) yield items[0];
	}
}

function isOwnerInput(entry: { kind: string; data?: unknown }): boolean {
	const data = entry.data as { goalOwner?: unknown } | undefined;
	return entry.kind === "crh.user_input" && data?.goalOwner === true;
}

function ownerEntryText(entry: { model?: readonly { role: string; content: unknown }[] }): string {
	const message = entry.model?.[0];
	if (message?.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	const first = message.content[0] as { type?: unknown; text?: unknown } | undefined;
	return first?.type === "text" && typeof first.text === "string" ? first.text : "";
}

/**
 * The owner's own inputs the current run has placed, newest first, up to (not including) `after`. Entry ids
 * grow with placement, so the first one that is not newer ends the walk: nothing behind it can be newer.
 */
async function* newerOwnerInputs(
	host: RuntimeHost,
	conversation: Conversation,
	after: string | null,
): AsyncGenerator<{ id: string; text: string }> {
	for await (const entry of liveInputs(host, conversation)) {
		if (!isOwnerInput(entry)) continue;
		const id = String(entry.id);
		if (after !== null && !newerEntry(id, after)) return;
		yield { id, text: ownerEntryText(entry) };
	}
}

/** The newest owner input the current run has placed, or null. */
async function liveOwnerEntry(host: RuntimeHost, conversation: Conversation): Promise<string | null> {
	for await (const entry of liveInputs(host, conversation)) {
		if (isOwnerInput(entry)) return String(entry.id);
	}
	return null;
}

async function canReport(host: RuntimeHost, conversation: Conversation, goalId: string): Promise<boolean> {
	for await (const entry of liveInputs(host, conversation)) {
		if (isOwnerInput(entry)) return true;
		const data = entry.data as { goalId?: unknown } | undefined;
		if (entry.kind === GOAL_ROUND_ENTRY && data?.goalId === goalId) return true;
	}
	return false;
}

function newerEntry(entry: string | null, previous: string | null): entry is string {
	return entry !== null && (previous === null || BigInt(entry) > BigInt(previous));
}

/** Owns goal arming and automatic admission. SQL stores goals and round reservations, durable owns placement. */
export class GoalRuntime {
	readonly #armed = new Map<string, string>();
	readonly #quiet = new Map<string, AbortController>();
	readonly #drivers = new KeyedReconciler<void>();

	async get(host: RuntimeHost, sessionId: string): Promise<SessionGoal | null> {
		const row = await goalRow(host.db, sessionId);
		if (!row) return null;
		return {
			id: row.id,
			objective: row.objective,
			revision: row.revision,
			state: row.state,
			reason: row.reason,
			reasonCode: row.reason_code,
			rounds: row.rounds,
			roundLimit: ROUND_LIMIT,
			armed: row.state === "working" && this.#armed.get(sessionId) === row.id,
		};
	}

	#disarm(sessionId: string): void {
		this.#armed.delete(sessionId);
		this.#quiet.get(sessionId)?.abort();
	}

	disarmAll(): void {
		for (const id of this.#armed.keys()) this.#disarm(id);
	}

	async #publish(host: RuntimeHost, sessionId: string): Promise<SessionGoal | null> {
		const goal = await this.get(host, sessionId);
		host.signals.broadcast(sessionId, { type: "goal.changed", goal });
		return goal;
	}

	async command(
		host: RuntimeHost,
		sessionId: string,
		by: SessionUser,
		command: SessionGoalCommand,
	): Promise<SessionGoal | null> {
		return host.submitQueue.run(sessionId, async () => {
			const { row, conversation } = await loadConversation(host, sessionId);
			if (by.actor || row.owner_user_id !== by.userId || row.parent_session_id !== null || row.schedule_id !== null) {
				throw new UserError("only the owner of a regular root session may set its goal");
			}
			if (command.action === "pause") {
				await this.pause(host, sessionId, conversation, command.goalId);
				return this.get(host, sessionId);
			}
			if (row.status !== "active") throw new UserError("the session is archived");
			const objective = replaceInvalidText(command.objective.trim());
			if (objective === "" || objective.length > GOAL_MAX_CHARS)
				throw new UserError(`the goal must contain 1 to ${GOAL_MAX_CHARS} characters`);
			const ownerEntry = await liveOwnerEntry(host, conversation);
			const id = newId();
			const created = await this.#upsertGoal(host, sessionId, id, objective, command.requestId, ownerEntry);
			if (!created) return this.get(host, sessionId);
			this.#armed.set(sessionId, id);
			const goal = await this.#publish(host, sessionId);
			this.kick(host, sessionId);
			return goal;
		});
	}

	async #upsertGoal(
		host: RuntimeHost,
		sessionId: string,
		id: string,
		objective: string,
		requestId: string,
		ownerEntry: string | null,
	): Promise<boolean> {
		return host.db.transaction().execute(async (db) => {
			const request = await db
				.insertInto("session_goal_requests")
				.values({ session_id: sessionId, request_id: requestId })
				.onConflict((c) => c.columns(["session_id", "request_id"]).doNothing())
				.executeTakeFirst();
			if (request.numInsertedOrUpdatedRows === 0n) return false;
			const state = {
				id,
				objective,
				revision: 1,
				state: "working" as const,
				reason: null,
				reason_code: null,
				rounds: 0,
				rounds_at_owner_input: 0,
				owner_entry_id: ownerEntry,
			};
			await db
				.insertInto("session_goals")
				.values({ session_id: sessionId, ...state })
				.onConflict((c) => c.column("session_id").doUpdateSet(state))
				.execute();
			return true;
		});
	}

	/** Called with the submission lock for both pause and the public Stop operation. */
	async pause(
		host: RuntimeHost,
		sessionId: string,
		conversation: Conversation,
		expectedGoalId?: string,
	): Promise<void> {
		const goal = await goalRow(host.db, sessionId);
		if (expectedGoalId !== undefined && goal?.id !== expectedGoalId) throw new UserError("the goal has changed");
		if (!goal || goal.state === "complete") return;
		const entry = await liveOwnerEntry(host, conversation);
		await host.db
			.updateTable("session_goals")
			.set({
				state: "blocked",
				reason: USER_PAUSED,
				reason_code: "user_paused",
				revision: sql`revision + 1`,
				...(newerEntry(entry, goal.owner_entry_id) ? { owner_entry_id: entry } : {}),
			})
			.where("session_id", "=", sessionId)
			.where("id", "=", goal.id)
			.where("state", "!=", "complete")
			.execute();
		this.#disarm(sessionId);
		await this.#publish(host, sessionId);
	}

	/**
	 * Refresh on the provider request boundary, where queued user input has actually become visible: apply what
	 * the owner typed and the boundary placed — a `/goal …` message among the inputs newer than the goal's owner
	 * entry, or else the usual reopen (doc/design/agent-runtime.md "Session goals"). Messages placed together
	 * apply in the order they were typed, so the newest goal message wins and a later ordinary message cannot
	 * swallow an earlier `/goal`.
	 */
	async forRequest(host: RuntimeHost, sessionId: string, conversationId: string): Promise<SessionGoal | null> {
		if (host.closing()) return null;
		const session = await host.db
			.selectFrom("sessions")
			.select(["parent_session_id", "schedule_id"])
			.where("id", "=", sessionId)
			.executeTakeFirst();
		if (!session || session.parent_session_id !== null || session.schedule_id !== null) return null;
		const goal = await goalRow(host.db, sessionId);
		const conversation = await conversationOf(host, { conversation_id: conversationId });
		if (!conversation) return null;
		let command: { owner: { id: string; text: string }; message: GoalMessage } | undefined;
		let newest: { id: string; text: string } | undefined;
		for await (const owner of newerOwnerInputs(host, conversation, goal?.owner_entry_id ?? null)) {
			newest ??= owner;
			const message = parseGoalMessage(owner.text);
			if (message === undefined) continue;
			// The submit path refuses an over-long objective, so one here belongs to a message that bypassed it
			// (a scheduled session's own text): leave the goal alone rather than store a partial command.
			if (message.kind === "set" && message.objective.length > GOAL_MAX_CHARS) continue;
			command = { owner, message };
			break;
		}
		if (command?.message.kind === "pause") {
			// A chat owner can pause by message; the WebUI posts the same command to the goal endpoint instead.
			await this.pause(host, sessionId, conversation);
			return this.get(host, sessionId);
		}
		if (command?.message.kind === "set") {
			const id = newId();
			// The request id names the message that carried the command, so a replay cannot create a second goal.
			// The owner entry is the newest placed input instead: the messages that were placed along with the
			// command are already in this turn, so the next request must not treat them as new owner input and
			// bump the revision the model is about to report.
			const created = await this.#upsertGoal(
				host,
				sessionId,
				id,
				command.message.objective,
				`entry:${command.owner.id}`,
				newest?.id ?? command.owner.id,
			);
			if (created) {
				this.#armed.set(sessionId, id);
				await this.#publish(host, sessionId);
				this.kick(host, sessionId);
			}
			return this.get(host, sessionId);
		}
		if (newest !== undefined && goal && goal.state !== "complete") {
			const changed = await host.db
				.updateTable("session_goals")
				.set({
					owner_entry_id: newest.id,
					revision: goal.revision + 1,
					rounds_at_owner_input: goal.rounds,
					state: "working",
				})
				.where("session_id", "=", sessionId)
				.where("id", "=", goal.id)
				.where("revision", "=", goal.revision)
				.executeTakeFirst();
			if (changed.numUpdatedRows !== 0n) {
				this.#armed.set(sessionId, goal.id);
				await this.#publish(host, sessionId);
				this.kick(host, sessionId);
			}
		}
		if (!goal || goal.state === "complete") return null;
		return this.get(host, sessionId);
	}

	async report(
		host: RuntimeHost,
		sessionId: string,
		id: string,
		revision: number,
		state: "blocked" | "complete",
		reason: string,
	): Promise<boolean> {
		if (host.closing()) return false;
		const { conversation } = await loadConversation(host, sessionId);
		if (!(await canReport(host, conversation, id))) return false;
		const result = await host.db
			.updateTable("session_goals")
			.set({
				state,
				reason: replaceInvalidText(reason.trim()).slice(0, 2000),
				reason_code: "reported",
				revision: revision + 1,
			})
			.where("session_id", "=", sessionId)
			.where("id", "=", id)
			.where("revision", "=", revision)
			.where("state", "=", "working")
			.executeTakeFirst();
		if (result.numUpdatedRows === 0n) return false;
		this.#disarm(sessionId);
		await this.#publish(host, sessionId);
		return true;
	}

	kick(host: RuntimeHost, sessionId: string): void {
		const id = this.#armed.get(sessionId);
		if (host.closing() || !id) return;
		void this.#drivers
			.run(sessionId, () => this.#drive(host, sessionId))
			.catch(async (err: unknown) => {
				if (host.closing() || this.#armed.get(sessionId) !== id) return;
				log.error("goal: automatic continuation failed: {error}", { error: err });
				try {
					const goal = await goalRow(host.db, sessionId);
					if (goal?.id === id && goal.state === "working") {
						await this.#block(host, goal, "run_failed", "The server could not start the next goal round.");
					}
				} catch {
					if (this.#armed.get(sessionId) !== id) return;
					this.#disarm(sessionId);
					await this.#publish(host, sessionId).catch(() => {});
				}
			});
	}

	async #drive(host: RuntimeHost, sessionId: string): Promise<void> {
		if (host.closing() || !this.#armed.has(sessionId)) return;
		const controller = new AbortController();
		this.#quiet.set(sessionId, controller);
		try {
			await waitForSessionQuiet(host, sessionId, controller.signal);
		} finally {
			this.#quiet.delete(sessionId);
		}
		if (controller.signal.aborted || host.closing()) return;
		await host.submitQueue.run(sessionId, async () => {
			await this.#recoverReservations(host, sessionId);
			const goal = await goalRow(host.db, sessionId);
			if (goal?.state !== "working" || this.#armed.get(sessionId) !== goal.id) return;
			const { row, conversation } = await loadConversation(host, sessionId);
			if (
				row.status !== "active" ||
				row.state !== "idle" ||
				host.sessionFlags.isStopping(sessionId) ||
				(await interruptionReserved(host, sessionId)) ||
				host.closing()
			)
				return;
			if ((await host.jobs?.unsettledCount(sessionId)) || jobNoticeBusy(host, sessionId)) return;
			if (goal.rounds - goal.rounds_at_owner_input >= ROUND_LIMIT) {
				await this.#block(host, goal, "round_limit", "The goal reached its automatic round limit.");
				return;
			}
			if (await exhaustedLevel(host.db, sessionId)) {
				await this.#block(host, goal, "quota", "The session's token quota is used up.");
				return;
			}
			const owner = await host.db
				.selectFrom("users")
				.select("status")
				.where("id", "=", row.owner_user_id)
				.executeTakeFirst();
			if (owner?.status !== "active") {
				await this.#block(host, goal, "run_failed", "The session owner is unavailable.");
				return;
			}
			const previous = await host.db
				.selectFrom("session_goal_rounds")
				.select("submission_id")
				.where("goal_id", "=", goal.id)
				.where("round", "=", goal.rounds)
				.where("submission_id", "is not", null)
				.executeTakeFirst();
			if (previous?.submission_id && row.last_submission_id === previous.submission_id) {
				const submission = await host
					.harness()
					.submission(Number(previous.submission_id) as SubmissionId, host.context);
				const status = await submission?.status(host.context);
				if (status?.status === "unanswered") {
					await this.#block(host, goal, "run_failed", `The previous goal round stopped: ${status.reason}.`);
					return;
				}
			}
			await syncSessionExtensions(host, row);
			if (host.closing() || this.#armed.get(sessionId) !== goal.id) return;
			const pending: SessionGoalRoundsTable = {
				request_id: `goal:${goal.id}:${goal.revision}:${goal.rounds + 1}`,
				session_id: sessionId,
				goal_id: goal.id,
				round: goal.rounds + 1,
				submission_id: null,
			};
			await host.db
				.insertInto("session_goal_rounds")
				.values(pending)
				.onConflict((c) => c.doNothing())
				.execute();
			const id = await conversation.commit(async (tx) => {
				const previous = await tx.submissionByRequest(conversation.id, pending.request_id);
				if (previous) return previous.id;
				const live = await tx.doc(LiveDoc, conversation.id);
				const inbox = await tx.doc(InboxDoc, conversation.id);
				if (live.run || inbox.items.length > 0 || host.closing()) return undefined;
				return conversation.admit(tx, {
					requestId: pending.request_id,
					type: "input",
					content: "Continue the current goal.",
					whenBusy: "reject",
					entry: {
						kind: GOAL_ROUND_ENTRY,
						data: { goalId: goal.id, revision: goal.revision, round: pending.round },
					},
				});
			}, host.context);
			if (id === undefined) {
				await host.db.deleteFrom("session_goal_rounds").where("request_id", "=", pending.request_id).execute();
				return;
			}
			host.harness().resume();
			await this.#confirm(host, pending, id);
		});
	}

	async #block(
		host: RuntimeHost,
		goal: SessionGoalsTable,
		code: SessionGoal["reasonCode"],
		reason: string,
	): Promise<void> {
		const changed = await host.db
			.updateTable("session_goals")
			.set({ state: "blocked", reason, reason_code: code, revision: goal.revision + 1 })
			.where("session_id", "=", goal.session_id)
			.where("id", "=", goal.id)
			.where("revision", "=", goal.revision)
			.executeTakeFirst();
		if (changed.numUpdatedRows === 0n) return;
		this.#disarm(goal.session_id);
		await this.#publish(host, goal.session_id);
	}

	async #confirm(host: RuntimeHost, round: SessionGoalRoundsTable, id: SubmissionId): Promise<void> {
		const submission = await host.harness().submission(id, host.context);
		if (submission) await recordInput(host, round.session_id, submission);
		await host.db.transaction().execute(async (db) => {
			await db
				.updateTable("session_goal_rounds")
				.set({ submission_id: String(id) })
				.where("request_id", "=", round.request_id)
				.execute();
			await db
				.updateTable("session_goals")
				.set({ rounds: round.round })
				.where("session_id", "=", round.session_id)
				.where("id", "=", round.goal_id)
				.where("rounds", "<", round.round)
				.execute();
		});
		await this.#publish(host, round.session_id);
	}

	/** Resolve SQL reservations before normal run recovery. A reservation alone never starts work on boot. */
	async recover(host: RuntimeHost): Promise<void> {
		this.disarmAll();
		const goals = await host.db
			.selectFrom("session_goals")
			.innerJoin("sessions", "sessions.id", "session_goals.session_id")
			.select(["session_id", "owner_entry_id", "conversation_id"])
			.where("session_goals.state", "!=", "complete")
			.where("sessions.state", "!=", "idle")
			.execute();
		for (const goal of goals) {
			const conversation = await conversationOf(host, goal);
			const entry = conversation ? await liveOwnerEntry(host, conversation) : null;
			if (newerEntry(entry, goal.owner_entry_id)) {
				await host.db
					.updateTable("session_goals")
					.set({ owner_entry_id: entry })
					.where("session_id", "=", goal.session_id)
					.execute();
			}
		}
		await this.#recoverReservations(host);
	}

	async #recoverReservations(host: RuntimeHost, sessionId?: string): Promise<void> {
		const pending = await host.db
			.selectFrom("session_goal_rounds")
			.selectAll()
			.where("submission_id", "is", null)
			.$if(sessionId !== undefined, (query) => query.where("session_id", "=", sessionId as string))
			.execute();
		for (const round of pending) {
			const row = await host.db
				.selectFrom("sessions")
				.select("conversation_id")
				.where("id", "=", round.session_id)
				.executeTakeFirst();
			const conversation = row && (await conversationOf(host, row));
			const record = await conversation?.commit(
				(tx) => tx.submissionByRequest(conversation.id, round.request_id),
				host.context,
			);
			if (record?.entry !== undefined) await this.#confirm(host, round, record.id);
			else await host.db.deleteFrom("session_goal_rounds").where("request_id", "=", round.request_id).execute();
		}
	}
}
