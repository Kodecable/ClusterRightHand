import type { SystemUpdateCheck, User } from "@crh/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { authStore } from "@/lib/session";
import { renderWithRouter } from "@/test/render";
import { AppSidebar } from "./app-sidebar";

const ADMIN: User = {
	id: "u1",
	username: "ops",
	displayName: "Ada Ops",
	email: null,
	kind: "admin",
	status: "active",
	createdAt: "2026-01-01T00:00:00.000Z",
};

/** The badge's own colour plus the peer variants that outrank SidebarMenuBadge's tint. */
const PRIMARY_FOREGROUND = [
	"text-primary-foreground",
	"peer-hover/menu-button:text-primary-foreground",
	"peer-data-active/menu-button:text-primary-foreground",
] as const;

/** The tints SidebarMenuBadge sets for itself; tailwind-merge must drop them. */
const ACCENT_FOREGROUND = [
	"text-sidebar-foreground",
	"peer-hover/menu-button:text-sidebar-accent-foreground",
	"peer-data-active/menu-button:text-sidebar-accent-foreground",
] as const;

async function renderSidebar(
	pendingApprovals: number,
	user: User = ADMIN,
	ptyEnabled = false,
	updateCheck?: SystemUpdateCheck,
): Promise<{ fetchMock: ReturnType<typeof vi.fn> }> {
	const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), "http://localhost").pathname;
		const json = (payload: unknown) =>
			new Response(JSON.stringify(payload), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		if (url === "/api/me") return json({ user });
		if (url === "/api/ptys/enabled") return json({ enabled: ptyEnabled });
		if (url === "/api/system/update-check") {
			return json(
				updateCheck ?? {
					currentVersion: "0.4.0",
					latestVersion: "0.4.0",
					hasUpdate: false,
					status: "ok",
					releaseUrl: null,
					publishedAt: null,
					checkedAt: "2026-12-20T08:00:00Z",
					cached: false,
					warning: null,
					runtime: { arch: "amd64", databaseDriver: "sqlite", inContainer: false },
				},
			);
		}
		if (url === "/api/models") {
			return json({
				models: [{ provider: "openai", modelId: "gpt-5", label: "GPT-5", thinkingLevels: [] }],
			});
		}
		if (url === "/api/user/settings") return json({ settings: null });
		if (url === "/api/settings/model-preset") return json({ preset: null });
		if (url === "/api/sessions" && init?.method === "POST") {
			return json({
				session: {
					id: "s-upgrade",
					title: "Plan a crhs upgrade",
					ownerUserId: user.id,
					ownerUsername: user.username,
					scheduleId: null,
					state: "running",
					waitingKind: null,
					updatedAt: "2026-12-20T08:01:00Z",
				},
			});
		}
		if (url === "/api/approvals") {
			return json({
				tasks: Array.from({ length: pendingApprovals }, () => ({})),
				taskGroups: [],
				externalCalls: [],
				authorizations: { tasks: [], taskGroups: [], ptys: [] },
				quotas: [],
			});
		}
		return json({});
	});
	vi.stubGlobal("fetch", fetchMock);
	await authStore.load();
	await renderWithRouter(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<SidebarProvider>
				<AppSidebar />
			</SidebarProvider>
		</QueryClientProvider>,
	);
	return { fetchMock };
}

afterEach(() => {
	authStore.clear();
	vi.unstubAllGlobals();
});

describe("AppSidebar approvals badge", () => {
	test("counts the pending approvals", async () => {
		await renderSidebar(3);

		expect(await screen.findByTestId("nav-approvals-badge")).toHaveTextContent("3");
	});

	test("keeps its primary foreground on hover and when the item is active", async () => {
		await renderSidebar(1);
		const badge = await screen.findByTestId("nav-approvals-badge");

		expect(badge).toHaveClass(...PRIMARY_FOREGROUND);
		expect(badge).not.toHaveClass(...ACCENT_FOREGROUND);
	});
});

describe("AppSidebar terminal entry", () => {
	test("shows Terminals only while the subsystem is on", async () => {
		await renderSidebar(0, ADMIN, true);
		expect(await screen.findByTestId("nav-terminals")).toHaveTextContent("Terminals");
	});

	test("places Terminals directly below Library", async () => {
		await renderSidebar(0, ADMIN, true);
		await screen.findByTestId("nav-library");
		await screen.findByTestId("nav-terminals");
		const links = screen
			.getAllByRole("link")
			.filter((link) => link.hasAttribute("data-nav-link"))
			.map((link) => link.getAttribute("data-testid"));
		const library = links.indexOf("nav-library");
		expect(library).toBeGreaterThanOrEqual(0);
		expect(links[library + 1]).toBe("nav-terminals");
	});

	test("hides Terminals while the subsystem is off", async () => {
		await renderSidebar(0, ADMIN, false);
		await screen.findByTestId("nav-sessions");
		expect(screen.queryByTestId("nav-terminals")).not.toBeInTheDocument();
	});
});

describe("AppSidebar brand", () => {
	test("opens the project's repository in a new tab", async () => {
		await renderSidebar(0);
		const brand = await screen.findByTestId("brand-home");

		expect(brand).toHaveAttribute("href", "https://github.com/Kodecable/ClusterRightHand");
		expect(brand).toHaveAttribute("target", "_blank");
		expect(brand).toHaveAttribute("rel", "noopener noreferrer");
	});
});

describe("AppSidebar administrator items", () => {
	test("an administrator sees System settings next to Models", async () => {
		await renderSidebar(0);
		const models = await screen.findByTestId("nav-settings-models");
		const system = await screen.findByTestId("nav-settings-system");

		expect(system).toHaveTextContent("System settings");
		expect(models.compareDocumentPosition(system) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	test("a member does not see System settings", async () => {
		await renderSidebar(0, { ...ADMIN, id: "u2", username: "ada", kind: "member" });

		expect(screen.queryByTestId("nav-settings-system")).not.toBeInTheDocument();
		expect(screen.queryByTestId("nav-settings-models")).not.toBeInTheDocument();
		expect(screen.queryByTestId("crhs-update-trigger")).not.toBeInTheDocument();
		expect(screen.getByTestId("nav-sessions")).toBeInTheDocument();
	});
});

describe("AppSidebar crhs upgrade action", () => {
	test("shows an update indicator and launches a planning session with ask preset", async () => {
		const user = userEvent.setup();
		const { fetchMock } = await renderSidebar(0, ADMIN, false, {
			currentVersion: "0.4.0",
			latestVersion: "0.4.1",
			hasUpdate: true,
			status: "ok",
			releaseUrl: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.1",
			publishedAt: "2026-12-20T00:00:00Z",
			checkedAt: "2026-12-20T08:00:00Z",
			cached: false,
			warning: null,
			runtime: { arch: "amd64", databaseDriver: "sqlite", inContainer: false },
		});

		expect(await screen.findByTestId("crhs-update-dot")).toBeInTheDocument();
		await user.click(screen.getByTestId("crhs-update-trigger"));
		const planButton = await screen.findByTestId("crhs-plan-upgrade");
		await user.click(planButton);

		await waitFor(() => {
			const createCall = fetchMock.mock.calls.find(
				([input, init]) =>
					new URL(String(input), "http://localhost").pathname === "/api/sessions" && init?.method === "POST",
			);
			expect(createCall).toBeDefined();
			const body = JSON.parse(String(createCall?.[1]?.body)) as { message: string; rulePreset: string };
			expect(body.rulePreset).toBe("ask");
			expect(body.message).toContain("Plan a crhs upgrade: v0.4.0 -> v0.4.1");
			expect(body.message).toContain("The user's browser language is");
		});
	});

	test("shows an error instead of up-to-date when the initial update check fails", async () => {
		const user = userEvent.setup();
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), "http://localhost").pathname;
			const json = (payload: unknown, status = 200) =>
				new Response(JSON.stringify(payload), {
					status,
					headers: { "content-type": "application/json" },
				});
			if (url === "/api/me") return json({ user: ADMIN });
			if (url === "/api/ptys/enabled") return json({ enabled: false });
			if (url === "/api/system/update-check") return json({ error: "Upstream unavailable" }, 500);
			if (url === "/api/approvals") {
				return json({
					tasks: [],
					taskGroups: [],
					externalCalls: [],
					authorizations: { tasks: [], taskGroups: [], ptys: [] },
					quotas: [],
				});
			}
			return json({});
		});
		vi.stubGlobal("fetch", fetchMock);
		await authStore.load();
		await renderWithRouter(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<SidebarProvider>
					<AppSidebar />
				</SidebarProvider>
			</QueryClientProvider>,
		);

		await user.click(await screen.findByTestId("crhs-update-trigger"));
		expect(await screen.findByTestId("crhs-update-error")).toHaveTextContent("Upstream unavailable");
		expect(screen.queryByText("You are on the latest release.")).not.toBeInTheDocument();
	});
});
