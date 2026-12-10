import type { LogKind } from "@crh/api";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMemo, useState } from "react";
import { CodeText } from "@/components/code-text";
import { EmptyState } from "@/components/empty-state";
import { ErrorState } from "@/components/error-state";
import { Page } from "@/components/page";
import { PageHeader } from "@/components/page-header";
import { PageSkeleton } from "@/components/skeletons";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useServerLogs } from "./api";

/**
 * In-memory server and HTTP access logs (administrators only) for deployment debugging.
 */
export function LogsPage() {
	const { t } = useLingui();
	const [kind, setKind] = useState<LogKind>("app");
	const [filter, setFilter] = useState("");
	const logs = useServerLogs(kind);

	const filteredLines = useMemo(() => {
		const lines = logs.data ?? [];
		const q = filter.trim().toLowerCase();
		if (!q) return lines.map((line) => line.text);
		return lines.filter((line) => line.text.toLowerCase().includes(q)).map((line) => line.text);
	}, [logs.data, filter]);

	const text = useMemo(() => filteredLines.join("\n"), [filteredLines]);

	return (
		<Page width="full" data-testid="logs-page">
			<PageHeader
				title={<Trans>Server logs</Trans>}
				description={t`In-memory 1024-line log buffer, for deployment debugging only.`}
			/>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<Tabs value={kind} onValueChange={(v) => setKind(v as LogKind)}>
					<TabsList>
						<TabsTrigger value="app">
							<Trans>Application</Trans>
						</TabsTrigger>
						<TabsTrigger value="access">
							<Trans>HTTP access</Trans>
						</TabsTrigger>
					</TabsList>
				</Tabs>

				<Input
					value={filter}
					onChange={(e) => setFilter(e.target.value)}
					placeholder={t`Filter lines…`}
					aria-label={t`Filter log lines`}
					className="w-56"
				/>
			</div>

			{logs.isError ? (
				<ErrorState error={logs.error} retry={() => void logs.refetch()} />
			) : !logs.data ? (
				<PageSkeleton />
			) : filteredLines.length === 0 ? (
				<EmptyState
					title={<Trans>No log lines</Trans>}
					description={
						filter.trim()
							? t`No buffered log lines match the current filter.`
							: t`No buffered log lines have been recorded yet.`
					}
				/>
			) : (
				<CodeText
					text={text}
					maxLines={0}
					label={kind === "access" ? t`HTTP access` : t`Application`}
					preClassName="max-h-[68vh] whitespace-pre"
				/>
			)}
		</Page>
	);
}
