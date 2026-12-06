import type { AvailableModel } from "@crh/api";
import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { activateLocale, renderWithI18n } from "@/test/render";
import { ScheduleForm, scheduleFormStateOf } from "./schedule-form";
import { type ParsedSchedule, rulePresetNoteText } from "./scheduleForm";

const MODELS: AvailableModel[] = [
	{
		provider: "faux",
		providerName: "faux",
		modelId: "faux-1",
		name: "Faux One",
		contextWindow: 128_000,
		thinkingLevels: ["off", "high"],
		input: ["text"],
	},
	{
		provider: "faux",
		providerName: "faux",
		modelId: "faux-2",
		name: "Faux Plain",
		contextWindow: 128_000,
		thinkingLevels: ["off"],
		input: ["text"],
	},
];

const ACCOUNTS = {
	accounts: [
		{
			id: "acc-1",
			channelId: "channel-1",
			channelName: "telegram-main",
			platform: "telegram",
			platformUserId: "42",
			displayName: "Alice",
			linkedAt: "2026-01-01T00:00:00.000Z",
			isDefault: false,
		},
	],
	channels: [],
};

function mockFetch(): { calls: { body: unknown; url: string }[] } {
	const calls: { body: unknown; url: string }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, body });
			const json = url.startsWith("/api/schedules/preview")
				? { times: ["2026-02-01T09:00:00.000Z", "2026-02-02T09:00:00.000Z"] }
				: url.startsWith("/api/channel-accounts")
					? ACCOUNTS
					: {};
			return new Response(JSON.stringify(json), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}),
	);
	return { calls };
}

function renderForm(onSubmit: (input: ParsedSchedule) => void) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return renderWithI18n(
		<QueryClientProvider client={client}>
			<ScheduleForm
				initial={{ ...scheduleFormStateOf(), prompt: "Run the check", model: MODELS[0] }}
				models={MODELS}
				submitLabel="Save schedule"
				onSubmit={onSubmit}
			/>
		</QueryClientProvider>,
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("ScheduleForm", () => {
	test("asks the server for the next fire times of the cron and timezone", async () => {
		const { calls } = mockFetch();
		renderForm(vi.fn());
		await waitFor(() => expect(calls.some((call) => call.url.startsWith("/api/schedules/preview"))).toBe(true));
		const preview = calls.find((call) => call.url.startsWith("/api/schedules/preview"));
		expect(preview?.body).toEqual({
			cron: "0 9 * * *",
			timezone: scheduleFormStateOf().timezone,
			count: 5,
		});
		// The preview's times are rendered as one sortable line each.
		await screen.findByText("Expected to fire at:");
		const times = screen.getAllByTestId("schedule-preview-time");
		expect(times).toHaveLength(2);
		for (const time of times) {
			expect(time).toHaveTextContent(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
		}
		expect(screen.getByText("……")).toBeInTheDocument();
	});

	test("sends the selected thinking level and resets it when the model changes", async () => {
		mockFetch();
		const onSubmit = vi.fn();
		renderForm(onSubmit);
		const user = userEvent.setup();
		const thinking = screen.getByLabelText("Thinking level");
		expect(thinking).toHaveTextContent("high");
		await user.click(thinking);
		await user.click(await screen.findByRole("option", { name: "off" }));
		await waitFor(() => expect(screen.getByLabelText("Thinking level")).toHaveTextContent("off"));
		await user.type(screen.getByLabelText("Name"), "Nightly check");
		await user.click(screen.getByRole("button", { name: "Save schedule" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		expect(onSubmit.mock.calls[0]?.[0]?.model).toEqual({
			provider: "faux",
			modelId: "faux-1",
			thinkingLevel: "off",
		});

		// The plain model only offers off, which is sent explicitly.
		await user.click(screen.getByLabelText("Model"));
		await user.click(await screen.findByRole("option", { name: "Faux Plain" }));
		await waitFor(() => expect(screen.getByLabelText("Thinking level")).toHaveTextContent("off"));
		await user.click(screen.getByRole("button", { name: "Save schedule" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
		expect(onSubmit.mock.calls[1]?.[0]?.model).toEqual({ provider: "faux", modelId: "faux-2", thinkingLevel: "off" });
	});

	test("warns for Ask and Yolo, and says nothing for Auto Review", () => {
		activateLocale("en");
		expect(rulePresetNoteText(i18n, "ask")).toMatch(/pause the schedule/);
		expect(rulePresetNoteText(i18n, "auto_review")).toBeNull();
		expect(rulePresetNoteText(i18n, "yolo")).toMatch(/without asking or checking/);
	});

	test("offers the linked accounts, disables Send for None and submits the report setting", async () => {
		mockFetch();
		const onSubmit = vi.fn();
		renderForm(onSubmit);
		const user = userEvent.setup();
		await user.type(screen.getByLabelText("Name"), "Nightly");
		const send = screen.getByLabelText("Send timing");
		expect(send).toBeDisabled();

		await screen.findByLabelText("Report to");
		await waitFor(() => expect(screen.getByLabelText("Report to")).not.toBeDisabled());
		await user.click(screen.getByLabelText("Report to"));
		await user.click(await screen.findByRole("option", { name: "Alice (telegram-main)" }));
		await waitFor(() => expect(screen.getByLabelText("Send timing")).not.toBeDisabled());
		await user.click(screen.getByLabelText("Send timing"));
		await user.click(await screen.findByRole("option", { name: "Only on failure" }));
		await user.click(screen.getByRole("button", { name: "Save schedule" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		expect(onSubmit.mock.calls[0]?.[0]?.report).toEqual({ accountId: "acc-1", on: "failure" });

		// Choosing None clears the target and disables the timing picker again.
		await user.click(screen.getByLabelText("Report to"));
		await user.click(await screen.findByRole("option", { name: "None" }));
		await waitFor(() => expect(screen.getByLabelText("Send timing")).toBeDisabled());
		await user.click(screen.getByRole("button", { name: "Save schedule" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
		expect(onSubmit.mock.calls[1]?.[0]?.report).toBeNull();
	});

	test("shows translated validation codes and does not submit", async () => {
		mockFetch();
		const onSubmit = vi.fn();
		renderForm(onSubmit);
		const user = userEvent.setup();

		const cron = screen.getByLabelText("Cron");
		await user.clear(cron);
		await user.type(cron, "0 0 * * * *");
		const name = screen.getByLabelText("Name");
		await user.clear(name);

		await user.click(screen.getByRole("button", { name: "Save schedule" }));
		await screen.findByText("A name is required.");
		await screen.findByText("A cron expression has exactly five fields.");
		expect(onSubmit).not.toHaveBeenCalled();

		await user.type(name, "Nightly");
		await user.clear(cron);
		await user.type(cron, "0 9 * * *");
		await user.click(screen.getByRole("button", { name: "Save schedule" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ name: "Nightly", cron: "0 9 * * *" });
	});
});
