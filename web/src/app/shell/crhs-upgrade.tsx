import type { SystemUpdateCheck } from "@crh/api";
import { resolveNewSessionDefaults } from "@crh/api";
import { useLingui } from "@lingui/react/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpCircleIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { ErrorText } from "@/components/error-state";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { insertSessionIntoListCaches, useCreateSession } from "@/features/sessions/api";
import { setPendingSessionDraft } from "@/features/sessions/draft-prefill";
import { useModels, useSessionModelPreset } from "@/features/settings/api";
import { useRefreshUpdateCheck, useUpdateCheck } from "@/features/system-settings/api";
import { useUserSettings } from "@/hooks/use-user-settings";
import { errorMessage } from "@/lib/api/client";
import { useAuth } from "@/lib/session";
import { cn } from "@/lib/utils";
import { CRH_VERSION, versionLabel } from "@/lib/version";
import { buildCrhsUpgradePrompt, resolveCrhsUpgradeRulePreset } from "./crhs-upgrade-prompt";

interface UpgradeLaunchButtonProps {
	data: SystemUpdateCheck;
	onClose: () => void;
}

/** Mounted only while the popover is open and an update is available, keeping sidebar loads light. */
function UpgradeLaunchButton({ data, onClose }: UpgradeLaunchButtonProps) {
	const { t, i18n } = useLingui();
	const auth = useAuth();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [launchError, setLaunchError] = useState<unknown>();

	const models = useModels();
	const userSettings = useUserSettings();
	const sessionPreset = useSessionModelPreset();
	const createSession = useCreateSession();
	const defaultsLoading = models.isPending || userSettings.isPending || sessionPreset.isPending;

	const browserLanguage = () => (typeof navigator !== "undefined" && navigator.language) || i18n.locale || "en";

	const handlePlanUpgrade = async () => {
		if (createSession.isPending || defaultsLoading) return;
		setLaunchError(undefined);
		const prompt = buildCrhsUpgradePrompt(data, browserLanguage());
		const resolved = resolveNewSessionDefaults(
			models.data ?? [],
			userSettings.data ?? null,
			sessionPreset.data ?? null,
		);
		if (!resolved.model) {
			setPendingSessionDraft(prompt);
			onClose();
			void navigate({ to: "/sessions/new" });
			return;
		}
		try {
			const session = await createSession.mutateAsync({
				requestId: crypto.randomUUID(),
				message: prompt,
				model: resolved.model,
				rulePreset: resolveCrhsUpgradeRulePreset(userSettings.data?.defaultRulePreset),
			});
			if (auth.user !== null) {
				insertSessionIntoListCaches(queryClient, session, {
					id: auth.user.id,
					isAdmin: true,
				});
			}
			onClose();
			void navigate({ to: "/sessions/$sessionId", params: { sessionId: session.id } });
		} catch (err) {
			setLaunchError(err);
		}
	};

	return (
		<>
			{launchError !== undefined && <ErrorText error={launchError} />}
			<Button
				type="button"
				size="sm"
				className="w-full"
				disabled={createSession.isPending || defaultsLoading}
				onClick={() => void handlePlanUpgrade()}
				data-testid="crhs-plan-upgrade"
			>
				{createSession.isPending ? t`Creating upgrade session…` : t`Plan upgrade`}
			</Button>
		</>
	);
}

/**
 * Admin-only sidebar action beside the brand row: quietly checks for a newer crhs release and
 * opens a popover whose primary button launches an upgrade-planning session.
 */
export function CrhsUpgradeMenuAction() {
	const { t } = useLingui();
	const auth = useAuth();
	const isAdmin = auth.user?.kind === "admin";
	const [open, setOpen] = useState(false);

	const updateCheck = useUpdateCheck(isAdmin);
	const refresh = useRefreshUpdateCheck();

	if (!isAdmin) return null;

	const data = updateCheck.data;
	const hasUpdate = data?.hasUpdate === true && data.latestVersion !== null;
	const busy = refresh.isPending || updateCheck.isFetching;

	const triggerLabel = hasUpdate ? t`Update available: v${data.latestVersion ?? ""}` : t`Check for updates`;

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				render={
					<button
						type="button"
						data-testid="crhs-update-trigger"
						aria-label={triggerLabel}
						title={triggerLabel}
						className={cn(
							"absolute top-2.5 right-1.5 flex size-6 items-center justify-center rounded-md transition-colors hover:bg-sidebar-accent group-data-[collapsible=icon]:hidden",
							hasUpdate
								? "text-amber-500 hover:text-amber-600 dark:text-amber-400 dark:hover:text-amber-300"
								: "text-muted-foreground opacity-60 hover:opacity-100",
						)}
					/>
				}
			>
				<span className="relative flex items-center justify-center">
					<ArrowUpCircleIcon className="size-4" />
					{hasUpdate && (
						<span
							data-testid="crhs-update-dot"
							className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-amber-500"
						/>
					)}
				</span>
			</PopoverTrigger>
			<PopoverContent side="right" align="start" className="w-72 gap-3 p-3">
				<div className="flex items-start justify-between gap-2">
					<PopoverHeader>
						<PopoverTitle>{t`ClusterRightHand`}</PopoverTitle>
						<p className="text-xs text-muted-foreground">
							{t`Current version`}: {versionLabel(data?.currentVersion ?? CRH_VERSION)}
						</p>
					</PopoverHeader>
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						disabled={busy}
						onClick={() => refresh.mutate()}
						aria-label={t`Refresh update status`}
						data-testid="crhs-update-refresh"
					>
						<RefreshCwIcon className={cn("size-3.5", busy && "animate-spin")} />
					</Button>
				</div>

				{updateCheck.isPending && !data ? (
					<p className="text-xs text-muted-foreground" data-testid="crhs-update-loading">
						{t`Checking for updates…`}
					</p>
				) : hasUpdate && data.latestVersion ? (
					<div className="flex flex-col gap-2.5">
						<div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs">
							<p className="font-medium text-foreground">
								{t`New release available`}: v{data.latestVersion}
							</p>
							{data.releaseUrl && (
								<a
									href={data.releaseUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="mt-1 inline-flex items-center gap-1 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
								>
									<span>{t`View release notes`}</span>
									<ExternalLinkIcon className="size-3" />
								</a>
							)}
						</div>

						{open && <UpgradeLaunchButton data={data} onClose={() => setOpen(false)} />}
					</div>
				) : data?.status === "not_a_release" ? (
					<p className="text-xs text-muted-foreground">{t`Development builds do not check for releases.`}</p>
				) : data?.status === "disabled" ? (
					<p className="text-xs text-muted-foreground">{t`Release checks are disabled by server configuration.`}</p>
				) : data?.status === "error" || updateCheck.isError || refresh.isError ? (
					<p className="text-xs text-destructive" data-testid="crhs-update-error">
						{data?.warning ??
							(refresh.isError
								? errorMessage(refresh.error)
								: updateCheck.isError
									? errorMessage(updateCheck.error)
									: t`Could not check for updates.`)}
					</p>
				) : (
					<p className="text-xs text-muted-foreground">{t`You are on the latest release.`}</p>
				)}

				{data?.status === "ok" && data.warning && <p className="text-xs text-muted-foreground">{data.warning}</p>}
			</PopoverContent>
		</Popover>
	);
}
