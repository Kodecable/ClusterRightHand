import type { Conversation } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeHost } from "../src/agent/runtime-core.ts";
import { abortWithDeadline } from "../src/agent/runtime-host/stop-deadline.ts";
import { captureAppLogs } from "./helpers/logging.ts";

function fakeHost(live: unknown): RuntimeHost {
	return {
		options: { stopIdleDeadlineMs: 20 },
		context: {},
		harness: () => ({ snapshot: async () => live }),
	} as unknown as RuntimeHost;
}

function fakeConversation(abort: () => Promise<void>): Conversation {
	return { id: 7, abort } as unknown as Conversation;
}

describe("abortWithDeadline", () => {
	afterEach(() => vi.restoreAllMocks());

	it("resolves without a late wait when the conversation goes idle in time", async () => {
		const logs = captureAppLogs();
		try {
			const host = fakeHost(undefined);
			expect(
				await abortWithDeadline(
					host,
					"s1",
					fakeConversation(async () => {}),
				),
			).toEqual({});
			expect(logs.lines()).toEqual([]);
		} finally {
			logs.restore();
		}
	});

	it("warns with the running tool calls and returns the wait still in flight past the deadline", async () => {
		const logs = captureAppLogs();
		try {
			let idle!: () => void;
			const stuck = new Promise<void>((resolve) => {
				idle = resolve;
			});
			const host = fakeHost({
				run: { taskId: 1, inputs: [], turns: 1 },
				tools: [
					{ callId: "call-1", name: "pty_watch", status: "running" },
					{ callId: "call-2", name: "exec", status: "done" },
				],
			});
			const startedAt = Date.now();
			const { late } = await abortWithDeadline(
				host,
				"s1",
				fakeConversation(() => stuck),
			);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
			expect(late).toBeInstanceOf(Promise);
			expect(logs.lines()).toHaveLength(1);
			const message = logs.lines()[0] ?? "";
			expect(message).toContain("session 's1' did not stop within 20 ms");
			expect(message).toContain("pty_watch (call-1, running)");
			expect(message).not.toContain("exec");
			idle();
			await late;
			expect(logs.lines().some((l) => l.includes("went idle"))).toBe(true);
		} finally {
			logs.restore();
		}
	});

	it("rethrows an abort that fails before the deadline", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const host = fakeHost(undefined);
		await expect(
			abortWithDeadline(
				host,
				"s1",
				fakeConversation(async () => {
					throw new Error("boom");
				}),
			),
		).rejects.toThrow("boom");
	});
});
