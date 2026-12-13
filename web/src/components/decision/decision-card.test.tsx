import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { copyText } from "@/lib/clipboard";
import { renderWithRouter } from "@/test/render";
import { DecisionCard } from "./decision";

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));

beforeEach(() => {
	vi.mocked(copyText).mockClear();
});

/** The DOM order of two elements: true when `left` precedes `right`. */
function precedes(left: Element, right: Element): boolean {
	return (left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

describe("DecisionCard", () => {
	test("renders every slot in the chat card's order", async () => {
		await renderWithRouter(
			<DecisionCard
				title="Your approval is needed"
				privileged
				meta={<span>Nodes: worker-01</span>}
				metaText="Nodes: worker-01"
				risk="medium"
				reason="touches a system file"
				detail="systemctl restart nginx"
				count={<span>1 of 2</span>}
				details={<a href="/tasks/task-1">Task details</a>}
				kind="approval"
				variant="page"
			>
				<div>the tabs</div>
			</DecisionCard>,
		);
		const card = screen.getByRole("region", { name: "Your approval is needed" });
		expect(card).toHaveAttribute("data-kind", "approval");
		expect(card).toHaveAttribute("data-variant", "page");
		expect(within(card).getByText("Privileged")).toBeInTheDocument();
		expect(within(card).getByText("1 of 2")).toBeInTheDocument();
		expect(within(card).getByRole("link", { name: "Task details" })).toHaveAttribute("href", "/tasks/task-1");

		const title = within(card).getByRole("heading", { name: "Your approval is needed" });
		const meta = within(card).getByTestId("decision-meta");
		const risk = within(card).getByTestId("decision-risk");
		const detail = within(card).getByTestId("decision-detail");
		const tabs = within(card).getByText("the tabs");
		expect(meta).toHaveAttribute("title", "Nodes: worker-01");
		expect(risk).toHaveTextContent("Medium risk");
		expect(within(risk).getByText("Medium risk").closest("[data-tone]")).toHaveAttribute("data-tone", "warn");
		expect(within(card).getByTestId("decision-reason")).toHaveTextContent("touches a system file");
		expect(within(card).getByTestId("decision-reason")).not.toHaveAttribute("title");
		expect(detail).toHaveTextContent("systemctl restart nginx");
		expect(detail).toHaveAttribute("title", "systemctl restart nginx");
		const copyButton = within(card).getByRole("button", { name: "Copy" });
		// Icon-only copy button beside the detail command.
		expect(copyButton).toHaveTextContent("");
		fireEvent.click(copyButton);
		expect(copyText).toHaveBeenCalledWith("systemctl restart nginx");
		expect(precedes(title, meta)).toBe(true);
		expect(precedes(meta, risk)).toBe(true);
		expect(precedes(risk, detail)).toBe(true);
		expect(precedes(detail, tabs)).toBe(true);
		// The divider sits between the summary and the tabs, with room on both sides.
		const tabsRegion = tabs.closest("[data-slot=decision-tabs]");
		expect(tabsRegion).toHaveClass("border-t", "pt-3");
		expect(card).toHaveClass("gap-3");
	});

	test("every slot except the title and children is optional", async () => {
		await renderWithRouter(
			<DecisionCard title="Token quota used up">
				<div>Add tokens</div>
			</DecisionCard>,
		);
		const card = screen.getByRole("region", { name: "Token quota used up" });
		expect(card).toHaveAttribute("data-variant", "inline");
		expect(within(card).queryByText("Privileged")).not.toBeInTheDocument();
		expect(within(card).queryByTestId("decision-meta")).not.toBeInTheDocument();
		expect(within(card).queryByTestId("decision-risk")).not.toBeInTheDocument();
		expect(within(card).queryByTestId("decision-reason")).not.toBeInTheDocument();
		expect(within(card).queryByTestId("decision-detail")).not.toBeInTheDocument();
	});

	test("a low risk stays neutral and a high risk is dangerous", async () => {
		const { unmount } = await renderWithRouter(
			<DecisionCard title="Low" risk="low" reason="a read">
				<div />
			</DecisionCard>,
		);
		expect(screen.getByTestId("decision-risk").textContent).toBe("Low risk");
		expect(screen.getByText("Low risk").closest("[data-tone]")).toHaveAttribute("data-tone", "muted");
		unmount();
		await renderWithRouter(
			<DecisionCard title="High" risk="high">
				<div />
			</DecisionCard>,
		);
		expect(screen.getByText("High risk").closest("[data-tone]")).toHaveAttribute("data-tone", "danger");
	});

	test("shows the full review reason in a tooltip on hover without adding a tooltip to the detail bar", async () => {
		const user = userEvent.setup();
		const fullReason =
			"Restarts the production nginx service on worker-01 without an explicit user instruction authorizing a service restart.";
		await renderWithRouter(
			<DecisionCard
				title="Your approval is needed"
				risk="medium"
				reason={fullReason}
				detail="systemctl restart nginx"
				kind="approval"
			>
				<div />
			</DecisionCard>,
		);
		await user.hover(screen.getByTestId("decision-detail"));
		expect(document.querySelector("[data-slot=tooltip-content]")).toBeNull();

		const reasonEl = screen.getByTestId("decision-reason");
		await user.hover(reasonEl);
		await waitFor(() => {
			expect(document.querySelector("[data-slot=tooltip-content]")).toHaveTextContent(fullReason);
		});
	});

	test("copies detailCopyText when provided and hides the copy button on quota cards", async () => {
		const { unmount } = await renderWithRouter(
			<DecisionCard
				title="Your approval is needed"
				detail="echo first echo second"
				detailCopyText={"echo first\necho second"}
				kind="approval"
			>
				<div />
			</DecisionCard>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		expect(copyText).toHaveBeenCalledWith("echo first\necho second");
		unmount();

		await renderWithRouter(
			<DecisionCard title="Token quota used up" detail="Used up, over by 300" kind="quota">
				<div />
			</DecisionCard>,
		);
		expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
	});
});
