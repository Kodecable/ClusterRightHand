/**
 * The rule approvals of the terminal subsystem (doc/design/pty.md "Rules"): an agent's `pty_open`,
 * `pty_write` or `pty_resize` judged `require-approval` waits in memory with the terminal until the
 * user answers or Auto Review does. The always-allow candidates are built here from the request and
 * the session's rule chain root, in the same shape every other approval surface uses, and only when
 * appending one to the root would end the approval (doc/design/access-control.md "Approvals").
 */
import type { ApprovalAlwaysAllow, PtyApproval, ReviewVerdict, Rule } from "@crh/api";
import { alwaysRuleLifts } from "../approvals/always-allow.ts";
import type { RuleRef } from "../policy/store.ts";
import type { Db } from "../storage/db.ts";
import { newId } from "../util/id.ts";
import { shellQuote } from "../util/shell-quote.ts";
import type { ApprovalOutcome, ApprovalPhase, TerminalApproval, TerminalApprovalHost } from "./types.ts";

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
