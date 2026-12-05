import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { renderWithI18n } from "@/test/render";
import { PendingRow } from "./pending-row";

const item = { submissionId: "7", clientId: "req-1", text: "roll it back", attachmentCount: 0 };

describe("PendingRow", () => {
	test("shows the message waiting for the step, with an action that places it now", () => {
		const onInsert = vi.fn();
		renderWithI18n(<PendingRow item={item} canInsert inserting={false} onInsert={onInsert} />);
		expect(screen.getByText("roll it back")).toBeInTheDocument();
		expect(screen.getByText("Waiting to send after this step")).toBeInTheDocument();
		fireEvent.click(screen.getByTestId("insert-now"));
		expect(onInsert).toHaveBeenCalledWith("7");
	});

	test("hides the action while a decision holds the composer", () => {
		renderWithI18n(<PendingRow item={item} canInsert={false} inserting={false} onInsert={() => {}} />);
		expect(screen.getByText("roll it back")).toBeInTheDocument();
		expect(screen.queryByTestId("insert-now")).not.toBeInTheDocument();
	});

	test("disables the action while a placement is in flight", () => {
		renderWithI18n(<PendingRow item={item} canInsert inserting onInsert={() => {}} />);
		expect(screen.getByTestId("insert-now")).toBeDisabled();
	});
});
