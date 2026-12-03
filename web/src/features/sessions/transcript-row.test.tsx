import type { TaskGroupView, TaskView } from "@crh/api";
import type { QueryClient } from "@tanstack/react-query";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { taskKeys } from "@/features/tasks/api";
import { copyText } from "@/lib/clipboard";
import { renderWithI18n, renderWithRouter, testQueryClient } from "@/test/render";
import type { Json } from "./session-events";
import { initialState } from "./session-reducer";
import { callStillOpen, toolLine } from "./tool-call";
import type { TranscriptItem } from "./transcript-items";
import { transcript } from "./transcript-items";
import { ReplyActionsRow, TranscriptRow } from "./transcript-row";
import { TranscriptStreams } from "./transcript-streams";

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));

afterEach(() => {
	vi.unstubAllGlobals();
});

function renderRow(
	item: TranscriptItem,
	streams = new TranscriptStreams(),
	client: QueryClient = testQueryClient(),
	sessionActive = true,
) {
	return renderWithI18n(<TranscriptRow item={item} streams={streams} sessionActive={sessionActive} />, "en", client);
}

describe("TranscriptRow", () => {
	test("a user message is shown as plain text", () => {
		renderRow({ kind: "user", key: "u1", text: "**not markdown**" });
		expect(screen.getByText("**not markdown**")).toBeInTheDocument();
		expect(screen.queryByText("not markdown")).not.toBeInTheDocument();
	});

	test("assistant text renders through SafeMarkdown", () => {
		renderRow({ kind: "text", key: "a1", text: "Hello **world**", streaming: false, final: true });
		expect(screen.getByText("world").tagName).toBe("STRONG");
	});

	test("a streaming block reads its text from the row's store", () => {
		const streams = new TranscriptStreams();
		const store = streams.text("live/1/0");
		store.setText("Streamed *text*");
		store.flush();
		renderRow({ kind: "text", key: "live/1/0", text: "", streaming: true, final: false, live: true }, streams);
		expect(screen.getByTestId("streaming-text")).toHaveTextContent("Streamed text");
	});

	test("a streamed row keeps its rendered Markdown when it is committed", () => {
		const streams = new TranscriptStreams();
		const store = streams.text("live/1/0");
		store.setText("Hello **wor");
		store.flush();
		const { rerender } = renderRow(
			{ kind: "text", key: "live/1/0", text: "", streaming: true, final: false, live: true },
			streams,
		);
		const strong = screen.getByText("wor");
		store.finish();
		rerender(
			<TranscriptRow
				item={{ kind: "text", key: "live/1/0", text: "Hello **world**", streaming: false, final: true, live: true }}
				streams={streams}
				sessionActive
			/>,
		);
		expect(screen.queryByTestId("streaming-text")).toBeNull();
		// The committed text replaced the streamed one in the very same element.
		expect(screen.getByText("world")).toBe(strong);
	});

	test("thinking is collapsible, shows its first line when settled and hides the preview when open", () => {
		renderRow({ kind: "thinking", key: "t1", text: "first line\nsecond line", streaming: false });
		const toggle = screen.getByTestId("thinking-toggle");
		expect(toggle).toHaveTextContent("Thinking");
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByTestId("thinking-preview")).toHaveTextContent("first line");
		fireEvent.click(toggle);
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(screen.queryByTestId("thinking-preview")).not.toBeInTheDocument();
		expect(screen.getByTestId("safe-markdown")).toHaveTextContent("first line");
		expect(screen.getByTestId("safe-markdown")).toHaveTextContent("second line");
	});

	test("thinking shows the latest line while streaming", () => {
		const streams = new TranscriptStreams();
		const store = streams.text("live/1/0");
		store.setText("first line\nlatest line");
		store.flush();
		renderRow({ kind: "thinking", key: "live/1/0", text: "", streaming: true, live: true }, streams);
		expect(screen.getByTestId("thinking-preview")).toHaveTextContent("latest line");
	});

	test("a tool row opens a dialog with arguments and result", async () => {
		renderRow({
			kind: "tool",
			key: "a1/0",
			callId: "call-1",
			name: "exec",
			args: { node: "n1", shell: "uname -a" },
			status: "done",
			output: "",
			details: undefined,
			result: { text: '{"state":"exited","exit_code":0}', isError: false, details: undefined },
		});
		const toggle = screen.getByTestId("tool-toggle");
		expect(toggle).toHaveAttribute("aria-haspopup", "dialog");
		expect(screen.queryByTestId("tool-output")).not.toBeInTheDocument();
		fireEvent.click(toggle);
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
		expect(screen.getByTestId("tool-output")).toHaveTextContent("uname -a");
		expect(screen.getByTestId("tool-output")).toHaveTextContent("exit_code");
	});

	test("a collapsed tool card names what it runs and where, with its status on the icon", () => {
		renderRow({
			kind: "tool",
			key: "a1/0",
			callId: "call-1",
			name: "exec",
			args: { node: "n1", shell: "uname -a" },
			status: "done",
			output: "",
			details: undefined,
			result: { text: '{"state":"exited","exit_code":0}', isError: false, details: undefined },
		});
		const toggle = screen.getByTestId("tool-toggle");
		expect(toggle).toHaveTextContent("exec");
		expect(toggle).toHaveTextContent("exec · n1 · uname -a");
		// The status is the leading icon's accessible name, not a text badge.
		expect(screen.getByTestId("tool-card")).toHaveAttribute("data-tool-status", "done");
		expect(screen.getByTestId("tool-status-icon")).toHaveAccessibleName("Done");
		expect(toggle).not.toHaveTextContent("Done");
	});

	test("a returned subagent call is Done even while the child runs, with no child-state badge", () => {
		renderRow({
			kind: "tool",
			key: "a1/0",
			callId: "call-subagent",
			name: "subagent",
			args: { task: "restart nginx on web-1", background: true },
			status: "done",
			output: "",
			details: { sessionId: "child-1", requests: [] },
			result: {
				text: "Subagent started in the background (session child-1).",
				isError: false,
				details: { sessionId: "child-1", requests: [] },
			},
		});
		// Only whether the call returned decides the icon: a background child does not keep it spinning.
		expect(screen.getByTestId("tool-card")).toHaveAttribute("data-tool-status", "done");
		expect(screen.getByTestId("tool-status-icon")).toHaveAccessibleName("Done");
		expect(screen.getByTestId("tool-toggle")).not.toHaveTextContent(/Idle|Running/);
	});

	test("toolLine is name · node · subject, without status or extra options", () => {
		expect(toolLine("exec", { cmd: "echo only-on-stderr >&2", targets: ["db-1"] })).toBe(
			"exec · db-1 · echo only-on-stderr >&2",
		);
		expect(
			toolLine("read_file", {
				path: "/var/lib/crha/output/bb2a1eb5-305c-8a8a-80c3-49dc0b2598a5.log",
				targets: ["db-1"],
			}),
		).toBe("read_file · db-1 · /var/lib/crha/output/bb2a1eb5-305c-8a8a-80c3-49dc0b2598a5.log");
		expect(toolLine("subagent", { task: "restart nginx", background: true })).toBe("subagent · restart nginx");
		expect(toolLine("ext__crhs-api__api_request", { method: "post", path: "/api/node-groups", body: {} })).toBe(
			"ext__crhs-api__api_request · POST /api/node-groups",
		);
		expect(toolLine("ext__crhs-docs__read_doc", { path: "guide/concepts.md", section: "Node groups" })).toBe(
			"ext__crhs-docs__read_doc · guide/concepts.md § Node groups",
		);
		expect(toolLine("task_wait", { task_id: "d33dae4a-c1a3-8a94-9cf7-099289eb5dc2", wait: 30 })).toBe(
			"task_wait · d33dae4a-c1a3-8a94-9cf7-099289eb5dc2",
		);
		expect(toolLine("task_wait", { task_group_id: "g1" })).toBe("task_wait · g1");
		expect(toolLine("exec", { argv: ["bash", "-c", "true"], targets: ["a", "b"] })).toBe("exec · a, b · bash -c true");
		expect(toolLine("node_info", { targets: ["app-1"] })).toBe("node_info · app-1");
		expect(toolLine("node_info", { targets: ["app-1", "db-1"] })).toBe("node_info · app-1, db-1");
		expect(toolLine("stat", { targets: ["web-1"], path: "/etc/hosts" })).toBe("stat · web-1 · /etc/hosts");
		expect(
			toolLine("edit_file", {
				targets: ["web-1"],
				path: "/etc/nginx/nginx.conf",
				edits: [{ old_text: "a", new_text: "b" }],
			}),
		).toBe("edit_file · web-1 · /etc/nginx/nginx.conf");
		expect(toolLine("list_nodes", {})).toBe("list_nodes");
	});

	test("a text result shows each content block in its own monospace block", async () => {
		renderRow({
			kind: "tool",
			key: "a1/0",
			callId: "call-1",
			name: "exec",
			args: { cmd: "true" },
			status: "done",
			output: "",
			details: undefined,
			result: {
				text: "hello\nweb-1 · exit 0",
				isError: false,
				details: undefined,
				blocks: ["hello\n", "web-1 · exit 0"],
			},
		});
		fireEvent.click(screen.getByTestId("tool-toggle"));
		const blocks = await screen.findAllByLabelText("Tool result");
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toHaveTextContent("hello");
		expect(blocks[1]).toHaveTextContent("web-1 · exit 0");
	});

	test("a running tool's dialog shows its arguments but no result section", async () => {
		renderRow({
			kind: "tool",
			key: "a2/0",
			callId: "call-2",
			name: "exec",
			args: { cmd: "sleep 5" },
			status: "running",
			output: "line one",
			details: undefined,
			result: undefined,
		});
		fireEvent.click(screen.getByTestId("tool-toggle"));
		const dialog = await screen.findByTestId("tool-output");
		expect(dialog).toHaveTextContent("sleep 5");
		expect(dialog).not.toHaveTextContent("line one");
		expect(screen.queryByText("Result")).not.toBeInTheDocument();
		expect(screen.queryByText("Output so far")).not.toBeInTheDocument();
	});

	test("a compaction entry is a collapsible note row with the summary's first line", () => {
		renderRow({ kind: "compaction", key: "c1", text: "First summary line\nsecond summary line" });
		const toggle = screen.getByTestId("compaction-toggle");
		expect(toggle).toHaveTextContent("Context compacted");
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByTestId("compaction-preview")).toHaveTextContent("First summary line");
		expect(screen.queryByTestId("safe-markdown")).not.toBeInTheDocument();
		fireEvent.click(toggle);
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(screen.queryByTestId("compaction-preview")).not.toBeInTheDocument();
		expect(screen.getByTestId("safe-markdown")).toHaveTextContent("First summary line");
		expect(screen.getByTestId("safe-markdown")).toHaveTextContent("second summary line");
	});

	test("a running compaction is a non-expandable row with the running spinner", () => {
		renderRow({ kind: "compacting", key: "compacting/1" });
		const row = screen.getByTestId("compacting-row");
		expect(row).toHaveTextContent("Compacting context");
		expect(row.querySelector(".animate-spin")).not.toBeNull();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});

	test("an aborted run and a failed run are errors", () => {
		const { rerender } = renderRow({ kind: "error", key: "e1", reason: "aborted", message: null });
		expect(screen.getByRole("alert")).toHaveTextContent("The run was stopped");
		rerender(
			<TranscriptRow
				item={{ kind: "error", key: "e2", reason: "failed", message: "boom" }}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		expect(screen.getByRole("alert")).toHaveTextContent("The run failed");
		expect(screen.getByRole("alert")).toHaveTextContent("boom");
	});
});

describe("message actions", () => {
	test("a user message copies its raw text", async () => {
		renderRow({ kind: "user", key: "u1", text: "**not markdown**" });
		await userEvent.click(screen.getByRole("button", { name: "Copy message" }));
		expect(copyText).toHaveBeenCalledWith("**not markdown**");
	});

	test("a final reply copies its raw Markdown, not its rendered text", async () => {
		renderRow({ kind: "text", key: "a1", text: "Hello **world**", streaming: false, final: true });
		expect(screen.getByText("world").tagName).toBe("STRONG");
		await userEvent.click(screen.getByRole("button", { name: "Copy reply" }));
		expect(copyText).toHaveBeenCalledWith("Hello **world**");
	});

	test("a process text, thinking and a tool row have no copy button", () => {
		const streams = new TranscriptStreams();
		const { rerender } = renderRow(
			{ kind: "text", key: "a1", text: "working", streaming: false, final: false },
			streams,
		);
		expect(screen.queryByTestId("message-actions")).not.toBeInTheDocument();
		rerender(
			<TranscriptRow
				item={{ kind: "thinking", key: "t1", text: "hmm", streaming: false }}
				streams={streams}
				sessionActive
			/>,
		);
		expect(screen.queryByTestId("message-actions")).not.toBeInTheDocument();
		rerender(
			<TranscriptRow
				item={{
					kind: "tool",
					key: "a1/0",
					callId: "call-1",
					name: "exec",
					args: {},
					status: "done",
					output: "",
					details: undefined,
					result: { text: "", isError: false, details: undefined },
				}}
				streams={streams}
				sessionActive
			/>,
		);
		expect(screen.queryByTestId("message-actions")).not.toBeInTheDocument();
	});

	test("the action row is always shown, with no hover gating", () => {
		renderRow({ kind: "user", key: "u1", text: "hello" });
		const actions = screen.getByTestId("message-actions");
		expect(actions).not.toHaveClass("opacity-0");
		expect(actions.className).not.toMatch(/group-hover|pointer-events-none/);
	});

	test("a user message shows when it was sent, with the exact time in the tooltip", () => {
		const sent = new Date(2020, 2, 4, 9, 5, 7).getTime();
		renderRow({ kind: "user", key: "u1", text: "hello", at: sent });
		const time = screen.getByTestId("message-time");
		expect(time).toHaveAttribute("datetime", new Date(sent).toISOString());
		expect(time).toHaveTextContent("03/04/2020, 09:05");
		expect(time.getAttribute("title")).toContain("09:05:07");
	});

	test("a final reply shows when it finished: its start plus its duration", () => {
		const started = new Date(2020, 2, 4, 9, 5, 0).getTime();
		renderWithI18n(
			<TranscriptRow
				item={{
					kind: "text",
					key: "a1",
					text: "done",
					streaming: false,
					final: true,
					at: started,
					durationMs: 90_000,
				}}
				streams={new TranscriptStreams()}
				sessionActive={false}
				finalReply
			/>,
		);
		expect(screen.getByTestId("message-time")).toHaveTextContent("03/04/2020, 09:06");
	});

	test("a message without a time shows none", () => {
		renderRow({ kind: "user", key: "u1", text: "hello" });
		expect(screen.queryByTestId("message-time")).not.toBeInTheDocument();
	});

	test("the labels are translated", () => {
		const user = renderWithI18n(
			<TranscriptRow
				item={{ kind: "user", key: "u1", text: "你好" }}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
			"zh-CN",
		);
		expect(screen.getByRole("button", { name: "复制消息" })).toBeInTheDocument();
		user.unmount();
		renderWithI18n(
			<TranscriptRow
				item={{ kind: "text", key: "a1", text: "答复", streaming: false, final: true }}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
			"zh-CN",
		);
		expect(screen.getByRole("button", { name: "复制回复" })).toBeInTheDocument();
	});

	test("the owner can fork a final reply, never a process text", async () => {
		const onFork = vi.fn();
		renderWithI18n(
			<TranscriptRow
				item={{ kind: "text", key: "a1", text: "the answer", streaming: false, final: true, entryId: "42" }}
				streams={new TranscriptStreams()}
				sessionActive={false}
				canFork
				onFork={onFork}
			/>,
		);
		const fork = screen.getByRole("button", { name: "Fork from here" });
		await userEvent.click(fork);
		expect(onFork).toHaveBeenCalledWith(42);
		// Copy stays beside it.
		expect(screen.getByRole("button", { name: "Copy reply" })).toBeInTheDocument();
	});

	test("a process text, a shared viewer and an ended state without an owner capability have no fork", () => {
		const streams = new TranscriptStreams();
		const { rerender } = renderWithI18n(
			<TranscriptRow
				item={{ kind: "text", key: "a1", text: "working", streaming: false, final: false, entryId: "41" }}
				streams={streams}
				sessionActive
				canFork
				onFork={() => {}}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Fork from here" })).not.toBeInTheDocument();
		rerender(
			<TranscriptRow
				item={{ kind: "text", key: "a2", text: "the answer", streaming: false, final: true, entryId: "42" }}
				streams={streams}
				sessionActive={false}
				canFork={false}
				onFork={() => {}}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Fork from here" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Copy reply" })).toBeInTheDocument();
		rerender(
			<TranscriptRow
				item={{ kind: "text", key: "a3", text: "the answer", streaming: false, final: true, entryId: "43" }}
				streams={streams}
				sessionActive={false}
				canFork
				forkPending
				onFork={() => {}}
			/>,
		);
		expect(screen.getByRole("button", { name: "Fork from here" })).toBeDisabled();
	});
});

describe("TranscriptRow tool status icon", () => {
	const toolItem = (
		result?: { text: string; isError?: boolean; details?: Json; blocks?: string[] },
		status: "pending" | "running" | "done" = "done",
		details?: Json,
	): TranscriptItem => ({
		kind: "tool",
		key: "a1/0",
		callId: "call-1",
		name: "exec",
		args: { cmd: "true" },
		status,
		output: "",
		details,
		result:
			result === undefined
				? undefined
				: {
						text: result.text,
						isError: result.isError ?? false,
						details: result.details,
						...(result.blocks === undefined ? {} : { blocks: result.blocks }),
					},
	});

	const card = () => screen.getByTestId("tool-card");
	const icon = () => screen.getByTestId("tool-status-icon");

	test("a call that has not returned spins and is labelled Running", () => {
		const { rerender } = renderRow(toolItem(undefined, "running"));
		expect(card()).toHaveAttribute("data-tool-status", "running");
		expect(icon()).toHaveAccessibleName("Running");
		expect(icon()).toHaveAttribute("title", "Running");
		expect(icon().querySelector(".animate-spin")).not.toBeNull();

		// A call still preparing and a call with no state at all are in the same not-returned state.
		rerender(<TranscriptRow item={toolItem(undefined, "pending")} streams={new TranscriptStreams()} sessionActive />);
		expect(card()).toHaveAttribute("data-tool-status", "preparing");
		expect(icon()).toHaveAccessibleName("Running");
		expect(icon().querySelector(".animate-spin")).not.toBeNull();
	});

	test("a returned call with no task failure keeps the wrench and is labelled Done", () => {
		const { rerender } = renderRow(
			toolItem({ text: '{"task_id":"t1","node":"web-1","state":"running"}', isError: false }),
		);
		expect(card()).toHaveAttribute("data-tool-status", "done");
		expect(icon()).toHaveAccessibleName("Done");
		expect(icon()).not.toHaveClass("text-danger");
		expect(icon().querySelector(".animate-spin")).toBeNull();
		rerender(
			<TranscriptRow
				item={toolItem({ text: '{"task_id":"t1","node":"web-1","state":"exited","lines":{"from":1,"to":5}}' }, "done")}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		expect(card()).toHaveAttribute("data-tool-status", "done");
	});

	test("an exited task with exit code 0 and a fully succeeded group show the wrench", () => {
		const { rerender } = renderRow(
			toolItem({ text: '{"task_id":"t1","node":"web-1","state":"exited","exit_code":0}' }),
		);
		expect(card()).toHaveAttribute("data-tool-status", "done");
		rerender(
			<TranscriptRow
				item={toolItem({
					text: '{"task_group_id":"g1","state":"finished","outcome":{"kind":"succeeded","failed":false},"nodes":[{"task_id":"a","state":"exited","exit_code":0,"outcome":{"kind":"succeeded","failed":false,"exitCode":0}},{"task_id":"b","state":"exited","exit_code":0,"outcome":{"kind":"succeeded","failed":false,"exitCode":0}}]}',
				})}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		expect(card()).toHaveAttribute("data-tool-status", "done");
		expect(icon()).toHaveAccessibleName("Done");
	});

	test("a failed task marks the card failed and names the reason on the icon", () => {
		renderRow(
			toolItem({
				text: '{"task_id":"t1","state":"errored","outcome":{"kind":"error","failed":true,"errorCode":"exec_failed"}}',
			}),
		);
		expect(card()).toHaveAttribute("data-tool-status", "failed");
		expect(icon()).toHaveAccessibleName("exec_failed");
		expect(icon()).toHaveClass("text-danger");
	});

	test("a non-zero exit code and a cancelled task use their specific labels", () => {
		const { rerender } = renderRow(
			toolItem({
				text: '{"task_id":"t1","state":"exited","exit_code":2,"outcome":{"kind":"exit","failed":true,"exitCode":2}}',
			}),
		);
		expect(card()).toHaveAttribute("data-tool-status", "failed");
		expect(icon()).toHaveAccessibleName("Exit code 2");
		expect(screen.queryByTestId("tool-failure")).toBeNull();
		rerender(
			<TranscriptRow
				item={toolItem({
					text: '{"task_id":"t1","state":"exited","exit_code":0,"cancelled":true,"outcome":{"kind":"cancelled","failed":false}}',
				})}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		expect(icon()).toHaveAccessibleName("Cancelled");
		// A cancellation is not a failure: the wrench stays muted and the card is done.
		expect(card()).toHaveAttribute("data-tool-status", "done");
		expect(icon()).not.toHaveClass("text-danger");
	});

	test("a group with one failed member is partly failed", () => {
		renderRow(
			toolItem({
				text: '{"task_group_id":"g1","state":"finished","outcome":{"kind":"error","failed":true,"errorCode":null,"errorMessage":null},"nodes":[{"task_id":"a","state":"exited","exit_code":0,"outcome":{"kind":"succeeded","failed":false,"exitCode":0}},{"task_id":"b","state":"exited","exit_code":1,"outcome":{"kind":"exit","failed":true,"exitCode":1}}]}',
			}),
		);
		expect(card()).toHaveAttribute("data-tool-status", "failed");
		expect(icon()).toHaveAccessibleName("Partly failed");
		expect(screen.getByTestId("tool-toggle")).not.toHaveTextContent("Partly failed");
	});

	test("a returned text result is judged from its details without a JSON result", () => {
		renderRow(
			toolItem({
				text: "web-1 · exit 2",
				isError: true,
				details: {
					task_id: "t1",
					node: "web-1",
					state: "exited",
					exit_code: 2,
					outcome: { kind: "exit", failed: true, exitCode: 2 },
				},
			}),
		);
		expect(card()).toHaveAttribute("data-tool-status", "failed");
		expect(icon()).toHaveAccessibleName("Exit code 2");
		expect(icon()).toHaveClass("text-danger");
	});

	test("a details group with a failed member is partly failed", () => {
		renderRow(
			toolItem({
				text: "task group g1 · 2 nodes · 1 succeeded, 1 failed",
				isError: false,
				details: {
					task_group_id: "g1",
					state: "finished",
					outcome: { kind: "error", failed: true, errorCode: null, errorMessage: null },
					nodes: [
						{
							task_id: "a",
							node: "web-1",
							state: "exited",
							exit_code: 0,
							outcome: { kind: "succeeded", failed: false, exitCode: 0 },
						},
						{
							task_id: "b",
							node: "web-2",
							state: "exited",
							exit_code: 1,
							outcome: { kind: "exit", failed: true, exitCode: 1 },
						},
					],
				},
			}),
		);
		expect(card()).toHaveAttribute("data-tool-status", "failed");
		expect(icon()).toHaveAccessibleName("Partly failed");
	});

	test("a tool error result is a failed wrench, labelled Failed", () => {
		renderRow(toolItem({ text: "boom", isError: true }));
		expect(card()).toHaveAttribute("data-tool-status", "failed");
		expect(icon()).toHaveAccessibleName("Failed");
		expect(icon()).toHaveClass("text-danger");
	});
});

function testOutcome(task: TaskView): TaskView["outcome"] {
	if (!["exited", "errored", "rejected", "cancelled", "expired", "unknown", "denied"].includes(task.state)) return null;
	if (task.state === "cancelled") return { kind: "cancelled", failed: false };
	if (task.state === "expired") return { kind: "expired", failed: false };
	if (task.timedOut) return { kind: "timed_out", failed: true };
	if (task.signal !== null) return { kind: "signal", failed: true, signal: task.signal };
	if (task.state === "rejected") return { kind: "rejected", failed: true };
	if (task.state === "denied") return { kind: "denied", failed: true };
	if (task.errorCode !== null)
		return { kind: "error", failed: true, errorCode: task.errorCode, errorMessage: task.errorMessage };
	if (task.state === "unknown") return { kind: "unknown", failed: true };
	if (task.exitCode !== null) {
		if (task.exitCode === 0) {
			return task.kind === "exec"
				? { kind: "succeeded", failed: false, exitCode: 0 }
				: { kind: "succeeded", failed: false };
		}
		return { kind: "exit", failed: true, exitCode: task.exitCode };
	}
	return { kind: "unknown", failed: true };
}

function testGroupOutcome(group: TaskGroupView): TaskGroupView["outcome"] {
	if (!["finished", "interrupted", "rejected", "cancelled"].includes(group.state)) return null;
	if (group.state === "cancelled") return { kind: "cancelled", failed: false };
	if (group.state === "rejected") return { kind: "rejected", failed: true };
	if (group.state === "interrupted")
		return { kind: "error", failed: true, errorCode: "interrupted", errorMessage: null };
	const failed = group.tasks.some((task) => task.outcome?.failed === true);
	if (failed) return { kind: "error", failed: true, errorCode: null, errorMessage: null };
	if (group.tasks.some((task) => task.outcome?.kind === "expired")) return { kind: "expired", failed: false };
	return { kind: "succeeded", failed: false };
}

const baseTask = (overrides: Partial<TaskView> = {}): TaskView => {
	const view = {
		id: "t1",
		nodeId: "n1",
		kind: "exec",
		summary: "true",
		action: { type: "exec", command: "true" },
		source: { type: "session", sessionId: "s1", title: "s1" },
		outcome: null,
		operation: null,
		actorType: "session",
		actorId: "s1",
		onBehalfOfUserId: "u1",
		state: "exited",
		exitCode: 0,
		signal: null,
		timedOut: false,
		errorCode: null,
		errorMessage: null,
		outputBytes: 0,
		outputHead: "",
		outputTail: "",
		outputTailLines: 0,
		outputLines: null,
		notice: null,
		outputFile: null,
		outputMode: "status",
		privileged: false,
		result: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
		phase: "awaiting_user",
		...overrides,
	} as TaskView;
	view.outcome = overrides.outcome ?? testOutcome(view);
	return view;
};

const baseGroup = (overrides: Partial<TaskGroupView> = {}): TaskGroupView => {
	const view = {
		id: "g1",
		state: "finished",
		targets: ["n1"],
		nodeIds: ["n1"],
		parallel: 1,
		failFast: false,
		outputMode: "status",
		privileged: false,
		skipped: [],
		tasks: [baseTask()],
		createdAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
		phase: "awaiting_user",
		...overrides,
	} as TaskGroupView;
	view.tasks = groupTasksOutcome(view.tasks);
	view.outcome = overrides.outcome ?? testGroupOutcome(view);
	return view;
};

function groupTasksOutcome(tasks: TaskView[]): TaskView[] {
	return tasks.map((task) => (task.outcome === null ? { ...task, outcome: testOutcome(task) } : task));
}

describe("callStillOpen", () => {
	test("a call stays open while the session runs and its task or group is open", () => {
		expect(callStillOpen({ sessionActive: true, taskState: "running", taskGroupState: undefined })).toBe(true);
		expect(callStillOpen({ sessionActive: true, taskState: "awaiting_approval", taskGroupState: undefined })).toBe(
			true,
		);
		expect(callStillOpen({ sessionActive: true, taskState: undefined, taskGroupState: "running" })).toBe(true);
		expect(callStillOpen({ sessionActive: true, taskState: undefined, taskGroupState: "awaiting_authorization" })).toBe(
			true,
		);
		// A call whose first status has not arrived yet is still open.
		expect(callStillOpen({ sessionActive: true, taskState: undefined, taskGroupState: undefined })).toBe(true);
	});

	test("an idle session stops the wait, even for a task or group that is still open", () => {
		expect(callStillOpen({ sessionActive: false, taskState: undefined, taskGroupState: undefined })).toBe(false);
		expect(callStillOpen({ sessionActive: false, taskState: "running", taskGroupState: undefined })).toBe(false);
		expect(callStillOpen({ sessionActive: false, taskState: undefined, taskGroupState: "awaiting_approval" })).toBe(
			false,
		);
	});

	test("a task in a terminal state stops the wait", () => {
		for (const state of ["exited", "errored", "denied", "rejected", "cancelled", "expired", "unknown"]) {
			expect(callStillOpen({ sessionActive: true, taskState: state, taskGroupState: undefined }), state).toBe(false);
		}
	});

	test("a group that finished, was interrupted, rejected or cancelled stops the wait", () => {
		for (const state of ["finished", "interrupted", "rejected", "cancelled"]) {
			expect(callStillOpen({ sessionActive: true, taskState: undefined, taskGroupState: state }), state).toBe(false);
		}
	});
});

describe("a tool card whose call cannot return", () => {
	const unreturned = (details?: Json): TranscriptItem => ({
		kind: "tool",
		key: "a1/0",
		callId: "call-1",
		name: "exec",
		args: { cmd: "true" },
		status: "running",
		output: "",
		details,
		result: undefined,
	});
	const card = () => screen.getByTestId("tool-card");
	const icon = () => screen.getByTestId("tool-status-icon");

	test("an idle session turns the spinner into the wrench and says No result", () => {
		renderRow(unreturned(), new TranscriptStreams(), testQueryClient(), false);
		expect(icon().querySelector(".animate-spin")).toBeNull();
		expect(icon()).toHaveAccessibleName("No result");
		expect(icon()).not.toHaveClass("text-danger");
		expect(card()).toHaveAttribute("data-tool-status", "empty");
	});

	test("a task that ended stops the spinner and names its outcome", () => {
		const client = testQueryClient();
		client.setQueryData(taskKeys.detail("t1"), baseTask());
		renderRow(unreturned({ task_id: "t1", state: "running" }), new TranscriptStreams(), client);
		expect(icon().querySelector(".animate-spin")).toBeNull();
		expect(icon()).toHaveAccessibleName("Exit code 0");
		expect(icon()).not.toHaveClass("text-danger");
		// A stopped card has no result of its own: its status stays `empty`.
		expect(card()).toHaveAttribute("data-tool-status", "empty");
	});

	test("a failed task colours the wrench and names the exit code", () => {
		const client = testQueryClient();
		client.setQueryData(taskKeys.detail("t1"), baseTask({ exitCode: 2 }));
		renderRow(unreturned({ task_id: "t1", state: "running" }), new TranscriptStreams(), client);
		expect(icon().querySelector(".animate-spin")).toBeNull();
		expect(icon()).toHaveAccessibleName("Exit code 2");
		expect(icon()).toHaveClass("text-danger");
		expect(card()).toHaveAttribute("data-tool-status", "failed");
	});

	test("a group that ended stops the spinner", () => {
		const client = testQueryClient();
		client.setQueryData(taskKeys.taskGroup("g1"), baseGroup());
		renderRow(unreturned({ task_group_id: "g1", state: "running" }), new TranscriptStreams(), client);
		expect(icon().querySelector(".animate-spin")).toBeNull();
		expect(icon()).toHaveAccessibleName("Done");
		expect(card()).toHaveAttribute("data-tool-status", "empty");
	});

	test("an interrupted group is a failed wrench", () => {
		const client = testQueryClient();
		client.setQueryData(taskKeys.taskGroup("g1"), baseGroup({ state: "interrupted" }));
		renderRow(unreturned({ task_group_id: "g1", state: "running" }), new TranscriptStreams(), client);
		expect(icon().querySelector(".animate-spin")).toBeNull();
		expect(icon()).toHaveAccessibleName("Interrupted");
		expect(icon()).toHaveClass("text-danger");
		expect(card()).toHaveAttribute("data-tool-status", "failed");
	});

	test("a task that is still running keeps the spinner while the session is active", () => {
		const client = testQueryClient();
		client.setQueryData(taskKeys.detail("t1"), baseTask({ state: "running", exitCode: null, finishedAt: null }));
		// The card long-polls an open task; the stub keeps that request pending so nothing leaves the test.
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		);
		renderRow(unreturned({ task_id: "t1", state: "running" }), new TranscriptStreams(), client);
		expect(icon().querySelector(".animate-spin")).not.toBeNull();
		expect(icon()).toHaveAccessibleName("Running");
		expect(card()).toHaveAttribute("data-tool-status", "running");
	});

	test("a 404 for the followed task stops the spinner without an error", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ error: "no such task" }), {
						status: 404,
						headers: { "content-type": "application/json" },
					}),
			),
		);
		renderRow(unreturned({ task_id: "t1", state: "running" }));
		await waitFor(() => expect(card()).toHaveAttribute("data-tool-status", "empty"));
		expect(icon().querySelector(".animate-spin")).toBeNull();
		expect(icon()).toHaveAccessibleName("No result");
		expect(icon()).not.toHaveClass("text-danger");
	});

	test("a 404 for the followed task group stops the spinner", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ error: "no such task group" }), {
						status: 404,
						headers: { "content-type": "application/json" },
					}),
			),
		);
		renderRow(unreturned({ task_group_id: "g1", state: "running" }));
		await waitFor(() => expect(card()).toHaveAttribute("data-tool-status", "empty"));
		expect(icon().querySelector(".animate-spin")).toBeNull();
		expect(icon()).toHaveAccessibleName("No result");
	});

	test("a task Auto Review is judging keeps the running look and the reviewing label", async () => {
		const client = testQueryClient();
		client.setQueryData(
			taskKeys.detail("t1"),
			baseTask({ state: "awaiting_approval", exitCode: null, finishedAt: null, phase: "reviewing" }),
		);
		await renderWithRouter(
			<TranscriptRow
				item={unreturned({
					task_id: "t1",
					state: "awaiting_approval",
					approval_url: "/approvals/tasks/t1",
				})}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
			"en",
			{ client },
		);
		expect(icon().querySelector(".animate-spin")).not.toBeNull();
		expect(icon()).toHaveAccessibleName("Running");
		expect(card()).toHaveAttribute("data-tool-status", "running");
		expect(screen.getByTestId("tool-reviewing")).toHaveTextContent("Auto Review is reviewing…");
		// The approval link is not offered before the request is the user's.
		fireEvent.click(screen.getByTestId("tool-toggle"));
		expect(screen.queryByText("Review and approve")).not.toBeInTheDocument();
	});

	test("an external call marked reviewing keeps the running look without an approval link", () => {
		renderRow(
			unreturned({
				external_call_id: "call-1",
				state: "awaiting_approval",
				phase: "reviewing",
				approval_url: "/approvals/external-calls/call-1",
			}),
		);
		expect(icon().querySelector(".animate-spin")).not.toBeNull();
		expect(icon()).toHaveAccessibleName("Running");
		expect(screen.getByTestId("tool-reviewing")).toHaveTextContent("Auto Review is reviewing…");
		fireEvent.click(screen.getByTestId("tool-toggle"));
		expect(screen.queryByText("Review and approve")).not.toBeInTheDocument();
	});

	test("the dialog links the task once Auto Review hands the request to the user", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							task: baseTask({
								state: "awaiting_approval",
								exitCode: null,
								finishedAt: null,
								phase: "awaiting_user",
							}),
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
			),
		);
		await renderWithRouter(
			<TranscriptRow
				item={unreturned({
					task_id: "t1",
					state: "awaiting_approval",
					approval_url: "/approvals/tasks/t1",
				})}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		expect(screen.queryByTestId("tool-reviewing")).not.toBeInTheDocument();
		fireEvent.click(screen.getByTestId("tool-toggle"));
		expect(screen.queryByText("Review and approve")).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Task details" })).toHaveAttribute("href", "/tasks/t1");
	});

	test("a returned card does not follow the task its details name", () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		renderRow(
			{
				kind: "tool",
				key: "a1/0",
				callId: "call-1",
				name: "exec",
				args: { cmd: "true" },
				status: "done",
				output: "",
				details: { task_id: "t1", state: "exited" },
				result: { text: '{"task_id":"t1","state":"exited","exit_code":0}', isError: false, details: undefined },
			},
			new TranscriptStreams(),
			testQueryClient(),
			// Even an idle session must not change a returned card.
			false,
		);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(icon()).toHaveAccessibleName("Done");
	});
});

describe("crh.notice lines", () => {
	const jobsNotice: TranscriptItem = {
		kind: "notice",
		key: "n1",
		notice: {
			type: "jobs",
			jobs: [
				{
					jobId: "exec-1",
					kind: "exec",
					action: { type: "exec", command: "echo hi" },
					outcome: { kind: "succeeded", failed: false },
					woke: true,
					resource: { type: "task", id: "t1" },
				},
				{
					jobId: "call-1",
					kind: "call",
					action: { type: "extension_tool", extension: "github", tool: "create_issue" },
					outcome: { kind: "error", failed: true, errorCode: null, errorMessage: "boom" },
					woke: false,
				},
			],
		},
	};

	test("renders one centered muted line per job, outside any bubble", async () => {
		const { container } = await renderWithRouter(
			<TranscriptRow item={jobsNotice} streams={new TranscriptStreams()} sessionActive />,
		);
		const lines = screen.getAllByTestId("notice-line");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toHaveTextContent("Background job finished: echo hi · Done · the agent was woken");
		expect(lines[1]).toHaveTextContent("Background job finished: github/create_issue · boom");
		expect(lines[0]?.className).toContain("text-center");
		expect(lines[0]?.className).toContain("text-muted-foreground");
		// Not a message bubble and no message actions.
		expect(screen.queryByTestId("user-message")).not.toBeInTheDocument();
		expect(container.querySelector("[data-testid=message]")).toHaveAttribute("data-kind", "notice");
		expect(screen.queryByRole("button", { name: "Copy message" })).not.toBeInTheDocument();
		// Each job links to the page its resource has; an extension call has none and stays text.
		expect(screen.getByRole("link", { name: "echo hi" })).toHaveAttribute("href", "/tasks/t1");
		expect(screen.queryByRole("link", { name: "github/create_issue" })).not.toBeInTheDocument();
	});

	test("renders a request wake as one centered muted line", async () => {
		await renderWithRouter(
			<TranscriptRow
				item={{ kind: "notice", key: "n2", notice: { type: "agent_request" } }}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		expect(screen.getByTestId("notice-line")).toHaveTextContent("A subagent request woke the agent");
		expect(screen.queryByTestId("user-message")).not.toBeInTheDocument();
	});
});

describe("the expanded dialog's links", () => {
	test("links the task from the result details", async () => {
		const { getByTestId } = await renderWithRouter(
			<TranscriptRow
				item={{
					kind: "tool",
					key: "a1/0",
					callId: "call-1",
					name: "exec",
					args: { cmd: "true" },
					status: "done",
					output: "",
					details: undefined,
					result: {
						// A text result carries no JSON the card could have read the id from.
						text: "web-1 · exit 0",
						isError: false,
						details: { task_id: "t1", node: "web-1", state: "exited" },
					},
				}}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		fireEvent.click(getByTestId("tool-toggle"));

		const link = await screen.findByRole("link", { name: "Task details" });
		expect(link).toHaveAttribute("href", "/tasks/t1");
	});

	test("shows the task, task group and subagent links the call names", async () => {
		const { getByTestId } = await renderWithRouter(
			<TranscriptRow
				item={{
					kind: "tool",
					key: "a1/0",
					callId: "call-1",
					name: "exec",
					args: { cmd: "true" },
					status: "running",
					output: "",
					details: { task_id: "t1", task_group_id: "g1", sessionId: "s1" },
					result: undefined,
				}}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		fireEvent.click(getByTestId("tool-toggle"));

		expect(await screen.findByRole("link", { name: "Task details" })).toHaveAttribute("href", "/tasks/t1");
		expect(screen.getByRole("link", { name: "Task group details" })).toHaveAttribute("href", "/task-groups/g1");
		expect(screen.getByRole("link", { name: "Subagent session" })).toHaveAttribute("href", "/sessions/s1");
		// No result means no result section.
		expect(screen.queryByText("Result")).not.toBeInTheDocument();
	});
});

describe("a returned task group", () => {
	test("links its page from the result details", async () => {
		const { getByTestId } = await renderWithRouter(
			<TranscriptRow
				item={{
					kind: "tool",
					key: "a1/0",
					callId: "call-1",
					name: "exec",
					args: { cmd: "true" },
					status: "done",
					output: "",
					details: undefined,
					result: {
						text: "task group g1 · 2 nodes · 2 succeeded, 0 failed",
						isError: false,
						details: {
							task_group_id: "g1",
							state: "finished",
							nodes: [
								{ task_id: "a", node: "web-1", state: "exited", exit_code: 0 },
								{ task_id: "b", node: "web-2", state: "exited", exit_code: 0 },
							],
						},
					},
				}}
				streams={new TranscriptStreams()}
				sessionActive
			/>,
		);
		fireEvent.click(getByTestId("tool-toggle"));

		const link = await screen.findByRole("link", { name: "Task group details" });
		expect(link).toHaveAttribute("href", "/task-groups/g1");
	});
});

describe("attachment chips and crh.user_input", () => {
	const attachment = {
		library: "user:alice",
		path: "docs/report.txt",
		name: "report.txt",
		bytes: 1234,
		mime: "text/plain",
		sha256: "ab".repeat(32),
		inlined: true,
	};

	test("reads the typed text from the first block and the attachments from data", () => {
		const state = {
			...initialState,
			entries: [
				{
					id: "1",
					kind: "crh.user_input",
					message: {
						role: "user" as const,
						content: [
							{ type: "text", text: "look at this" },
							{ type: "text", text: "The user uploaded the file report.txt ..." },
						],
					},
					data: { attachments: [attachment] },
				},
			],
		};
		const items = transcript(state);
		expect(items[0]).toMatchObject({ kind: "user", text: "look at this", attachments: [attachment] });
	});

	test("a plain pi.user entry shows its typed text, not the sent time the model reads", () => {
		const state = {
			...initialState,
			entries: [
				{
					id: "1",
					kind: "pi.user",
					message: {
						role: "user" as const,
						content: [
							{ type: "text", text: "hello" },
							{ type: "text", text: "[Sent 2026-11-19 19:30, Thursday, UTC (UTC+00:00), the server's time zone]" },
						],
					},
				},
			],
		};
		expect(transcript(state)[0]).toMatchObject({ kind: "user", text: "hello" });
		expect(transcript(state)[0]).not.toHaveProperty("attachments");
	});

	test("a wake message is a crh.notice line, never the user bubble it used to be", () => {
		const state = {
			...initialState,
			entries: [
				{
					id: "2",
					kind: "crh.notice",
					message: { role: "user" as const, content: "a background job finished" },
					data: {
						type: "jobs",
						jobs: [
							{
								jobId: "exec-1",
								kind: "exec",
								action: { type: "exec", command: "echo hi" },
								outcome: { kind: "succeeded", failed: false },
								woke: true,
								resource: { type: "task", id: "t1" },
							},
						],
					},
				},
			],
		};
		expect(transcript(state)[0]).toMatchObject({
			kind: "notice",
			notice: { type: "jobs", jobs: [{ jobId: "exec-1", woke: true }] },
		});
		expect(transcript(state)[0]?.kind).not.toBe("user");
	});

	test("a reachable attachment links to its library file", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				const body = url.includes("/stat")
					? { file: { path: attachment.path, size: attachment.bytes } }
					: { library: { id: "lib", ref: attachment.library } };
				return new Response(JSON.stringify(body), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		renderRow({ kind: "user", key: "u1", text: "", attachments: [attachment] });
		const link = await screen.findByTestId("attachment-chip-link");
		expect(link).toHaveTextContent("report.txt");
		expect(link).toHaveAttribute("href", "/api/libraries/user%3Aalice/file?path=docs%2Freport.txt");
	});

	test("an unreachable library or a missing file makes the chip inactive with the reason", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ error: "no such library" }), {
						status: 404,
						headers: { "content-type": "application/json" },
					}),
			),
		);
		renderRow({ kind: "user", key: "u1", text: "", attachments: [attachment] });
		expect(await screen.findByTestId("attachment-chip-inactive")).toBeInTheDocument();
		expect(await screen.findByTestId("attachment-chip-reason")).toHaveTextContent(
			"You don't have access to this library.",
		);
		expect(screen.queryByTestId("attachment-chip-link")).not.toBeInTheDocument();
	});

	test("an attachment with a library id links through a renamed user group's current reference", async () => {
		const renamed = { ...attachment, library: "user_group:team", libraryId: "lib-g1" };
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				const body = url.includes("/stat")
					? { file: { path: attachment.path, size: attachment.bytes } }
					: { libraries: [{ id: "lib-g1", ref: "user_group:team-renamed" }] };
				return new Response(JSON.stringify(body), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		renderRow({ kind: "user", key: "u1", text: "", attachments: [renamed] });
		const link = await screen.findByTestId("attachment-chip-link");
		expect(link).toHaveAttribute("href", "/api/libraries/user_group%3Ateam-renamed/file?path=docs%2Freport.txt");
	});

	test("an attachment whose library id is not in the viewer's libraries is inactive", async () => {
		const other = { ...attachment, library: "user_group:team", libraryId: "lib-g1" };
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ libraries: [] }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			),
		);
		renderRow({ kind: "user", key: "u1", text: "", attachments: [other] });
		expect(await screen.findByTestId("attachment-chip-inactive")).toBeInTheDocument();
		await waitFor(() =>
			expect(screen.getByTestId("attachment-chip-reason")).toHaveTextContent("You don't have access to this library."),
		);
	});

	test("attachments render above the message bubble, in order", async () => {
		const second = { ...attachment, name: "second.txt", path: "docs/second.txt" };
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				const body = url.includes("/stat")
					? { file: { path: attachment.path, size: attachment.bytes } }
					: { library: { id: "lib", ref: attachment.library } };
				return new Response(JSON.stringify(body), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		renderRow({ kind: "user", key: "u1", text: "look at this", attachments: [attachment, second] });
		const chips = await screen.findAllByTestId("attachment-chip");
		const bubble = screen.getByTestId("user-message");
		expect(chips).toHaveLength(2);
		expect(chips[0]).toHaveTextContent("report.txt");
		expect(chips[1]).toHaveTextContent("second.txt");
		for (const chip of chips) {
			expect(chip.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
		}
	});

	test("an image attachment opens the preview dialog", async () => {
		Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:attachment"), configurable: true });
		Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
		const image = { ...attachment, name: "pic.png", path: "docs/pic.png", mime: "image/png" };
		const fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("preview=1")) {
				return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), { status: 200 });
			}
			const body = url.includes("/stat")
				? { file: { path: image.path, size: image.bytes } }
				: { library: { id: "lib", ref: image.library } };
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetch);
		renderRow({ kind: "user", key: "u1", text: "", attachments: [image] });
		await userEvent.click(await screen.findByTestId("attachment-chip-preview"));
		expect(await screen.findByTestId("file-preview-image")).toHaveAttribute("src", "blob:attachment");
		await waitFor(() =>
			expect(fetch).toHaveBeenCalledWith(
				"/api/libraries/user%3Aalice/file?path=docs%2Fpic.png&preview=1",
				expect.anything(),
			),
		);
	});
});

describe("ReplyActionsRow turn usage", () => {
	const turnUsage = {
		usage: {
			input: 1_000_000,
			output: 400_000,
			cacheRead: 4_000_000,
			cacheWrite: 200_000,
			totalTokens: 5_600_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		models: [{ provider: "opencode-go", modelId: "deepseek-v4.1-flash" }],
	};
	const item = {
		kind: "text" as const,
		key: "a1",
		text: "done",
		streaming: false,
		final: true,
		entryId: "1",
		turnUsage,
	};

	test("shows the turn's summed usage beside the reply actions", () => {
		renderWithI18n(<ReplyActionsRow item={item} />, "en");
		const badge = screen.getByTestId("turn-usage");
		expect(badge).toHaveTextContent("5.6M");
		const title = badge.getAttribute("title") ?? "";
		expect(title).toContain("opencode-go / deepseek-v4.1-flash");
		expect(title).toContain("Input: 1M");
		expect(title).toContain("Cache: 4M (77%)");
		expect(title).toContain("Cache write: 200K");
		expect(title).toContain("Output: 400K");
	});

	test("has no badge when the usage is absent", () => {
		renderWithI18n(<ReplyActionsRow item={{ ...item, turnUsage: undefined }} />, "en");
		expect(screen.queryByTestId("turn-usage")).toBeNull();
	});
});
