import { describe, expect, it } from "vitest";
import * as z from "zod/v4";
import { clusterExtension } from "../src/agent/extension.ts";
import type { ModelPresets } from "../src/agent/model-presets.ts";
import type { AgentRuntimeOptions } from "../src/agent/runtime.ts";
import { assertArgumentNames } from "../src/tools/arguments.ts";
import { TOOLS } from "../src/tools/catalog.ts";

/** A tool's schema as the model receives it, straight from the catalog. */
function schemaOf(name: string): Record<string, unknown> {
	const tool = TOOLS.find((candidate) => candidate.name === name);
	if (tool === undefined) throw new Error(`${name} tool missing`);
	return z.toJSONSchema(tool.input, { target: "draft-7" }) as Record<string, unknown>;
}

function messageOf(tool: string, parameters: unknown, args: unknown): string {
	try {
		assertArgumentNames(tool, parameters, args);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected the arguments to be rejected");
}

describe("an argument name a tool does not declare", () => {
	it("is accepted when the schema declares it", () => {
		expect(() => assertArgumentNames("exec", schemaOf("exec"), { targets: ["n1"], cmd: "id" })).not.toThrow();
	});

	it("is reported with the accepted names and the closest match", () => {
		expect(messageOf("exec", schemaOf("exec"), { command: "id", targets: ["n1"] })).toBe(
			"exec: unknown argument `command` (did you mean `cmd`?). The tool takes: targets (required), cmd, argv, cwd, " +
				"env, stdin, timeout, privileged, wait, parallel, fail_fast, with_output, max_lines, max_bytes.",
		);
	});

	it("is reported once per name, with a suggestion only where there is one", () => {
		expect(messageOf("exec", schemaOf("exec"), { command: "id", shell: "sh", targets: ["n1"] })).toBe(
			"exec: unknown arguments `command` (did you mean `cmd`?), `shell`. The tool takes: targets (required), cmd, " +
				"argv, cwd, env, stdin, timeout, privileged, wait, parallel, fail_fast, with_output, max_lines, max_bytes.",
		);
	});

	it("says so when the tool takes no arguments at all", () => {
		expect(messageOf("pty_list", schemaOf("pty_list"), { node: "n1" })).toBe(
			"pty_list: unknown argument `node`. The tool takes no arguments.",
		);
	});

	it("is found inside a nested object, named by its path", () => {
		expect(
			messageOf("pty_open", schemaOf("pty_open"), { node: "n1", idle_timeout: 60, size: { rows: 24, col: 80 } }),
		).toBe(
			"pty_open: unknown argument `size.col` (did you mean `size.cols`?). `size` takes: rows (required), cols (required).",
		);
	});

	it("is found inside an array of objects, indexed by its path", () => {
		expect(
			messageOf("edit_file", schemaOf("edit_file"), {
				targets: ["n1"],
				path: "/a",
				edits: [
					{ old_text: "a", new_text: "b" },
					{ old_text: "c", newText: "d" },
				],
			}),
		).toBe(
			"edit_file: unknown argument `edits[1].newText` (did you mean `edits[1].new_text`?). `edits[1]` takes: " +
				"old_text (required), new_text (required).",
		);
	});

	it("is found inside a union of shapes, which are named instead of one flat list", () => {
		expect(
			messageOf("copy_file", schemaOf("copy_file"), {
				source: { node: "n1", patj: "/a" },
				destination: { library: "l", path: "/b" },
			}),
		).toBe(
			"copy_file: unknown argument `source.patj` (did you mean `source.path`?). `source` takes one of: " +
				"{node (required), path (required)} or {library (required), path (required)}.",
		);
	});

	it("is reported per object when the names are at different objects", () => {
		expect(
			messageOf("copy_file", schemaOf("copy_file"), {
				source: { node: "n1", patj: "/a" },
				destination: { library: "l", patj: "/b" },
			}),
		).toBe(
			"copy_file: unknown argument `source.patj` (did you mean `source.path`?). `source` takes one of: " +
				"{node (required), path (required)} or {library (required), path (required)}.\n" +
				"copy_file: unknown argument `destination.patj` (did you mean `destination.path`?). `destination` takes " +
				"one of: {targets (required), path (required), create_parent_dirs, mode, owner, group, privileged} or " +
				"{library (required), path (required)} or {user_interface (required)}.",
		);
	});

	it("is not reported where no variant of the union rejects the name", () => {
		// `library` belongs to one shape of `source`: the union accepts it.
		expect(() =>
			assertArgumentNames("copy_file", schemaOf("copy_file"), {
				source: { library: "l", path: "/a" },
				destination: { user_interface: true },
			}),
		).not.toThrow();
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
		expect(() => assertArgumentNames("exec", schemaOf("exec"), args)).not.toThrow();
		expect(args).toEqual({ targets: ["n1"], cmd: 5 });
	});

	it("is skipped for arguments that are not an object, so the harness reports the type", () => {
		for (const args of [undefined, null, "id", 5, ["targets"]]) {
			expect(() => assertArgumentNames("exec", schemaOf("exec"), args)).not.toThrow();
		}
	});
});

describe("the cluster tools", () => {
	it("normalize the exec alias only when both canonical arguments are absent", () => {
		// The tools are built without a runtime: only the registration is under test (as for rejected images).
		const extension = clusterExtension({} as AgentRuntimeOptions, {}, {} as ModelPresets);
		const exec = extension.tools?.find((tool) => tool.name === "exec");
		if (exec === undefined) throw new Error("the cluster extension has no exec tool");
		const prepare = exec.prepareArguments;
		if (prepare === undefined) throw new Error("the exec tool does not check its argument names");
		expect(prepare({ command: "id", targets: ["n1"], cwd: "/" })).toEqual({
			cmd: "id",
			targets: ["n1"],
			cwd: "/",
		});
		expect(prepare({ command: 123, targets: ["n1"] })).toEqual({ cmd: 123, targets: ["n1"] });
		for (const canonical of [{ cmd: "id" }, { cmd: null }, { argv: ["id"] }]) {
			expect(() => prepare({ ...canonical, command: "id", targets: ["n1"] })).toThrow(
				/^exec: unknown argument `command` \(did you mean `cmd`\?\)\. The tool takes: targets \(required\), /,
			);
		}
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

describe("the tool schema sent to the model", () => {
	it("carries no keys the model does not need", () => {
		const extension = clusterExtension({} as AgentRuntimeOptions, {}, {} as ModelPresets);
		const tools = extension.tools ?? [];
		expect(tools.length).toBeGreaterThan(0);
		for (const tool of tools) {
			const parameters = JSON.stringify(tool.parameters);
			expect(parameters, tool.name).not.toContain("~standard");
			expect(parameters, tool.name).not.toContain("~unsafe");
			expect(parameters, tool.name).not.toContain('"$schema"');
		}
		const exec = tools.find((tool) => tool.name === "exec");
		expect(exec?.parameters).toMatchObject({ properties: { cmd: { type: "string" }, argv: { type: "array" } } });
		expect(exec?.parameters).not.toHaveProperty("properties.command");
	});
});
