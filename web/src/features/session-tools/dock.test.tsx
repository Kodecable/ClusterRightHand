import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ShellChromeProvider } from "@/lib/shell-chrome";
import { renderWithI18n } from "@/test/render";
import { SessionToolsButton } from "./button";
import { SessionToolsProvider, SessionToolsRoom, useSessionToolsRequired } from "./context";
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

function renderDock(areaWidth = 1400, sessionId = "session-1") {
	return renderWithI18n(
		<ShellChromeProvider value={{ foldNavigation }}>
			<SessionToolsProvider>
				<SessionToolsRoom areaWidth={areaWidth} sessionId={sessionId}>
					<Opener />
					<SessionToolsDock />
				</SessionToolsRoom>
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
		const dialog = await screen.findByTestId("files-dialog");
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
		const dialog = await screen.findByTestId("files-dialog");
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
		const dialog = await screen.findByTestId("files-dialog");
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
		const dialog = await screen.findByTestId("files-dialog");
		await userEvent.click(within(dialog).getByTestId("pick-node"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Open" }));
		await userEvent.click(await screen.findByTestId("session-tools-tab-close-files:node-1"));
		expect(screen.queryByTestId("files-tab")).not.toBeInTheDocument();
		expect(screen.getByTestId("session-tools-launcher")).toBeVisible();
	});

	test("leaving the sessions area unmounts the column but keeps its tabs and open state", async () => {
		// A page switch unmounts the routed layout; the state lives in the shell, above it.
		const tree = (show: boolean) => (
			<ShellChromeProvider value={{ foldNavigation }}>
				<SessionToolsProvider>
					<SessionToolsRoom areaWidth={1400} sessionId="session-1">
						<Opener />
						{show && <SessionToolsDock />}
					</SessionToolsRoom>
				</SessionToolsProvider>
			</ShellChromeProvider>
		);
		const { rerender } = renderWithI18n(tree(true));
		await userEvent.click(screen.getByTestId("open-tools"));
		await userEvent.click(screen.getByTestId("session-tools-launcher-files"));
		const dialog = await screen.findByTestId("files-dialog");
		await userEvent.click(within(dialog).getByTestId("pick-node"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Open" }));
		expect(await screen.findByTestId("files-tab")).toBeVisible();

		rerender(tree(false));
		expect(screen.queryByTestId("session-tools-dock")).not.toBeInTheDocument();
		expect(screen.getByTestId("open-tools")).toBeVisible();

		rerender(tree(true));
		expect(screen.getByTestId("session-tools-dock")).toHaveAttribute("data-open", "true");
		expect(screen.getByTestId("session-tools-dock")).toHaveAttribute("data-animation", "entered");
		expect(await screen.findByTestId("files-tab")).toBeVisible();
		expect(screen.getByTestId("session-tools-tab-files:node-1")).toHaveAttribute("aria-selected", "true");
	});

	test("the entry and exit move the content over the navigation's fold time, never the column's size", async () => {
		renderDock();
		await userEvent.click(screen.getByTestId("open-tools"));
		const dock = screen.getByTestId("session-tools-dock");
		// The box is in the layout at its final width from the first frame; only the transform and opacity run.
		expect(dock.getAttribute("data-animation")).toMatch(/entering|entered/);
		expect(dock).toHaveStyle({ width: "360px", transitionDuration: "200ms" });
		expect(dock.className).toContain("transition-[translate,opacity]");
		await waitFor(() => expect(dock).toHaveAttribute("data-animation", "entered"));

		await userEvent.click(screen.getByTestId("open-tools"));
		// Still in the layout while the content slides out: its size does not change during the animation.
		expect(dock).toHaveAttribute("data-animation", "leaving");
		expect(dock).toHaveStyle({ width: "360px" });
		expect(dock.className).toContain("translate-x-full");
		await waitFor(() => expect(dock).toHaveAttribute("data-animation", "closed"), { timeout: 2_000 });
		expect(dock.className).toContain("hidden");
	});

	test("the header button renders nothing outside a concrete session (including the draft)", () => {
		renderWithI18n(<SessionToolsButton />);
		expect(screen.queryByTestId("session-tools-toggle")).not.toBeInTheDocument();

		renderWithI18n(
			<SessionToolsProvider>
				<SessionToolsRoom areaWidth={1400}>
					<SessionToolsButton />
				</SessionToolsRoom>
			</SessionToolsProvider>,
		);
		expect(screen.queryByTestId("session-tools-toggle")).not.toBeInTheDocument();
	});

	test("switching sessions isolates each session's tabs and open state while sharing dock width", async () => {
		const tree = (sessionId: string) => (
			<ShellChromeProvider value={{ foldNavigation }}>
				<SessionToolsProvider>
					<SessionToolsRoom areaWidth={1400} sessionId={sessionId}>
						<Opener />
						<SessionToolsDock key={sessionId} />
					</SessionToolsRoom>
				</SessionToolsProvider>
			</ShellChromeProvider>
		);
		const { rerender } = renderWithI18n(tree("session-1"));
		await userEvent.click(screen.getByTestId("open-tools"));
		await userEvent.click(screen.getByTestId("session-tools-launcher-files"));
		const dialog = await screen.findByTestId("files-dialog");
		await userEvent.click(within(dialog).getByTestId("pick-node"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Open" }));
		expect(await screen.findByTestId("files-tab")).toHaveTextContent("node-1");

		// Resize on session-1; session-2 starts closed with no tabs, and adopts the shared width when opened.
		const splitter = screen.getByTestId("session-tools-splitter");
		splitter.focus();
		await userEvent.keyboard("{ArrowLeft}");
		expect(splitter).toHaveAttribute("aria-valuenow", "376");

		rerender(tree("session-2"));
		expect(screen.getByTestId("session-tools-dock")).toHaveAttribute("data-open", "false");
		expect(screen.queryByTestId("files-tab")).not.toBeInTheDocument();
		await userEvent.click(screen.getByTestId("open-tools"));
		expect(screen.getByTestId("session-tools-launcher")).toBeVisible();
		expect(screen.getByTestId("session-tools-splitter")).toHaveAttribute("aria-valuenow", "376");

		// Returning to session-1 restores its open state and files tab.
		rerender(tree("session-1"));
		expect(screen.getByTestId("session-tools-dock")).toHaveAttribute("data-open", "true");
		expect(await screen.findByTestId("files-tab")).toHaveTextContent("node-1");
	});
});
