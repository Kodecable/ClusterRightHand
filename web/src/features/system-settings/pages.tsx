import { Trans, useLingui } from "@lingui/react/macro";
import { ErrorState } from "@/components/error-state";
import { InternalLink } from "@/components/internal-link";
import { Page } from "@/components/page";
import { PageHeader } from "@/components/page-header";
import { Panel, SectionTitle } from "@/components/section";
import { PageSkeleton } from "@/components/skeletons";
import { useSystemSettings } from "./api";
import { AttachmentsSection, DirectoryCopySkillsSection, ImageCacheSection } from "./attachments-section";
import { GeneralSection } from "./general-section";
import { JobsSection } from "./jobs-section";
import { LibraryDefaultsSection } from "./library-section";
import { MetricsSection } from "./metrics-section";
import { PasskeysSection } from "./passkeys-section";
import { RepetitionDetectionSection } from "./repetition-detection-section";
import { RetentionSection } from "./retention-section";
import { SignInSection } from "./sign-in-section";
import { SigningKeysSection } from "./signing-keys-section";
import { TerminalsSection } from "./terminals-section";

/**
 * System settings (administrators only, doc/guide/reference/crhs-config.md "System settings"): the
 * low-frequency runtime settings and crhs's authorization signing keys. Each
 * section saves only its own values and applies without a restart.
 */
export function SystemSettingsPage() {
	const { t } = useLingui();
	const settings = useSystemSettings();

	if (settings.isError) {
		return (
			<Page width="detail" data-testid="system-settings-page">
				<PageHeader title={<Trans>System settings</Trans>} />
				<ErrorState error={settings.error} retry={() => void settings.refetch()} />
			</Page>
		);
	}
	if (!settings.data) {
		return (
			<Page width="detail" data-testid="system-settings-page">
				<PageSkeleton />
			</Page>
		);
	}

	return (
		<Page width="detail" data-testid="system-settings-page">
			<PageHeader
				title={<Trans>System settings</Trans>}
				description={t`Runtime settings for this crhs. A save applies without a restart and is recorded in the audit log.`}
			/>
			<Panel as="section" className="flex flex-wrap items-center justify-between gap-3">
				<div className="space-y-1">
					<SectionTitle>
						<Trans>Server logs</Trans>
					</SectionTitle>
					<p className="text-xs text-muted-foreground">
						<Trans>In-memory 1024-line log buffer, for deployment debugging only.</Trans>
					</p>
				</div>
				<InternalLink to="/logs" className="text-sm font-medium">
					<Trans>View logs</Trans>
				</InternalLink>
			</Panel>
			<GeneralSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<SignInSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<PasskeysSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<RetentionSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<LibraryDefaultsSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<AttachmentsSection settings={settings.data.settings} />
			<ImageCacheSection settings={settings.data.settings} />
			<DirectoryCopySkillsSection settings={settings.data.settings} />
			<TerminalsSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<JobsSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<RepetitionDetectionSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<MetricsSection settings={settings.data.settings} defaults={settings.data.defaults} />
			<SigningKeysSection />
		</Page>
	);
}
