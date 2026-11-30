import { useLingui } from "@lingui/react/macro";
import { FolderTreeIcon, PlusIcon, TerminalIcon, XIcon } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useSessionToolsRequired } from "./context";
import type { SessionToolTab } from "./state";

/**
 * The dock's tab strip: one tab per view and a button that shows the launcher page. Collapsing the column is
 * the session header's job, so the strip carries no close control of its own.
 */
export function SessionToolsTabs() {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	// Opening a view that already has a tab activates that tab; the strip scrolls it into view so the jump
	// is visible even when it was scrolled out of a crowded strip.
	useEffect(() => {
		if (tools.activeId === undefined) return;
		// `scrollIntoView` is optional so a test environment without layout still renders the strip.
		document
			.getElementById(`session-tools-tab-${tools.activeId}`)
			?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [tools.activeId]);
	// The strip follows the WAI-ARIA tabs pattern: arrows move and activate a tab, Home and End jump.
	const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
		if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
		event.preventDefault();
		const count = tools.tabs.length;
		if (count === 0) return;
		// Move from the tab that has focus, not from the selected one: they differ after a click on a strip.
		const focused = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]');
		const focusedId = focused?.id.replace("session-tools-tab-", "");
		const index = tools.tabs.findIndex((tab) => tab.id === focusedId);
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? count - 1
					: (index + (event.key === "ArrowRight" ? 1 : -1) + count) % count;
		const tab = tools.tabs[next];
		if (tab === undefined) return;
		tools.activate(tab.id);
		document.getElementById(`session-tools-tab-${tab.id}`)?.focus();
	};
	return (
		<div className="flex h-9 shrink-0 items-center gap-1 border-b px-1" data-testid="session-tools-tabs">
			<div
				role="tablist"
				aria-label={t`Session tools`}
				className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
				onKeyDown={onKeyDown}
			>
				{tools.tabs.map((tab) => (
					<TabButton key={tab.id} tab={tab} active={tab.id === tools.activeId} />
				))}
			</div>
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				className="shrink-0"
				aria-label={t`New tab`}
				title={t`New tab`}
				data-testid="session-tools-new-tab"
				onClick={tools.showLauncher}
			>
				<PlusIcon />
			</Button>
		</div>
	);
}

function TabButton({ tab, active }: { tab: SessionToolTab; active: boolean }) {
	const { t } = useLingui();
	const tools = useSessionToolsRequired();
	const label = tab.kind === "files" ? tab.nodeName : tab.label;
	const Icon = tab.kind === "files" ? FolderTreeIcon : TerminalIcon;
	return (
		<div
			className={cn(
				"group flex h-7 min-w-0 shrink-0 items-center rounded-md",
				active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/60",
			)}
		>
			<button
				type="button"
				role="tab"
				id={`session-tools-tab-${tab.id}`}
				aria-selected={active}
				aria-controls="session-tools-panel"
				tabIndex={active ? 0 : -1}
				title={label}
				className="flex min-w-0 items-center gap-1.5 rounded-l-md py-1 pr-1 pl-2 text-xs"
				data-testid={`session-tools-tab-${tab.id}`}
				onClick={() => tools.activate(tab.id)}
			>
				<Icon className="size-3.5 shrink-0" aria-hidden="true" />
				<span className="max-w-40 truncate">{label}</span>
			</button>
			<button
				type="button"
				aria-label={t`Close ${label}`}
				title={t`Close ${label}`}
				className="rounded-r-md py-1 pr-1.5 pl-0.5 text-muted-foreground/70 hover:text-foreground"
				data-testid={`session-tools-tab-close-${tab.id}`}
				onClick={() => tools.closeTab(tab.id)}
			>
				<XIcon className="size-3" aria-hidden="true" />
			</button>
		</div>
	);
}
