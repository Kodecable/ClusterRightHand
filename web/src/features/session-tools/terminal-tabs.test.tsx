import type { PtyView } from "@crh/api";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { ShellChromeProvider } from "@/lib/shell-chrome";
import { renderWithRouter } from "@/test/render";
import { SessionToolsProvider, SessionToolsRoom, useSessionToolsRequired } from "./context";
import SessionToolsDock from "./dock";
import { ASSOCIATE_RETRY_DELAY_MS, ASSOCIATE_RETRY_MAX, associateWithRetry } from "./use-open-terminal";

function terminal(overrides: Partial<PtyView> = {}): PtyView {
	return {
		id: "pty-1",
		host: { kind: "node", nodeId: "node-1", nodeName: "worker-01" },
		userId: "user-1",
		username: "ops",
		privileged: false,
		argv: [],
		size: { rows: 24, cols: 80 },
		title: "build log",
		state: "running",
		exitCode: null,
		creatingSessionId: null,
		sessionIds: [],
		idleTimeoutMs: null,
		openedAt: "2026-01-01T00:00:00.000Z",
		endedAt: null,
		lastActivityAt: "2026-01-01T00:00:00.000Z",
		viewers: [],
		authorization: null,
		authorizationPhase: null,
		rejection: null,
		approval: null,
		approvalRequest: null,
		...overrides,
	};
}

const fixture = vi.hoisted(() => ({
	terminals: [] as PtyView[],
	ptyEnabled: true,
	ownerUserId: "user-1" as string | undefined,
	userId: "user-1",
	associate: vi.fn(),
	create: vi.fn(),
	resize: vi.fn(),
	decide: vi.fn(),
	pickTerminal: "pty-1" as string | undefined,
}));

vi.mock("@/features/terminals/api", () => ({
	usePtyEnabled: () => ({ data: fixture.ptyEnabled }),
	useTerminals: () => ({
		data: { enabled: fixture.ptyEnabled, terminals: fixture.terminals },
		isError: false,
		isFetching: false,
	}),
	useTerminal: (id: string) => ({
		data: fixture.terminals.find((candidate) => candidate.id === id),
		isPending: false,
		error: null,
		refetch: () => {},
	}),
	useResizeTerminal: () => ({ mutate: fixture.resize, isPending: false, error: null }),
	useAssociateSession: () => ({ mutate: fixture.associate, mutateAsync: fixture.associate }),
	useDecideTerminalApproval: () => ({ mutate: fixture.decide, isPending: false, error: null }),
	useCreateTerminal: () => ({ mutateAsync: fixture.create, isPending: false }),
	useReissueGuestInvite: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
// The emulator needs a canvas; the tab's own behaviour is what this test covers. The stand-in reports one
// running frame and answers a fit with a fixed grid, which is all the tab decides about.
vi.mock("@/features/terminals/terminal-view", () => ({
	TerminalView: ({
		ref,
		onState,
	}: {
		ref?: { current: unknown };
		onState?: (state: { rows: number; cols: number; state: string }) => void;
	}) => {
		// One frame per mount, whatever the callback's identity: the tab re-renders on every state update.
		const frame = useRef(onState);
		frame.current = onState;
		useEffect(() => {
			if (ref !== undefined) ref.current = { fillViewer: () => ({ rows: 40, cols: 50 }) };
			frame.current?.({ rows: 24, cols: 80, state: "running" });
		}, [ref]);
		return <div data-testid="terminal-view" />;
	},
}));
vi.mock("@/components/entity-picker", () => ({
	EntityPicker: ({ kind, onChange }: { kind: string; onChange: (id: string | null) => void }) => (
		<button
			type="button"
			data-testid={`pick-${kind}`}
			onClick={() => onChange(kind === "terminal" ? (fixture.pickTerminal ?? "pty-1") : "node-1")}
		>
			pick
		</button>
	),
}));
vi.mock("@/components/decision/approval-panel", () => ({
	ApprovalPanel: ({ request, onDecide }: { request: { id: string }; onDecide: (body: unknown) => void }) => (
		<button type="button" data-testid="approval-panel" onClick={() => onDecide({ decision: "approve" })}>
			approve {request.id}
		</button>
	),
}));
vi.mock("@/features/authorizations/signature-wait", () => ({
	PtySignatureWait: ({ terminalId }: { terminalId: string }) => <div data-testid="signature-wait">{terminalId}</div>,
}));
vi.mock("@/features/sessions/api", () => ({
	useSession: () => ({ data: { ownerUserId: fixture.ownerUserId } }),
}));
vi.mock("@/lib/session", () => ({
	useAuth: () => ({ user: { id: fixture.userId, username: "ops", kind: "member" }, status: "signedIn" }),
}));

/** A launcher button that opens the dock, as the session header's does. */
function Opener() {
	const tools = useSessionToolsRequired();
	return (
		<button type="button" data-testid="open-tools" onClick={tools.toggle}>
			open
		</button>
	);
}

async function openDock() {
	const result = await renderWithRouter(
		<ShellChromeProvider value={{ foldNavigation: () => {} }}>
			<SessionToolsProvider>
				<SessionToolsRoom areaWidth={1400} sessionId="session-1">
					<Opener />
					<SessionToolsDock />
				</SessionToolsRoom>
			</SessionToolsProvider>
		</ShellChromeProvider>,
	);
	await userEvent.click(screen.getByTestId("open-tools"));
	return result;
}

/** The launcher's Terminal button, then one of the dialog's plain tabs; scoped to the panel it shows. */
async function openTerminalDialog(tab: "new" | "open") {
	await userEvent.click(screen.getByTestId("session-tools-launcher-terminal"));
	const dialog = await screen.findByTestId("terminal-dialog");
	await userEvent.click(within(dialog).getByTestId(`terminal-dialog-tab-${tab}`));
	return within(await screen.findByTestId(tab === "new" ? "new-terminal-panel" : "open-terminal-panel"));
}

beforeEach(() => {
	fixture.terminals = [
		terminal({ id: "pty-1" }),
		terminal({ id: "pty-2", title: "deploy", userId: "user-2" }),
		// A person-opened privileged terminal waiting for its signature.
		terminal({ id: "pty-3", state: "pending", authorizationPhase: "waiting" }),
		// An agent-opened terminal waiting on pty.create rule approval.
		terminal({
			id: "pty-4",
			state: "pending",
			creatingSessionId: "session-1",
			approvalRequest: {
				kind: "pty",
				id: "pty-4",
				phase: "awaiting_user",
				source: { type: "session", sessionId: "session-1", title: "Session" },
				action: { type: "pty.create", argv: ["sh"] },
				privileged: true,
				alwaysAllow: [],
			},
		}),
		// A running terminal with a pending pty.io approval from an agent tool call.
		terminal({
			id: "pty-5",
			state: "running",
			approvalRequest: {
				kind: "pty",
				id: "pty-5",
				phase: "awaiting_user",
				source: { type: "session", sessionId: "session-1", title: "Session" },
				action: { type: "pty.io", input: "ls", keys: ["Enter"] },
				privileged: false,
				alwaysAllow: [],
			},
		}),
		// An agent-opened privileged terminal waiting for its signature.
		terminal({
			id: "pty-6",
			state: "pending",
			creatingSessionId: "session-1",
			privileged: true,
			authorizationPhase: "waiting",
		}),
		// Another user's opening terminal waiting on its pty.create approval.
		terminal({
			id: "pty-7",
			userId: "user-2",
			state: "pending",
			creatingSessionId: "session-2",
			approvalRequest: {
				kind: "pty",
				id: "pty-7",
				phase: "awaiting_user",
				source: { type: "session", sessionId: "session-2", title: "Other Session" },
				action: { type: "pty.create", argv: ["sh"] },
				privileged: false,
				alwaysAllow: [],
			},
		}),
	];
	fixture.ptyEnabled = true;
	fixture.ownerUserId = "user-1";
	fixture.userId = "user-1";
	fixture.associate.mockReset();
	fixture.associate.mockResolvedValue({ ok: true });
	fixture.create.mockReset();
	fixture.decide.mockReset();
	fixture.pickTerminal = "pty-1";
});

describe("terminals in the session tools dock", () => {
	test("the launcher offers the terminal actions only while the subsystem is on", async () => {
		fixture.ptyEnabled = false;
		await openDock();
		expect(screen.getByTestId("session-tools-launcher-files")).toBeVisible();
		expect(screen.queryByTestId("session-tools-launcher-terminal")).not.toBeInTheDocument();
	});

	test("opening an existing terminal attaches it in a tab and links it to the session", async () => {
		await openDock();
		fixture.pickTerminal = "pty-1";
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));

		expect(await screen.findByTestId("session-tools-terminal")).toBeVisible();
		expect(screen.getByTestId("terminal-view")).toBeInTheDocument();
		expect(screen.getByTestId("session-tools-tab-terminal:pty-1")).toHaveTextContent("build log");
		await waitFor(() => expect(fixture.associate).toHaveBeenCalledWith({ id: "pty-1", sessionId: "session-1" }));
		expect(fixture.associate).toHaveBeenCalledTimes(1);
		// Somebody already chose this terminal's size, so opening it fits nothing.
		expect(fixture.resize).not.toHaveBeenCalled();
	});

	test("a new terminal opens in a tab as soon as it is created", async () => {
		const created = terminal({ id: "pty-9", title: "" });
		fixture.terminals.push(created);
		fixture.create.mockResolvedValue({ terminal: created });
		await openDock();
		const panel = await openTerminalDialog("new");
		await userEvent.click(panel.getByTestId("pick-terminalNode"));
		await userEvent.click(panel.getByRole("button", { name: "Create" }));

		expect(await screen.findByTestId("session-tools-terminal")).toBeVisible();
		expect(screen.getByTestId("session-tools-tab-terminal:pty-9")).toBeInTheDocument();
		expect(fixture.associate).toHaveBeenCalledWith({ id: "pty-9", sessionId: "session-1" });
		// A new terminal has no size anyone chose: the column fits it once, as it opens.
		await waitFor(() => expect(fixture.resize).toHaveBeenCalledWith({ id: "pty-9", size: { rows: 40, cols: 50 } }));
		expect(fixture.resize).toHaveBeenCalledTimes(1);
	});

	test("never links a terminal the caller does not own, nor on someone else's session", async () => {
		// An administrator opening another user's terminal from their session.
		await openDock();
		// The picker can return another user's terminal; the tab opens and nothing is linked.
		fixture.pickTerminal = "pty-2";
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));
		await screen.findByTestId("session-tools-terminal");
		expect(fixture.associate).not.toHaveBeenCalled();
	});

	test("a session that belongs to another user links nothing", async () => {
		fixture.ownerUserId = "user-2";
		await openDock();
		fixture.pickTerminal = "pty-1";
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));
		await screen.findByTestId("session-tools-terminal");
		expect(fixture.associate).not.toHaveBeenCalled();
	});

	test("a privileged terminal's opening signature wait is signed in the column", async () => {
		fixture.pickTerminal = "pty-3";
		await openDock();
		let panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));

		// The tab shows the shared signature panel instead of sending the person to the terminal's page.
		expect(await screen.findByTestId("session-tools-terminal-signature")).toHaveTextContent("pty-3");
		// The screen stays unmounted until the terminal opens; the panel is the whole column for now.
		expect(screen.queryByTestId("terminal-view")).not.toBeInTheDocument();

		// An agent-opened privileged terminal's own opening signature wait also renders here.
		fixture.pickTerminal = "pty-6";
		await userEvent.click(screen.getByTestId("session-tools-new-tab"));
		panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));

		expect(await screen.findByTestId("session-tools-terminal-signature")).toHaveTextContent("pty-6");
		expect(screen.queryByTestId("terminal-view")).not.toBeInTheDocument();
	});

	test("this terminal's own pty.create approval is decided in the column", async () => {
		fixture.pickTerminal = "pty-4";
		await openDock();
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));

		await userEvent.click(await screen.findByTestId("approval-panel"));
		expect(fixture.decide).toHaveBeenCalledWith({ id: "pty-4", body: { decision: "approve" } }, expect.anything());
	});

	test("non-create approvals do not render a second approval panel in the column", async () => {
		fixture.pickTerminal = "pty-5";
		await openDock();
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));

		expect(await screen.findByTestId("terminal-view")).toBeInTheDocument();
		expect(screen.queryByTestId("session-tools-terminal-approval")).not.toBeInTheDocument();
		expect(screen.queryByTestId("approval-panel")).not.toBeInTheDocument();
	});

	test("another user's opening pty.create approval shows the waiting message instead of an approval panel", async () => {
		fixture.pickTerminal = "pty-7";
		await openDock();
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));

		expect(await screen.findByTestId("session-tools-terminal-opening")).toBeInTheDocument();
		expect(screen.queryByTestId("session-tools-terminal-approval")).not.toBeInTheDocument();
		expect(screen.queryByTestId("terminal-view")).not.toBeInTheDocument();
	});

	test("the arrow keys move between the strip's tabs", async () => {
		await openDock();
		for (const id of ["pty-1", "pty-2"]) {
			fixture.pickTerminal = id;
			await userEvent.click(screen.getByTestId("session-tools-new-tab"));
			const panel = await openTerminalDialog("open");
			await userEvent.click(panel.getByTestId("pick-terminal"));
			await userEvent.click(panel.getByRole("button", { name: "Open" }));
		}
		const first = screen.getByTestId("session-tools-tab-terminal:pty-1");
		expect(screen.getByTestId("session-tools-tab-terminal:pty-2")).toHaveAttribute("aria-selected", "true");
		first.focus();
		await userEvent.keyboard("{ArrowRight}");
		expect(screen.getByTestId("session-tools-tab-terminal:pty-2")).toHaveAttribute("aria-selected", "true");
		await userEvent.keyboard("{Home}");
		expect(screen.getByTestId("session-tools-tab-terminal:pty-1")).toHaveAttribute("aria-selected", "true");
	});

	test("the same terminal opens one tab, not two", async () => {
		await openDock();
		for (const _ of [0, 1]) {
			// Each view replaces the launcher, so the second round starts from the strip's new-tab button.
			await userEvent.click(screen.getByTestId("session-tools-new-tab"));
			const panel = await openTerminalDialog("open");
			await userEvent.click(panel.getByTestId("pick-terminal"));
			await userEvent.click(panel.getByRole("button", { name: "Open" }));
		}
		await waitFor(() => expect(screen.getAllByTestId("session-tools-terminal")).toHaveLength(1));
	});

	test("awaiting_guest terminal renders the invite panel and does not mount TerminalView", async () => {
		fixture.terminals.push(
			terminal({
				id: "pty-guest",
				state: "awaiting_guest",
				host: {
					kind: "guest",
					guestId: "g-1",
					phase: "invited",
					inviteExpiresAt: "2026-01-01T00:10:00.000Z",
					claimDeadline: null,
					connected: false,
					hostname: null,
					clientAddress: null,
					crhuVersion: null,
					claimConflict: false,
				},
			}),
		);
		await openDock();
		fixture.pickTerminal = "pty-guest";
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));

		expect(await screen.findByTestId("guest-invite-panel")).toBeInTheDocument();
		expect(screen.queryByTestId("terminal-view")).not.toBeInTheDocument();
	});

	test("switching back to a terminal tab does not re-associate it", async () => {
		await openDock();
		fixture.pickTerminal = "pty-1";
		const panel = await openTerminalDialog("open");
		await userEvent.click(panel.getByTestId("pick-terminal"));
		await userEvent.click(panel.getByRole("button", { name: "Open" }));
		await screen.findByTestId("session-tools-terminal");

		await userEvent.click(screen.getByTestId("session-tools-new-tab"));
		fixture.associate.mockClear();
		await userEvent.click(screen.getByTestId("session-tools-tab-terminal:pty-1"));
		await screen.findByTestId("session-tools-terminal");
		expect(fixture.associate).not.toHaveBeenCalled();
	});
});

describe("associateWithRetry", () => {
	test("retries transient errors up to 5 times every 5 seconds before reporting failure", async () => {
		vi.useFakeTimers();
		try {
			const associate = vi.fn().mockRejectedValue(new ApiError(503, "unavailable"));
			const onFailed = vi.fn();
			const promise = associateWithRetry(associate, { id: "pty-1", sessionId: "session-1" }, onFailed);

			// Initial attempt + 5 retries = 6 calls, spaced by 5s.
			for (let retry = 0; retry < ASSOCIATE_RETRY_MAX; retry++) {
				await vi.advanceTimersByTimeAsync(ASSOCIATE_RETRY_DELAY_MS);
			}
			await expect(promise).resolves.toBe(false);
			expect(associate).toHaveBeenCalledTimes(ASSOCIATE_RETRY_MAX + 1);
			expect(onFailed).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	test("stops retrying once a later attempt succeeds and does not call onFailed", async () => {
		vi.useFakeTimers();
		try {
			const associate = vi
				.fn()
				.mockRejectedValueOnce(new Error("network down"))
				.mockRejectedValueOnce(new ApiError(502, "bad gateway"))
				.mockResolvedValueOnce({ ok: true });
			const onFailed = vi.fn();
			const promise = associateWithRetry(associate, { id: "pty-1", sessionId: "session-1" }, onFailed);

			await vi.advanceTimersByTimeAsync(ASSOCIATE_RETRY_DELAY_MS * 2);
			await expect(promise).resolves.toBe(true);
			expect(associate).toHaveBeenCalledTimes(3);
			expect(onFailed).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test("fails immediately without retrying on deterministic 4xx errors", async () => {
		const associate = vi.fn().mockRejectedValue(new ApiError(409, "session limit reached", "limit_session"));
		const onFailed = vi.fn();
		await expect(associateWithRetry(associate, { id: "pty-1", sessionId: "session-1" }, onFailed)).resolves.toBe(false);
		expect(associate).toHaveBeenCalledTimes(1);
		expect(onFailed).toHaveBeenCalledTimes(1);
	});
});
