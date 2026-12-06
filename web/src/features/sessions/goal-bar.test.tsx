import type { SessionGoal } from "@crh/api";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { renderWithI18n } from "@/test/render";
import { GoalSide } from "./goal-bar";

const goal: SessionGoal = {
	id: "goal-1",
	objective: "Verify restore",
	revision: 1,
	state: "working",
	reason: null,
	reasonCode: null,
	rounds: 2,
	roundLimit: 16,
	armed: true,
};

afterEach(() => vi.unstubAllGlobals());

test("pauses the displayed goal through the server and waits for the confirmed state", async () => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ goal: null }));
	vi.stubGlobal("fetch", fetch);
	const view = renderWithI18n(
		<GoalSide sessionId="s1" goal={goal} isOwner isMobile={false} open onOpenChange={vi.fn()} />,
	);
	fireEvent.click(screen.getByRole("button", { name: "Pause goal" }));
	await waitFor(() =>
		expect(fetch).toHaveBeenCalledWith(
			"/api/sessions/s1/goal",
			expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "pause", goalId: "goal-1" }) }),
		),
	);
	expect(screen.getByTestId("goal-bar")).toHaveTextContent("Goal in progress");
	view.rerender(
		<GoalSide
			sessionId="s1"
			goal={{
				...goal,
				state: "blocked",
				armed: false,
				reasonCode: "user_paused",
				reason: "Paused by the user.",
			}}
			isOwner
			isMobile={false}
			open
			onOpenChange={vi.fn()}
		/>,
	);
	expect(screen.getByTestId("goal-bar")).toHaveTextContent("Goal paused");
	expect(screen.queryByRole("button", { name: "Pause goal" })).toBeNull();
	expect(screen.getByText("Send a new message to continue this goal.")).toBeInTheDocument();
});
