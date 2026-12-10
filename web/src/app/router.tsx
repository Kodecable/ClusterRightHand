import { Trans } from "@lingui/react/macro";
import {
	createRootRouteWithContext,
	createRoute,
	createRouter,
	lazyRouteComponent,
	Outlet,
	redirect,
} from "@tanstack/react-router";
import { InternalLink } from "@/components/internal-link";
import { parseTasksSearch } from "@/features/tasks/search";
import type { AuthStore } from "@/lib/session";
import { authStore } from "@/lib/session";
import { useVisualViewportHeight } from "@/lib/use-visual-viewport-height";
import { sessionPageChunk, sessionsLayoutChunk } from "./lazy-chunks";
import { AppShell } from "./shell/app-shell";

export interface RouterContext {
	auth: AuthStore;
}

function NotFoundPage() {
	// Outside the shell, so it mounts the height fallback itself.
	useVisualViewportHeight();
	return (
		<div className="h-[var(--app-height,100svh)] overflow-y-auto">
			<div className="grid min-h-full place-items-center p-6 text-center">
				<div className="grid gap-2">
					<h1 className="text-lg font-semibold">
						<Trans>Page not found</Trans>
					</h1>
					<p className="text-sm text-muted-foreground">
						<Trans>The page you asked for does not exist.</Trans>
					</p>
					<InternalLink to="/sessions" className="text-sm">
						<Trans>Go to sessions</Trans>
					</InternalLink>
				</div>
			</div>
		</div>
	);
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
	component: RootLayout,
	notFoundComponent: NotFoundPage,
});

function RootLayout() {
	return <Outlet />;
}

const loginRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/login",
	validateSearch: (search: Record<string, unknown>): { redirect?: string } => ({
		redirect: typeof search.redirect === "string" ? search.redirect : undefined,
	}),
	beforeLoad: ({ context }) => {
		if (context.auth.state.status === "authenticated") {
			throw redirect({ to: "/sessions", replace: true });
		}
	},
	component: lazyRouteComponent(() => import("@/features/auth/login-page"), "LoginPage"),
});

const authenticatedRoute = createRoute({
	getParentRoute: () => rootRoute,
	id: "_authenticated",
	beforeLoad: ({ context, location }) => {
		if (context.auth.state.status === "authenticated") return;
		throw redirect({ to: "/login", search: { redirect: location.href }, replace: true });
	},
	component: () => (
		<AppShell>
			<Outlet />
		</AppShell>
	),
});

function requireAdmin(context: RouterContext): void {
	if (context.auth.state.user?.kind === "admin") return;
	throw redirect({ to: "/sessions", replace: true });
}

const indexRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/",
	beforeLoad: () => {
		throw redirect({ to: "/sessions", replace: true });
	},
});

// --- sessions -------------------------------------------------------------

const sessionsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/sessions",
	component: lazyRouteComponent(sessionsLayoutChunk, "SessionsLayout"),
});

const sessionsIndexRoute = createRoute({
	getParentRoute: () => sessionsRoute,
	path: "/",
	// `/sessions` renders the draft itself. The layout hides this outlet below `lg`, where the list is the main view.
	component: lazyRouteComponent(sessionPageChunk, "NewSessionPage"),
});

const newSessionRoute = createRoute({
	getParentRoute: () => sessionsRoute,
	path: "new",
	component: lazyRouteComponent(sessionPageChunk, "NewSessionPage"),
});

/** The session page's search: `entry` is the transcript entry a search hit opened (doc/design/webui.md "Jumping to a message"). */
export interface SessionSearch {
	entry?: number;
}

/** Parses `?entry=` from a search hit; anything that is not an entry id is dropped. */
function parseSessionSearch(search: Record<string, unknown>): SessionSearch {
	const raw = search.entry;
	const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : undefined;
	if (value === undefined || !Number.isSafeInteger(value) || value < 0) return {};
	return { entry: value };
}

const sessionRoute = createRoute({
	getParentRoute: () => sessionsRoute,
	path: "$sessionId",
	validateSearch: parseSessionSearch,
	component: lazyRouteComponent(sessionPageChunk, "SessionPage"),
});

// --- library --------------------------------------------------------------

/** The library page's search keeps the current directory in the URL, so a location can be linked. */
interface LibrarySearch {
	path?: string;
}

function parseLibrarySearch(search: Record<string, unknown>): LibrarySearch {
	return typeof search.path === "string" ? { path: search.path } : {};
}

/** The sidebar's plain `/library` opens the signed-in user's own library. */
const libraryIndexRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/library",
	beforeLoad: ({ context }) => {
		const username = context.auth.state.user?.username;
		if (username !== undefined) {
			throw redirect({ to: "/library/$library", params: { library: `user:${username}` }, replace: true });
		}
	},
});

const libraryRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/library/$library",
	validateSearch: parseLibrarySearch,
	component: lazyRouteComponent(() => import("@/features/library/pages"), "LibraryPage"),
});

// --- downloads ------------------------------------------------------------

/**
 * A download link from outside the WebUI (a file a chat channel delivered): signing in happens on the way,
 * then the page checks the file and starts the download. The page reads the raw query string itself.
 */
const downloadRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/download",
	component: lazyRouteComponent(() => import("@/features/downloads/pages"), "DownloadPage"),
});

// --- schedules ------------------------------------------------------------

const schedulesRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/schedules",
	component: lazyRouteComponent(() => import("@/features/schedules/pages"), "SchedulesPage"),
});

const scheduleDetailRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/schedules/$scheduleId",
	component: lazyRouteComponent(() => import("@/features/schedules/pages"), "ScheduleDetailPage"),
});

// --- tasks ----------------------------------------------------------------

const tasksRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/tasks",
	validateSearch: parseTasksSearch,
	component: lazyRouteComponent(() => import("@/features/tasks/pages"), "TasksPage"),
});

/**
 * A detail page remounts when its id changes. The router otherwise keeps the component for /tasks/A →
 * /tasks/B, so the decision panel's local state ("Authorization submitted.", pasted text, the chosen tab)
 * and the page's decide mutation error would follow onto the next item.
 */
const remountPerItem = ({ params }: { params: Record<string, string> }) => params;

const taskRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/tasks/$taskId",
	component: lazyRouteComponent(() => import("@/features/tasks/task-page"), "TaskPage"),
	remountDeps: remountPerItem,
});

const taskGroupRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/task-groups/$taskGroupId",
	component: lazyRouteComponent(() => import("@/features/tasks/task-group-page"), "TaskGroupPage"),
	remountDeps: remountPerItem,
});

// --- terminals ------------------------------------------------------------

const terminalsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/terminals",
	component: lazyRouteComponent(() => import("@/features/terminals/pages"), "TerminalsPage"),
});

const terminalRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/terminals/$id",
	component: lazyRouteComponent(() => import("@/features/terminals/pages"), "TerminalPage"),
	remountDeps: remountPerItem,
});

// --- batch ----------------------------------------------------------------

/** The old Batch page is gone: its run form lives in the tasks page's "Run task" dialog. */
const batchRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/batch",
	beforeLoad: () => {
		throw redirect({ to: "/tasks", replace: true });
	},
});

// --- approvals ------------------------------------------------------------

const approvalsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/approvals",
	component: lazyRouteComponent(() => import("@/features/approvals/pages"), "ApprovalsPage"),
});

const approvalTaskRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/approvals/tasks/$taskId",
	component: lazyRouteComponent(() => import("@/features/approvals/pages"), "ApprovalTaskPage"),
	remountDeps: remountPerItem,
});

const approvalTaskGroupRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/approvals/task-groups/$taskGroupId",
	component: lazyRouteComponent(() => import("@/features/approvals/pages"), "ApprovalTaskGroupPage"),
	remountDeps: remountPerItem,
});

const approvalExternalCallRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/approvals/external-calls/$externalCallId",
	component: lazyRouteComponent(() => import("@/features/approvals/pages"), "ExternalCallApprovalPage"),
	remountDeps: remountPerItem,
});

// --- cluster --------------------------------------------------------------

const nodesRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/nodes",
	component: lazyRouteComponent(() => import("@/features/nodes/pages"), "NodesPage"),
});

const nodeDetailRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/nodes/$nodeId",
	component: lazyRouteComponent(() => import("@/features/nodes/pages"), "NodeDetailPage"),
});

const nodeGroupsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/node-groups",
	component: lazyRouteComponent(() => import("@/features/node-groups/pages"), "NodeGroupsPage"),
});

const nodeGroupDetailRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/node-groups/$nodeGroupId",
	component: lazyRouteComponent(() => import("@/features/node-groups/pages"), "NodeGroupDetailPage"),
});

const sshCredentialsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/ssh-credentials",
	component: lazyRouteComponent(() => import("@/features/ssh-credentials/pages"), "SshCredentialsPage"),
});

const signingCredentialsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/signing-credentials",
	component: lazyRouteComponent(() => import("@/features/signing-credentials/pages"), "SigningCredentialsPage"),
});

// --- admin ----------------------------------------------------------------

// Everyone's list for administrators, one's own for other users (doc/design/webui.md "Authorizations").
const authorizationsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/authorizations",
	component: lazyRouteComponent(() => import("@/features/authorizations/pages"), "AuthorizationsPage"),
});

const tokensRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/tokens",
	component: lazyRouteComponent(() => import("@/features/tokens/pages"), "TokensPage"),
});

const auditRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/audit",
	component: lazyRouteComponent(() => import("@/features/audit/pages"), "AuditPage"),
});

const logsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/logs",
	beforeLoad: ({ context }) => requireAdmin(context),
	component: lazyRouteComponent(() => import("@/features/logs/pages"), "LogsPage"),
});

const modelSettingsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/settings/models",
	beforeLoad: ({ context }) => requireAdmin(context),
	component: lazyRouteComponent(() => import("@/features/settings/pages"), "ModelSettingsPage"),
});

const extensionsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/settings/extensions",
	beforeLoad: ({ context }) => requireAdmin(context),
	component: lazyRouteComponent(() => import("@/features/settings/extensions"), "ExtensionsPage"),
});

const channelsSettingsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/settings/channels",
	beforeLoad: ({ context }) => requireAdmin(context),
	component: lazyRouteComponent(() => import("@/features/channels/channels-page"), "ChannelsPage"),
});

const systemSettingsRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/settings/system",
	beforeLoad: ({ context }) => requireAdmin(context),
	component: lazyRouteComponent(() => import("@/features/system-settings/pages"), "SystemSettingsPage"),
});

const usersRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/users",
	beforeLoad: ({ context }) => requireAdmin(context),
	component: lazyRouteComponent(() => import("@/features/users/pages"), "UsersPage"),
});

/**
 * One user. Administrators reach anyone; a member reaches their own page even
 * though the `/users` list stays administrators-only. The route itself does not
 * guard by kind: the server answers the no-access case with the same 404 a
 * missing user gets, and the page shows one message for both.
 */
const userDetailRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/users/$userId",
	component: lazyRouteComponent(() => import("@/features/users/pages"), "UserDetailPage"),
});

const userGroupDetailRoute = createRoute({
	getParentRoute: () => authenticatedRoute,
	path: "/user-groups/$userGroupId",
	component: lazyRouteComponent(() => import("@/features/users/user-group-page"), "UserGroupDetailPage"),
});

const routeTree = rootRoute.addChildren([
	loginRoute,
	authenticatedRoute.addChildren([
		indexRoute,
		sessionsRoute.addChildren([sessionsIndexRoute, newSessionRoute, sessionRoute]),
		libraryIndexRoute,
		libraryRoute,
		downloadRoute,
		schedulesRoute,
		scheduleDetailRoute,
		tasksRoute,
		taskRoute,
		taskGroupRoute,
		terminalsRoute,
		terminalRoute,
		batchRoute,
		approvalsRoute,
		approvalTaskRoute,
		approvalTaskGroupRoute,
		approvalExternalCallRoute,
		nodesRoute,
		nodeDetailRoute,
		nodeGroupsRoute,
		nodeGroupDetailRoute,
		sshCredentialsRoute,
		signingCredentialsRoute,
		authorizationsRoute,
		tokensRoute,
		auditRoute,
		logsRoute,
		modelSettingsRoute,
		extensionsRoute,
		channelsSettingsRoute,
		systemSettingsRoute,
		usersRoute,
		userDetailRoute,
		userGroupDetailRoute,
	]),
]);

export const router = createRouter({
	routeTree,
	context: { auth: authStore },
	defaultPreload: false,
	scrollRestoration: false,
});

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}
