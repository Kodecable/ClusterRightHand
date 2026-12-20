import { useLingui } from "@lingui/react/macro";
import { Link, useRouterState } from "@tanstack/react-router";
import type { KeyboardEvent } from "react";
import logoUrl from "@/assets/crh-logo.svg";
import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuBadge,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarRail,
	useSidebar,
} from "@/components/ui/sidebar";
import { useApprovals } from "@/features/approvals/api";
import { pendingCount } from "@/features/approvals/pending";
import { usePtyEnabled } from "@/features/terminals/api";
import { useAuth } from "@/lib/session";
import { cn } from "@/lib/utils";
import { CRH_VERSION, versionLabel } from "@/lib/version";
import { CrhsUpgradeMenuAction } from "./crhs-upgrade";
import { NAV_GROUPS, type NavItem, navItemForPath } from "./nav";
import { UserMenu } from "./user-menu";

/** The project's repository, opened from the brand row. */
const REPOSITORY_URL = "https://github.com/Kodecable/ClusterRightHand";

/**
 * The CRH mark: a self-contained blue square with white glyphs, so it needs no tile of its own on the
 * dark sidebar. A collapsed rail's button is the logo's 32px size, and its rounded corners would clip the
 * tile's own; the mark shrinks to stay inside them.
 */
function Logo() {
	return (
		<div className="flex size-8 shrink-0 items-center justify-center">
			<img src={logoUrl} alt="" className="size-8 group-data-[collapsible=icon]:size-7" draggable={false} />
		</div>
	);
}

/**
 * The navigation sidebar: three groups, the approvals badge, the user menu and
 * the collapsed-icon mode with tooltips (doc/design/webui.md "Shell, theme and language").
 */
export function AppSidebar() {
	const { i18n, t } = useLingui();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const user = useAuth().user;
	const approvals = useApprovals();
	// Tooltips belong to the collapsed desktop icon rail. Rendering them in the
	// mobile drawer lets a focused nav item open a tooltip, and Base UI's topmost
	// layer then consumes the first Escape (closing the tooltip, not the drawer).
	const { isMobile, state } = useSidebar();
	const tooltipFor = (label: string) => (!isMobile && state === "collapsed" ? label : undefined);
	const pending = pendingCount(approvals.data);
	// The Terminals entry exists only while the subsystem is on; the query is shared with the page.
	const ptyEnabled = usePtyEnabled().data === true;

	// The longest matching nav path wins, including aliases such as user groups under Users.
	const currentNavItem = navItemForPath(pathname);
	const isActive = (item: NavItem) => item === currentNavItem;
	const visible = (item: NavItem) => (!item.adminOnly || user?.kind === "admin") && (!item.ptyOnly || ptyEnabled);

	// Arrow-key navigation across the sidebar links, in addition to native Tab.
	const onNavKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
		const root = event.currentTarget;
		const links = Array.from(root.querySelectorAll<HTMLElement>("a[data-nav-link]")).filter(
			(link) => link.offsetParent !== null,
		);
		if (links.length === 0) return;
		const current = links.indexOf(document.activeElement as HTMLElement);
		let next: number;
		if (event.key === "Home") next = 0;
		else if (event.key === "End") next = links.length - 1;
		else if (current === -1) next = 0;
		else next = Math.min(links.length - 1, Math.max(0, current + (event.key === "ArrowDown" ? 1 : -1)));
		event.preventDefault();
		links[next]?.focus();
	};

	return (
		<Sidebar collapsible="icon" data-testid="app-sidebar">
			<SidebarHeader>
				<SidebarMenu>
					<SidebarMenuItem>
						<SidebarMenuButton
							size="lg"
							tooltip={tooltipFor("ClusterRightHand on GitHub")}
							render={
								<a
									href={REPOSITORY_URL}
									target="_blank"
									rel="noopener noreferrer"
									data-testid="brand-home"
									aria-label="ClusterRightHand on GitHub"
								/>
							}
						>
							<Logo />
							<div className="grid flex-1 text-left leading-tight">
								<span className="truncate text-sm font-semibold">ClusterRightHand</span>
								<span
									className="truncate text-xs text-muted-foreground"
									title={CRH_VERSION}
									data-testid="brand-version"
								>
									{versionLabel(CRH_VERSION)}
								</span>
							</div>
						</SidebarMenuButton>
						<CrhsUpgradeMenuAction />
					</SidebarMenuItem>
				</SidebarMenu>
			</SidebarHeader>

			<SidebarContent onKeyDown={onNavKeyDown}>
				{NAV_GROUPS.map((group) => {
					const items = group.items.filter(visible);
					if (items.length === 0) return null;
					return (
						<SidebarGroup key={group.label.id}>
							<SidebarGroupLabel>{i18n._(group.label)}</SidebarGroupLabel>
							<SidebarGroupContent>
								<SidebarMenu className="gap-1">
									{items.map((item) => {
										const Icon = item.icon;
										const active = isActive(item);
										return (
											<SidebarMenuItem key={item.to}>
												<SidebarMenuButton
													isActive={active}
													tooltip={tooltipFor(i18n._(item.label))}
													render={
														<Link
															to={item.to}
															data-nav-link
															data-testid={`nav-${item.to.replace(/^\//, "").replace(/\//g, "-")}`}
															aria-current={active ? "page" : undefined}
														/>
													}
												>
													<Icon />
													<span>{i18n._(item.label)}</span>
												</SidebarMenuButton>
												{item.badge === "approvals" && pending > 0 && (
													<SidebarMenuBadge
														data-testid="nav-approvals-badge"
														className={cn(
															"bg-primary text-primary-foreground",
															// SidebarMenuBadge tints its text on hover/when the item is active;
															// these later variants win over its peer-* base classes.
															"peer-hover/menu-button:text-primary-foreground peer-data-active/menu-button:text-primary-foreground",
														)}
														aria-label={t`Pending approvals`}
													>
														{pending > 99 ? "99+" : pending}
													</SidebarMenuBadge>
												)}
											</SidebarMenuItem>
										);
									})}
								</SidebarMenu>
							</SidebarGroupContent>
						</SidebarGroup>
					);
				})}
			</SidebarContent>

			<SidebarFooter>
				<SidebarMenu>
					<SidebarMenuItem>
						<UserMenu />
					</SidebarMenuItem>
				</SidebarMenu>
			</SidebarFooter>
			<SidebarRail />
		</Sidebar>
	);
}
