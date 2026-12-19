/**
 * The rule approvals of the terminal subsystem (doc/design/pty.md "Rules"): an agent's `pty_open`,
 * `pty_write` or `pty_resize` judged `require-approval` waits in memory with the terminal until the
 * user answers or Auto Review does. The always-allow candidates are built here from the request and
 * the session's rule chain root, in the same shape every other approval surface uses, and only when
 * appending one to the root would end the approval (doc/design/access-control.md "Approvals").
 */
import type { ApprovalAlwaysAllow, ApprovalBody, PtyApproval, ReviewVerdict, Rule } from "@crh/api";
import { alwaysRuleLifts } from "../approvals/always-allow.ts";
import type { Audit } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import { approvalAudit, autoReviewDecision } from "../cluster/approval.ts";
import type { ApprovalDecision } from "../cluster/types.ts";
import { parseRulesForWrite } from "../policy/refs.ts";
import { appendRule, type RuleRef } from "../policy/store.ts";
import type { Db } from "../storage/db.ts";
import { defaultOrgId } from "../storage/org.ts";
import { newId } from "../util/id.ts";
import { shellQuote } from "../util/shell-quote.ts";
import {
	type ApprovalOutcome,
	type ApprovalPhase,
	type Terminal,
	type TerminalApproval,
	type TerminalApprovalDecision,
	type TerminalApprovalHost,
	TerminalError,
} from "./types.ts";

export type PtyRuleMethod = "pty.create" | "pty.io" | "guest.pty.create" | "guest.pty.io";

/** The request one approval waits on. */
export interface RuleApprovalRequest {
	method: PtyRuleMethod;
	privileged: boolean;
	host: TerminalApprovalHost;
	/** The session whose tool call asked; its root is the request's source. */
	sessionId: string;
	/** pty.create: the argv the terminal would run. */
	argv: string[];
	/** pty.io: the text the agent would type. */
	input: string | null;
	/** pty.io: the named keys the agent would send. */
	keys: string[];
	/** The screen at the time of the request, clipped. */
	screen: string;
	/** The whole rule chain that judged the request: an "always allow" rule is appended to its root. */
	chain: RuleRef[];
	attempt?: number;
}

/** The argv rendered canonically, as rules and authorizations match it; an empty argv renders as "". */
export function canonicalArgv(argv: readonly string[]): string {
	return argv.map((arg) => shellQuote(arg)).join(" ");
}

/** The stored approval view of a request, with the always-allow candidates its page renders. */
export function approvalView(
	request: RuleApprovalRequest,
	alwaysAllow: ApprovalAlwaysAllow[],
	review?: ReviewVerdict,
): PtyApproval {
	return {
		id: newId(),
		method: request.method,
		privileged: request.privileged,
		argv: [...request.argv],
		input: request.input === null ? null : clip(request.input, 2000),
		keys: [...request.keys],
		createdAt: new Date().toISOString(),
		...(request.attempt === undefined ? {} : { attempt: request.attempt }),
		...(review === undefined ? {} : { review: { ...review } }),
		alwaysAllow,
	};
}

/** An in-memory approval with its request, its settlement callback and the rule chain it belongs to. */
export interface PendingApproval extends TerminalApproval {
	readonly chain: RuleRef[];
	/** The request itself: the reviewer builds its operation from it and the wait answers from it. */
	readonly request: RuleApprovalRequest;
	/** The decision the tool call waits for; settled by the user, Auto Review or the session stopping. */
	readonly decided: Promise<ApprovalOutcome>;
}

/** Creates the approval the terminal stores; the caller resolves it through `resolve`. */
export function pendingApproval(
	request: RuleApprovalRequest,
	alwaysAllow: ApprovalAlwaysAllow[],
	phase: ApprovalPhase,
	decided: Promise<ApprovalOutcome>,
	resolve: (outcome: ApprovalOutcome) => void,
): PendingApproval {
	return {
		...approvalView(request, alwaysAllow),
		sessionId: request.sessionId,
		chain: [...request.chain],
		request,
		phase,
		decided,
		resolve,
	};
}

/** The operation an always rule is tested against: the argv for pty.create, untargeted otherwise. */
export function approvalOperation(request: { method: PtyRuleMethod; argv: readonly string[] }): {
	method: PtyRuleMethod;
	target: string;
} {
	return { method: request.method, target: request.method === "pty.create" ? canonicalArgv(request.argv) : "" };
}

/**
 * The "always allow" candidates of one request that would end it:
 * - node `pty.create`: exact argv on that node and privileged flag;
 * - node `pty.io`: `allow pty.io` on that node and privileged flag;
 * - guest `guest.pty.create` / `guest.pty.io`: `allow <method>` without nodes/privileged/exact.
 * A candidate a lower level or a stricter root rule would still hold is left out.
 */
export async function alwaysAllowCandidates(db: Db, request: RuleApprovalRequest): Promise<ApprovalAlwaysAllow[]> {
	const host = request.host;
	const rule: Rule =
		host.kind === "guest"
			? {
					action: "allow",
					method: request.method,
				}
			: {
					action: "allow",
					method: request.method,
					nodes: [host.nodeId],
					privileged: request.privileged,
					...(request.method === "pty.create" ? { exact: canonicalArgv(request.argv) } : {}),
				};
	const candidate: ApprovalAlwaysAllow = {
		option: request.method === "pty.create" ? "exact" : "request",
		rule,
	};
	const lifts = await alwaysRuleLifts(
		db,
		request.chain,
		approvalOperation(request),
		request.privileged,
		host.kind === "guest" ? null : [host.nodeId],
		rule,
	);
	return lifts ? [candidate] : [];
}

/** Clips a string to `max` characters, marking the cut. */
export function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The wire view of a pending approval: its stored fields, copied, without the settle callback or the chain. */
export function storedApproval(approval: TerminalApproval): PtyApproval {
	return {
		id: approval.id,
		method: approval.method,
		privileged: approval.privileged,
		argv: [...approval.argv],
		input: approval.input,
		keys: [...approval.keys],
		createdAt: approval.createdAt,
		...(approval.attempt === undefined ? {} : { attempt: approval.attempt }),
		...(approval.review === undefined ? {} : { review: { ...approval.review } }),
		alwaysAllow: approval.alwaysAllow.map((candidate) => ({
			option: candidate.option,
			rule: { ...candidate.rule, ...(candidate.rule.nodes ? { nodes: [...candidate.rule.nodes] } : {}) },
		})),
	};
}

export interface TerminalApprovalsOptions {
	db: Db;
	audit: Audit | undefined;
	terminals: () => Iterable<Terminal>;
	terminalById: (id: string) => Terminal | undefined;
	notifyApprovalChanged: (sessionId: string) => void;
}

/**
 * Manages the in-memory rule-approval state machine across terminals (Auto Review verdict,
 * owner decision, always-allow rule persistence, and session-stop rejection).
 */
export class TerminalApprovals {
	readonly #options: TerminalApprovalsOptions;

	constructor(options: TerminalApprovalsOptions) {
		this.#options = options;
	}

	async beginRuleApproval(
		terminal: Terminal,
		request: RuleApprovalRequest,
		phase: ApprovalPhase,
	): Promise<PendingApproval> {
		if (terminal.approval !== null) {
			throw new TerminalError("approval_pending", "another approval waits on this terminal");
		}
		const alwaysAllow = await alwaysAllowCandidates(this.#options.db, request);
		let settle: (outcome: ApprovalOutcome) => void = () => {};
		const decided = new Promise<ApprovalOutcome>((resolve) => {
			settle = resolve;
		});
		const approval = pendingApproval(request, alwaysAllow, phase, decided, settle);
		terminal.approval = approval;
		terminal.approvalDecision = null;
		if (phase === "awaiting_user") this.#options.notifyApprovalChanged(approval.sessionId);
		return approval;
	}

	async waitForDecision(terminal: Terminal, approval: PendingApproval, signal?: AbortSignal): Promise<ApprovalOutcome> {
		const onAbort = () => {
			this.finishApproval(terminal, { decision: "rejected", reason: "the session stopped" });
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return await approval.decided;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}

	pendingApproval(terminal: Terminal): PendingApproval | null {
		return terminal.approval as PendingApproval | null;
	}

	publishWait(terminal: Terminal, approval: PendingApproval): void {
		if (terminal.approval !== approval || approval.phase === "awaiting_user") return;
		approval.phase = "awaiting_user";
		this.#options.notifyApprovalChanged(approval.sessionId);
	}

	recordReview(terminal: Terminal, approval: PendingApproval, review: ReviewVerdict): void {
		if (terminal.approval !== approval) return;
		approval.review = review;
		if (review.decision === "escalate") this.publishWait(terminal, approval);
	}

	approveReviewed(terminal: Terminal, approval: PendingApproval, review: ReviewVerdict): void {
		if (terminal.approval !== approval) return;
		approval.review = review;
		const decision = autoReviewDecision(review);
		this.finishApproval(terminal, {
			decision: "approved",
			by: { type: "system", id: "auto-review" },
			reason: decision.reason ?? "",
		});
		this.#options.audit?.record(approvalAudit("pty", terminal.id, terminal.userId, decision));
	}

	async decideApproval(terminal: Terminal, user: SessionUser, body: ApprovalBody): Promise<void> {
		const approval = terminal.approval as PendingApproval | null;
		if (approval?.phase !== "awaiting_user") {
			throw new TerminalError("not_waiting", "the request is no longer waiting for approval");
		}
		if (terminal.userId !== user.userId) throw new TerminalError("not_found", "no such approval");
		const decision = body.decision === "approve" ? "approved" : "rejected";
		if (body.always !== undefined && decision !== "approved") {
			throw new TerminalError("invalid_rule", 'an "always" rule needs an approval');
		}
		const reason =
			typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 1000) : undefined;
		let rule: Rule | undefined;
		if (decision === "approved" && body.always !== undefined) {
			const [parsed] = await parseRulesForWrite(this.#options.db, await defaultOrgId(this.#options.db), [body.always]);
			if (parsed?.action !== "allow") {
				throw new TerminalError("invalid_rule", 'an "always" rule must be an allow rule');
			}
			const lifts = await alwaysRuleLifts(
				this.#options.db,
				approval.chain,
				approvalOperation(approval),
				approval.privileged,
				terminal.host.kind === "node" ? [terminal.host.nodeId] : null,
				parsed,
			);
			if (!lifts) {
				throw new TerminalError(
					"invalid_rule",
					'this "always allow" rule would not end the approval: the restriction comes from a lower level of the ' +
						"rule chain or a stricter rule, which the rule on the root cannot lift",
				);
			}
			rule = parsed;
		}
		const decided: ApprovalDecision = {
			decision,
			by: { type: "user", id: user.userId },
			at: new Date().toISOString(),
			...(reason ? { reason } : {}),
		};
		this.finishApproval(terminal, {
			decision,
			...(reason ? { reason } : {}),
			by: { type: "user", id: user.userId },
		});
		this.#options.audit?.record(approvalAudit("pty", terminal.id, user.userId, decided));
		if (rule) {
			const root = approval.chain[0] as RuleRef;
			await appendRule(this.#options.db, root, rule);
			this.#options.audit?.record({
				actor: { type: "user", id: user.userId, onBehalfOfUserId: user.userId },
				action: "rules.changed",
				target: root,
				detail: { appended: rule },
			});
		}
	}

	rejectApprovals(sessionIds: readonly string[], reason: string): void {
		const sessions = new Set(sessionIds);
		for (const terminal of [...this.#options.terminals()]) {
			const approval = terminal.approval;
			if (!approval || !sessions.has(approval.sessionId)) continue;
			this.finishApproval(terminal, { decision: "rejected", reason, by: { type: "system", id: "session" } });
		}
	}

	pendingApprovals(): { terminal: Terminal; approval: TerminalApproval }[] {
		const waiting: { terminal: Terminal; approval: TerminalApproval }[] = [];
		for (const terminal of this.#options.terminals()) {
			if (terminal.approval?.phase === "awaiting_user") waiting.push({ terminal, approval: terminal.approval });
		}
		return waiting;
	}

	hasPendingApproval(sessionId: string): boolean {
		for (const terminal of this.#options.terminals()) {
			const approval = terminal.approval;
			if (approval?.sessionId === sessionId && approval.phase === "awaiting_user") return true;
		}
		return false;
	}

	pendingApprovalSessions(): Set<string> {
		const sessions = new Set<string>();
		for (const terminal of this.#options.terminals()) {
			if (terminal.approval?.phase === "awaiting_user") sessions.add(terminal.approval.sessionId);
		}
		return sessions;
	}

	pendingApprovalOf(terminalId: string): { terminal: Terminal; approval: TerminalApproval } | undefined {
		const terminal = this.#options.terminalById(terminalId);
		if (terminal?.approval?.phase !== "awaiting_user") return undefined;
		return { terminal, approval: terminal.approval };
	}

	finishApproval(
		terminal: Terminal,
		outcome: {
			decision: "approved" | "rejected";
			reason?: string;
			by?: TerminalApprovalDecision["by"];
		},
	): void {
		const approval = terminal.approval;
		if (!approval) return;
		terminal.approval = null;
		const by = outcome.by ?? { type: "system", id: "system" };
		terminal.approvalDecision = {
			decision: outcome.decision,
			by,
			...(outcome.reason ? { reason: outcome.reason } : {}),
			at: new Date().toISOString(),
		};
		approval.resolve({ decision: outcome.decision, by, ...(outcome.reason ? { reason: outcome.reason } : {}) });
		this.#options.notifyApprovalChanged(approval.sessionId);
	}

	async ruleOutcome(
		terminal: Terminal,
		request: RuleApprovalRequest,
		authorize?: (terminal: Terminal, request: RuleApprovalRequest) => Promise<ApprovalOutcome>,
		signal?: AbortSignal,
	): Promise<ApprovalOutcome> {
		if (authorize) return authorize(terminal, request);
		const approval = await this.beginRuleApproval(terminal, request, "awaiting_user");
		return this.waitForDecision(terminal, approval, signal);
	}
}
