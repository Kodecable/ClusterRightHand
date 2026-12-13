/**
 * Model-facing rejection formatting across every tool renderer: single tasks, task groups (rule approval
 * and privileged signature), and external extension calls. Verifies `reviewer(user): "..."` and
 * `reviewer(parent): "..."` quoting, plain fallbacks for empty/system rejections, and that WebUI `details`
 * keep raw unformatted error messages.
 */
import { describe, expect, it } from "vitest";
import { AUTHORIZATION_DECLINED } from "../src/cluster/authorization/reject.ts";
import { taskGroupOutcome, taskOutcome } from "../src/cluster/outcome.ts";
import type { TaskGroupView } from "../src/cluster/task-groups.ts";
import type { ApprovalDecision, TaskView } from "../src/cluster/types.ts";
import { settledCallResult } from "../src/extensions/call-runner.ts";
import type { ExternalCallRow } from "../src/extensions/external-calls.ts";
import type { ToolContext } from "../src/tools/catalog.ts";
import {
	execResult,
	fileJsonGroupResult,
	fileJsonResult,
	readGroupResult,
	readTaskResult,
} from "../src/tools/task-render.ts";
import {
	APPROVAL_REJECTED_MESSAGE,
	AUTHORIZATION_DECLINED_MESSAGE,
	formatRejectionReason,
	reviewerRoleOf,
} from "../src/util/tool-result.ts";

const ctx = {
	approvalUrl: (kind: string, id: string) => `/approvals/${kind}/${id}`,
	taskGroupUrl: (id: string) => `/task-groups/${id}`,
	taskUrl: (id: string) => `/tasks/${id}`,
} as unknown as ToolContext;

function makeTask(overrides: Partial<TaskView> = {}): TaskView {
	const base = {
		id: "task-1",
		nodeId: "node-1",
		kind: "exec",
		summary: "nginx -s reload",
		action: { type: "exec", command: "nginx -s reload" },
		source: { kind: "session", id: "sess-1", label: "session" },
		outcome: null,
		operation: null,
		actorType: "session",
		actorId: "sess-1",
		onBehalfOfUserId: "user-1",
		state: "rejected",
		exitCode: null,
		signal: null,
		timedOut: false,
		timeoutMs: null,
		errorCode: "approval_rejected",
		errorMessage: APPROVAL_REJECTED_MESSAGE,
		outputBytes: 0,
		outputHead: "",
		outputTail: "",
		outputTailLines: 0,
		outputLines: null,
		notice: null,
		maxLines: null,
		maxBytes: null,
		outputFile: null,
		outputLost: false,
		outputMode: "text",
		privileged: false,
		authorization: null,
		result: null,
		createdAt: "2026-01-01T00:00:00Z",
		finishedAt: "2026-01-01T00:00:01Z",
		taskGroupId: null,
		ruleChain: null,
		approval: null,
		rootSessionId: "sess-1",
		handlerType: null,
		handlerSessionId: null,
		purpose: null,
		phase: "awaiting_user",
		...overrides,
	} as TaskView;
	return { ...base, outcome: overrides.outcome ?? taskOutcome(base) };
}

function makeGroup(overrides: Partial<TaskGroupView> = {}): TaskGroupView {
	const base = {
		id: "group-1",
		state: "rejected",
		targets: ["node-1", "node-2"],
		refs: {},
		nodeIds: ["node-1", "node-2"],
		parallel: 10,
		failFast: false,
		outputMode: "status",
		nodeMaxLines: null,
		nodeMaxBytes: null,
		privileged: false,
		skipped: [],
		tasks: [],
		createdAt: "2026-01-01T00:00:00Z",
		finishedAt: "2026-01-01T00:00:01Z",
		summary: "systemctl restart nginx",
		action: { type: "exec", command: "systemctl restart nginx" },
		source: { kind: "session", id: "sess-1", label: "session" },
		outcome: null,
		kind: "exec",
		ruleChain: null,
		approval: null,
		actorType: "session",
		actorId: "sess-1",
		onBehalfOfUserId: "user-1",
		operation: null,
		rootSessionId: "sess-1",
		handlerType: null,
		handlerSessionId: null,
		purpose: null,
		phase: "awaiting_user",
		...overrides,
	} as TaskGroupView;
	return { ...base, outcome: overrides.outcome ?? taskGroupOutcome(base) };
}

function decision(byType: "user" | "session" | "subagent" | "system", reason?: string): ApprovalDecision {
	return {
		decision: "rejected",
		by: { type: byType, id: `${byType}-1` },
		at: "2026-01-01T00:00:01Z",
		...(reason === undefined ? {} : { reason }),
	};
}

function makeExternalCall(dec: ApprovalDecision | undefined): ExternalCallRow {
	return {
		id: "call-1",
		call_key: "key-1",
		org_id: "org-1",
		actor_type: "session",
		actor_id: "sess-1",
		on_behalf_of_user_id: "user-1",
		extension_name: "ops",
		tool_name: "deploy",
		arguments: null,
		operation: JSON.stringify({ method: "mcp.write", target: "ops/deploy" }),
		annotations: null,
		tool_rev: null,
		rule_chain: null,
		root_session_id: "sess-1",
		source_tool_task: null,
		approval: dec ? JSON.stringify({ evaluation: { result: "require-approval", levels: [] }, decision: dec }) : null,
		state: "rejected",
		handler_type: null,
		handler_session_id: null,
		created_at: "2026-01-01T00:00:00Z",
		finished_at: "2026-01-01T00:00:01Z",
	} as unknown as ExternalCallRow;
}

describe("formatRejectionReason", () => {
	it("maps actor types to user, parent, or undefined", () => {
		expect(reviewerRoleOf("user")).toBe("user");
		expect(reviewerRoleOf("session")).toBe("parent");
		expect(reviewerRoleOf("subagent")).toBe("parent");
		expect(reviewerRoleOf("system")).toBeUndefined();
		expect(reviewerRoleOf(undefined)).toBeUndefined();
	});

	it("quotes reviewer text and preserves plain text for empty or system rejections", () => {
		expect(formatRejectionReason("不要重启生产 Nginx", "user")).toBe('reviewer(user): "不要重启生产 Nginx"');
		expect(formatRejectionReason('use "ls"\ninstead', "parent")).toBe('reviewer(parent): "use \\"ls\\"\\ninstead"');
		expect(formatRejectionReason("   ", "user")).toBe(APPROVAL_REJECTED_MESSAGE);
		expect(formatRejectionReason(undefined, "parent", AUTHORIZATION_DECLINED_MESSAGE)).toBe(
			AUTHORIZATION_DECLINED_MESSAGE,
		);
		expect(formatRejectionReason("denied by changed rules", undefined)).toBe("denied by changed rules");
	});
});

describe("single task rejection rendering", () => {
	it("formats user and parent approval reasons in text and JSON while keeping details raw", () => {
		const userTask = makeTask({
			errorCode: "approval_rejected",
			errorMessage: "不要重启生产 Nginx",
			approval: {
				evaluation: { result: "require-approval", levels: [] },
				decision: decision("user", "不要重启生产 Nginx"),
			},
		});
		const execRes = execResult(ctx, { kind: "task", task: userTask, nodeName: "web-1", transport: "client" });
		expect(execRes.isError).toBe(true);
		expect(execRes.content.map((b) => b.text).join("\n")).toBe(
			'[web-1, error approval_rejected: reviewer(user): "不要重启生产 Nginx"]',
		);
		// WebUI details stay raw.
		expect(execRes.details?.error).toEqual({ code: "approval_rejected", message: "不要重启生产 Nginx" });

		const jsonRes = fileJsonResult(ctx, userTask, "web-1");
		expect(jsonRes.isError).toBe(true);
		expect(JSON.parse(jsonRes.content[0]?.text ?? "{}")).toEqual({
			error: { code: "approval_rejected", message: 'reviewer(user): "不要重启生产 Nginx"' },
		});

		const readRes = readTaskResult(ctx, userTask, "web-1", "/etc/nginx/nginx.conf", 1, undefined);
		expect(readRes.isError).toBe(true);
		expect(readRes.content.map((b) => b.text).join("\n")).toBe(
			'[web-1:/etc/nginx/nginx.conf, error approval_rejected: reviewer(user): "不要重启生产 Nginx"]',
		);

		const parentTask = makeTask({
			errorCode: "approval_rejected",
			errorMessage: "先做只读排查",
			approval: {
				evaluation: { result: "require-approval", levels: [] },
				decision: decision("session", "先做只读排查"),
			},
		});
		const parentRes = execResult(ctx, { kind: "task", task: parentTask, nodeName: "web-1", transport: "client" });
		expect(parentRes.content.map((b) => b.text).join("\n")).toBe(
			'[web-1, error approval_rejected: reviewer(parent): "先做只读排查"]',
		);
	});

	it("keeps empty approval reasons, system rejections, and protocol rejections unwrapped", () => {
		const emptyTask = makeTask({
			errorCode: "approval_rejected",
			errorMessage: APPROVAL_REJECTED_MESSAGE,
			approval: { evaluation: { result: "require-approval", levels: [] }, decision: decision("user") },
		});
		expect(
			execResult(ctx, { kind: "task", task: emptyTask, nodeName: "web-1", transport: "client" })
				.content.map((b) => b.text)
				.join("\n"),
		).toBe("[web-1, error approval_rejected: approval rejected]");

		const sysTask = makeTask({
			errorCode: "approval_rejected",
			errorMessage: "denied by changed rules",
			approval: {
				evaluation: { result: "require-approval", levels: [] },
				decision: decision("system", "denied by changed rules"),
			},
		});
		expect(
			execResult(ctx, { kind: "task", task: sysTask, nodeName: "web-1", transport: "client" })
				.content.map((b) => b.text)
				.join("\n"),
		).toBe("[web-1, error approval_rejected: denied by changed rules]");

		const protoTask = makeTask({
			errorCode: "authorization_required",
			errorMessage: "privileged run requires authorization",
		});
		expect(
			execResult(ctx, { kind: "task", task: protoTask, nodeName: "web-1", transport: "client" })
				.content.map((b) => b.text)
				.join("\n"),
		).toBe("[web-1, error authorization_required: privileged run requires authorization]");
	});

	it("formats privileged signature rejections with or without an owner reason", () => {
		const withReason = makeTask({
			privileged: true,
			errorCode: AUTHORIZATION_DECLINED,
			errorMessage: "请先走变更单",
		});
		expect(
			execResult(ctx, { kind: "task", task: withReason, nodeName: "web-1", transport: "client" })
				.content.map((b) => b.text)
				.join("\n"),
		).toBe('[web-1, error authorization_declined: reviewer(user): "请先走变更单", privileged]');

		const withoutReason = makeTask({
			privileged: true,
			errorCode: AUTHORIZATION_DECLINED,
			errorMessage: AUTHORIZATION_DECLINED_MESSAGE,
		});
		expect(
			execResult(ctx, { kind: "task", task: withoutReason, nodeName: "web-1", transport: "client" })
				.content.map((b) => b.text)
				.join("\n"),
		).toBe("[web-1, error authorization_declined: the owner rejected the authorization, privileged]");
	});
});

describe("task group rejection rendering", () => {
	const names = new Map([
		["node-1", "web-1"],
		["node-2", "web-2"],
	]);

	it("surfaces rule-approval rejection reason in exec status, exec text, read_file, and file JSON groups", () => {
		const group = makeGroup({
			outputMode: "status",
			approval: { nodes: [], decision: decision("user", "不要批量重启") },
		});

		const statusRes = execResult(ctx, { kind: "task_group", taskGroup: group, names, jobId: "job-1" });
		expect(statusRes.isError).toBe(true);
		expect(JSON.parse(statusRes.content[0]?.text ?? "{}")).toEqual({
			job_id: "job-1",
			state: "rejected",
			error: { code: "approval_rejected", message: 'reviewer(user): "不要批量重启"' },
			nodes: [],
		});

		const textGroup = makeGroup({ ...group, outputMode: "text" });
		const textRes = execResult(ctx, { kind: "task_group", taskGroup: textGroup, names, jobId: "job-1" });
		expect(textRes.isError).toBe(true);
		expect(textRes.content.map((b) => b.text).join("\n")).toBe(
			'[task group, 2 nodes, 0 succeeded, 0 failed, error approval_rejected: reviewer(user): "不要批量重启"]',
		);

		const readRes = readGroupResult(ctx, group, names, "/etc/hosts", 1, undefined);
		expect(readRes.isError).toBe(true);
		expect(readRes.content.map((b) => b.text).join("\n")).toBe(
			'[task group, 2 nodes, 0 succeeded, 0 failed, error approval_rejected: reviewer(user): "不要批量重启"]',
		);

		const fileRes = fileJsonGroupResult(ctx, group, names);
		expect(fileRes.isError).toBe(true);
		expect(JSON.parse(fileRes.content[0]?.text ?? "{}")).toEqual({
			state: "rejected",
			error: { code: "approval_rejected", message: 'reviewer(user): "不要批量重启"' },
			nodes: [],
		});

		// Parent agent rejection formats as reviewer(parent).
		const parentGroup = makeGroup({
			outputMode: "status",
			approval: {
				nodes: [],
				decision: decision("subagent", "先单节点灰度"),
			},
		});
		const parentRes = execResult(ctx, { kind: "task_group", taskGroup: parentGroup, names });
		expect(JSON.parse(parentRes.content[0]?.text ?? "{}").error).toEqual({
			code: "approval_rejected",
			message: 'reviewer(parent): "先单节点灰度"',
		});
	});

	it("formats per-node signature rejections without duplicating a group-level error", () => {
		const member = makeTask({
			nodeId: "node-1",
			taskGroupId: "group-1",
			privileged: true,
			errorCode: AUTHORIZATION_DECLINED,
			errorMessage: "请先走变更单",
		});
		const group = makeGroup({
			state: "rejected",
			privileged: true,
			tasks: [member],
		});

		const statusRes = execResult(ctx, { kind: "task_group", taskGroup: group, names, jobId: "job-2" });
		const parsed = JSON.parse(statusRes.content[0]?.text ?? "{}");
		expect(parsed.error).toBeUndefined();
		expect(parsed.nodes[0].outcome).toMatchObject({
			kind: "rejected",
			errorCode: "authorization_declined",
			errorMessage: 'reviewer(user): "请先走变更单"',
		});
		// WebUI details still hold the raw unformatted errorMessage.
		const detailNodes = (statusRes.details?.nodes ?? []) as { error?: { message: string } }[];
		expect(detailNodes[0]?.error?.message).toBe("请先走变更单");

		const fileRes = fileJsonGroupResult(ctx, group, names);
		const fileParsed = JSON.parse(fileRes.content[0]?.text ?? "{}");
		expect(fileParsed.error).toBeUndefined();
		expect(fileParsed.nodes[0].error).toEqual({
			code: "authorization_declined",
			message: 'reviewer(user): "请先走变更单"',
		});
	});
});

describe("external call rejection rendering", () => {
	it("uses approval_rejected and formats reviewer(user), reviewer(parent), empty, and system reasons", () => {
		expect(settledCallResult(makeExternalCall(decision("user", "不要调用生产 API"))).content[0]?.text).toBe(
			'[error approval_rejected: reviewer(user): "不要调用生产 API"]',
		);
		expect(settledCallResult(makeExternalCall(decision("session", "范围过大"))).content[0]?.text).toBe(
			'[error approval_rejected: reviewer(parent): "范围过大"]',
		);
		expect(settledCallResult(makeExternalCall(decision("user"))).content[0]?.text).toBe(
			"[error approval_rejected: approval rejected]",
		);
		expect(settledCallResult(makeExternalCall(decision("system", "denied by changed rules"))).content[0]?.text).toBe(
			"[error approval_rejected: denied by changed rules]",
		);
	});
});
