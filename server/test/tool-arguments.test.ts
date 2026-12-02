import { describe, expect, it } from "vitest";
import { clusterExtension } from "../src/agent/extension.ts";
import type { ModelPresets } from "../src/agent/model-presets.ts";
import type { AgentRuntimeOptions } from "../src/agent/runtime.ts";
import { assertArgumentNames } from "../src/tools/arguments.ts";

/** The shape `z.toJSONSchema` gives a tool's input: closed, with its required names. */
const execSchema = {
	type: "object",
	properties: {
		targets: { type: "array" },
		cmd: { type: "string" },
		argv: { type: "array" },
		cwd: { type: "string" },
	},
	required: ["targets"],
	additionalProperties: false,
};

describe("an argument name a tool does not declare", () => {
	it("is accepted when the schema declares it", () => {
		expect(() => assertArgumentNames("exec", execSchema, { targets: ["n1"], cmd: "id" })).not.toThrow();
	});

	it("is reported with the accepted names and the closest match", () => {
		expect(() => assertArgumentNames("exec", execSchema, { command: "id", targets: ["n1"] })).toThrow(
			"exec: unknown argument `command` (did you mean `cmd`?). The tool takes: targets (required), cmd, argv, cwd.",
		);
	});

	it("is reported once per name, with a suggestion only where there is one", () => {
		expect(() => assertArgumentNames("exec", execSchema, { command: "id", shell: "sh", targets: ["n1"] })).toThrow(
			"exec: unknown arguments `command` (did you mean `cmd`?), `shell`. The tool takes: targets (required), cmd, argv, cwd.",
		);
	});

	it("says so when the tool takes no arguments at all", () => {
		const schema = { type: "object", properties: {}, required: [], additionalProperties: false };
		expect(() => assertArgumentNames("pty_list", schema, { node: "n1" })).toThrow(
			"pty_list: unknown argument `node`. The tool takes no arguments.",
		);
	});

	it("is left alone where the schema accepts free-form objects", () => {
		const open = { type: "object", properties: {}, additionalProperties: true };
		const typed = { type: "object", properties: {}, additionalProperties: { type: "string" } };
		expect(() => assertArgumentNames("ext", open, { anything: 1 })).not.toThrow();
		expect(() => assertArgumentNames("ext", typed, { anything: 1 })).not.toThrow();
	});

	it("is accepted when a declared pattern names it", () => {
		const schema = {
			type: "object",
			properties: {},
			patternProperties: { "^x-": { type: "string" } },
			additionalProperties: false,
		};
		expect(() => assertArgumentNames("ext", schema, { "x-a": "1" })).not.toThrow();
		expect(() => assertArgumentNames("ext", schema, { "y-a": "1" })).toThrow(
			"ext: unknown argument `y-a`. The tool accepts only names matching its declared patterns.",
		);
	});

	it("is only what is checked: types stay the harness's, and nothing is mutated", () => {
		const args = { targets: ["n1"], cmd: 5 };
		expect(() => assertArgumentNames("exec", execSchema, args)).not.toThrow();
		expect(args).toEqual({ targets: ["n1"], cmd: 5 });
	});

	it("is skipped for arguments that are not an object, so the harness reports the type", () => {
		for (const args of [undefined, null, "id", 5, ["targets"]]) {
			expect(() => assertArgumentNames("exec", execSchema, args)).not.toThrow();
		}
	});
});

describe("the cluster tools", () => {
	it("report an undeclared argument name instead of the harness's schema error", () => {
		// The tools are built without a runtime: only the registration is under test (as for rejected images).
		const extension = clusterExtension({} as AgentRuntimeOptions, {}, {} as ModelPresets);
		const exec = extension.tools?.find((tool) => tool.name === "exec");
		if (exec === undefined) throw new Error("the cluster extension has no exec tool");
		const prepare = exec.prepareArguments;
		if (prepare === undefined) throw new Error("the exec tool does not check its argument names");
		expect(() => prepare({ command: "id", targets: ["n1"] })).toThrow(
			/^exec: unknown argument `command` \(did you mean `cmd`\?\)\. The tool takes: targets \(required\), /,
		);
		const valid = { targets: ["n1"], cmd: "id" };
		expect(prepare(valid)).toBe(valid);
	});

	it("check the subagent tools too", () => {
		const extension = clusterExtension({} as AgentRuntimeOptions, {}, {} as ModelPresets);
		const decide = extension.tools?.find((tool) => tool.name === "subagent_decide");
		if (decide === undefined) throw new Error("the cluster extension has no subagent_decide tool");
		expect(() => decide.prepareArguments?.({ request_id: "r1", decision: "approve", reason: "ok" })).not.toThrow();
		expect(() => decide.prepareArguments?.({ requestId: "r1", decision: "approve" })).toThrow(
			/subagent_decide: unknown argument `requestId` \(did you mean `request_id`\?\)/,
		);
	});
});
