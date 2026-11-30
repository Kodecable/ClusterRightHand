import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ShellChromeProvider } from "@/lib/shell-chrome";
import { renderWithI18n } from "@/test/render";
import { SessionToolsButton } from "./button";
import { SessionToolsProvider, useSessionToolsRequired } from "./context";
import SessionToolsDock from "./dock";

// The file view and the node picker bring their own data layer; what this test is about is the dock around
// them, so both are replaced by stand-ins.
vi.mock("./files-tab", () => ({
	FilesTab: ({ nodeId }: { nodeId: string }) => <div data-testid="files-tab">{nodeId}</div>,
}));
vi.mock("@/components/entity-picker", () => ({
	EntityPicker: ({ onChange }: { onChange: (id: string | null) => void }) => (
		<button type="button" data-testid="pick-node" onClick={() => onChange("node-1")}>
			pick
		</button>
	),
}));
vi.mock("@/features/nodes/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/nodes/api")>()),
	useNodeNames: () => new Map([["node-1", "worker-01"]]),
}));

const foldNavigation = vi.fn();

function Opener() {
	const tools = useSessionToolsRequired();
	return (
		<button type="button" data-testid="open-tools" onClick={tools.toggle}>
			open
		</button>
	);
}

function renderDock(areaWidth = 1400) {
	return renderWithI18n(
		<ShellChromeProvider value={{ foldNavigation }}>
			<SessionToolsProvider areaWidth={areaWidth}>
				<Opener />
				<SessionToolsDock />
			</SessionToolsProvider>
		</ShellChromeProvider>,
	);
}

beforeEach(() => {
	foldNavigation.mockReset();
});

describe("session tools dock", () => {
	test("shows the launcher when opened and folds the navigation while it is open", async () => {
		renderDock();
		await userEvent.click(screen.getByTestId("open-tools"));
		expect(screen.getByTestId("session-tools-launcher")).toBeVisible();
		expect(screen.getByTestId("session-tools-splitter")).toBeVisible();
		await waitFor(() => expect(foldNavigation).toHaveBeenLastCalledWith(true));
	});

	test("opens a node's files in a tab beside the launcher it replaces", async () => {
		renderDock();
		await userEvent.click(screen.getByTestId("open-tools"));
		await userEvent.click(screen.getByTestId("session-tools-launcher-files"));
		const dialog = await screen.findByTestId("node-files-dialog");
		await userEvent.click(within(dialog).getByTestId("pick-node"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Open" }));

		expect(await screen.findByTestId("files-tab")).toHaveTextContent("node-1");
		// The launcher is a view, not a tab: the strip carries only the node's files tab.
		expect(screen.getByTestId("session-tools-tab-files:node-1")).toHaveTextContent("worker-01");
		expect(screen.getByTestId("session-tools-tab-files:node-1")).toHaveAttribute("aria-selected", "true");
	});

	test("collapsing hides the column but keeps its tabs mounted, and unfolds the navigation", async () => {
		renderDock();
		await userEvent.click(screen.getByTestId("open-tools"));
		await userEvent.click(screen.getByTestId("session-tools-launcher-files"));
		const dialog = await screen.findByTestId("node-files-dialog");
		await userEvent.click(within(dialog).getByTestId("pick-node"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Open" }));
		expect(await screen.findByTestId("files-tab")).toBeVisible();

		// Collapsing is the session header's toggle; the dock's strip has no close control of its own.
		await userEvent.click(screen.getByTestId("open-tools"));
		// Still in the document: a running terminal keeps its attachment while the dock is collapsed. (The
		// `hidden` class only hides it with a stylesheet, which this environment does not load.)
		expect(screen.getByTestId("session-tools-dock")).toHaveAttribute("data-open", "false");
		expect(screen.getByTestId("files-tab")).toBeInTheDocument();
		expect(screen.queryByTestId("session-tools-splitter")).not.toBeInTheDocument();
		await waitFor(() => expect(foldNavigation).toHaveBeenLastCalledWith(false));
	});

	test("reopening returns to the tab that was open", async () => {
		renderDock();
		await userEvent.click(screen.getByTestId("open-tools"));
		await userEvent.click(screen.getByTestId("session-tools-launcher-files"));
		const dialog = await screen.findByTestId("node-files-dialog");
		await userEvent.click(within(dialog).getByTestId("pick-node"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Open" }));
		await userEvent.click(screen.getByTestId("open-tools"));
		await userEvent.click(screen.getByTestId("open-tools"));
		expect(screen.getByTestId("session-tools-dock")).toHaveAttribute("data-open", "true");
		expect(screen.getByTestId("files-tab")).toBeVisible();
	});

	test("the splitter resizes with the keyboard and clamps at the dock's minimum", async () => {
		renderDock();
		await userEvent.click(screen.getByTestId("open-tools"));
		const splitter = screen.getByTestId("session-tools-splitter");
		// 360 px, 1400 px of row: 344 px of room for the dock.
		expect(splitter).toHaveAttribute("aria-valuenow", "360");
		splitter.focus();
		await userEvent.keyboard("{ArrowLeft}");
		expect(splitter).toHaveAttribute("aria-valuenow", "376");
		await userEvent.keyboard("{ArrowRight}{ArrowRight}");
		expect(splitter).toHaveAttribute("aria-valuenow", "344");
		await userEvent.keyboard("{Home}");
		expect(splitter).toHaveAttribute("aria-valuenow", "320");
		// The room the 1400 px row leaves the dock: 1400 - 288 (list) - 420 (session minimum).
		await userEvent.keyboard("{End}");
		expect(splitter).toHaveAttribute("aria-valuenow", "692");
	});

	test("the close button on a tab brings the launcher back", async () => {
		renderDock();
		await userEvent.click(screen.getByTestId("open-tools"));
		await userEvent.click(screen.getByTestId("session-tools-launcher-files"));
		const dialog = await screen.findByTestId("node-files-dialog");
		await userEvent.click(within(dialog).getByTestId("pick-node"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Open" }));
		await userEvent.click(await screen.findByTestId("session-tools-tab-close-files:node-1"));
		expect(screen.queryByTestId("files-tab")).not.toBeInTheDocument();
		expect(screen.getByTestId("session-tools-launcher")).toBeVisible();
	});

	test("the header button renders nothing outside the sessions layout", () => {
		renderWithI18n(<SessionToolsButton />);
		expect(screen.queryByTestId("session-tools-toggle")).not.toBeInTheDocument();
	});
});
