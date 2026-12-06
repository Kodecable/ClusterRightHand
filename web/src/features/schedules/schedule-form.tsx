import type { AvailableModel, ModelRef, RulePreset, ScheduleReportOn } from "@crh/api";
import { zodResolver } from "@hookform/resolvers/zod";
import type { I18n } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import { type ReactNode, useId, useMemo } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { ErrorText } from "@/components/error-state";
import { CheckboxField, FieldShell, FormActions, TextareaField, TextField } from "@/components/form";
import { ModelSelect } from "@/components/model-select";
import { RulePresetSelect } from "@/components/rule-preset-select";
import { ThinkingLevelSelect } from "@/components/thinking-level-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useChannelAccounts } from "@/features/channels/api";
import { useDebouncedValue } from "@/hooks/use-debounced";
import { formatDateTimeNumeric } from "@/lib/format";
import {
	availableModel,
	defaultModelThinkingLevel,
	supportedThinkingLevels,
	withThinkingLevel,
} from "@/lib/thinking-level";
import { useSchedulePreview } from "./api";
import {
	defaultTimezone,
	type ParsedSchedule,
	parseScheduleForm,
	rulePresetNoteText,
	type ScheduleFormErrorCode,
	type ScheduleFormErrors,
	type ScheduleFormState,
	scheduleFormErrorText,
} from "./scheduleForm";

const TIMEZONES = [
	"UTC",
	"Europe/Berlin",
	"Europe/London",
	"Asia/Shanghai",
	"Asia/Tokyo",
	"America/New_York",
	"America/Chicago",
	"America/Los_Angeles",
	"Australia/Sydney",
];

/** The initial form values for a new schedule or an existing one. */
export function scheduleFormStateOf(schedule?: {
	name: string;
	prompt: string;
	model: ModelRef;
	rulePreset: RulePreset | null;
	tokenBudget: number | null;
	cron: string;
	timezone: string;
	catchUp: boolean;
	enabled: boolean;
	report?: { accountId: string; on: ScheduleReportOn } | null;
}): ScheduleFormState {
	return {
		name: schedule?.name ?? "",
		prompt: schedule?.prompt ?? "",
		model: schedule?.model,
		rulePreset: schedule?.rulePreset ?? "ask",
		tokenBudget:
			schedule?.tokenBudget === null || schedule?.tokenBudget === undefined ? "" : String(schedule.tokenBudget),
		cron: schedule?.cron ?? "0 9 * * *",
		timezone: schedule?.timezone ?? defaultTimezone(),
		catchUp: schedule?.catchUp ?? false,
		enabled: schedule?.enabled ?? true,
		reportAccountId: schedule?.report?.accountId ?? null,
		reportOn: schedule?.report?.on ?? "always",
	};
}

/**
 * The form's schema reuses the pure validator so the page, the component tests
 * and the server agree on what a valid schedule is; only the message text is
 * translated here.
 */
function buildSchema(i18n: I18n) {
	return z
		.object({
			name: z.string(),
			prompt: z.string(),
			model: z.custom<ModelRef | undefined>(),
			rulePreset: z.enum(["ask", "auto_review", "yolo"]),
			tokenBudget: z.string(),
			cron: z.string(),
			timezone: z.string(),
			catchUp: z.boolean(),
			enabled: z.boolean(),
			reportAccountId: z.string().nullable(),
			reportOn: z.enum(["always", "failure", "success"]),
		})
		.superRefine((values, context) => {
			const parsed = parseScheduleForm(values);
			if (!("errors" in parsed)) return;
			for (const [field, code] of Object.entries(parsed.errors)) {
				context.addIssue({
					code: "custom",
					path: [field],
					message: scheduleFormErrorText(i18n, code as ScheduleFormErrorCode),
				});
			}
		});
}

/**
 * The form shared by "New schedule" and the detail page (doc/design/scheduling.md "Schedule model"):
 * name, prompt, model, rule preset, budget, the cron and timezone with a
 * live preview, catch-up and enabled.
 */
export function ScheduleForm({
	initial,
	models,
	submitLabel,
	busy = false,
	error,
	onSubmit,
	children,
}: {
	initial: ScheduleFormState;
	models: AvailableModel[];
	submitLabel: ReactNode;
	busy?: boolean;
	error?: unknown;
	onSubmit: (input: ParsedSchedule) => void;
	children?: ReactNode;
}) {
	const { t, i18n } = useLingui();
	const prefix = useId();
	const id = (key: string) => `${prefix}-${key}`;
	const schema = useMemo(() => buildSchema(i18n), [i18n]);

	const form = useForm<ScheduleFormState>({
		resolver: zodResolver(schema),
		defaultValues: {
			...initial,
			model:
				initial.model === undefined
					? undefined
					: withThinkingLevel(
							initial.model,
							initial.model.thinkingLevel ?? defaultModelThinkingLevel(models, initial.model),
						),
		},
	});
	const model = useWatch({ control: form.control, name: "model" });
	const chosenModel = availableModel(models, model);
	const thinkingLevels = supportedThinkingLevels(models, model);
	const rulePreset = useWatch({ control: form.control, name: "rulePreset" });
	const cron = useWatch({ control: form.control, name: "cron" });
	const timezone = useWatch({ control: form.control, name: "timezone" });
	const reportAccountId = useWatch({ control: form.control, name: "reportAccountId" });
	const accounts = useChannelAccounts();
	const accountRows = accounts.data?.accounts ?? [];
	const debouncedCron = useDebouncedValue(cron.trim(), 300);
	const debouncedTimezone = useDebouncedValue(timezone.trim(), 300);
	const preview = useSchedulePreview(debouncedCron, debouncedTimezone);

	const submit = form.handleSubmit((values) => {
		const parsed = parseScheduleForm(values);
		if ("input" in parsed) onSubmit(parsed.input);
	});

	const fieldError = (field: keyof ScheduleFormErrors | "rulePreset"): string | undefined => {
		const code = form.formState.errors[field]?.message;
		return typeof code === "string" ? code : undefined;
	};
	const rulePresetNote = rulePresetNoteText(i18n, rulePreset);

	return (
		<form onSubmit={submit} className="grid gap-3" noValidate data-testid="schedule-form">
			<TextField control={form.control} name="name" label={t`Name`} placeholder={t`Nightly check`} />
			<TextareaField
				control={form.control}
				name="prompt"
				label={t`Prompt`}
				rows={5}
				placeholder={t`What the new session should do`}
			/>
			<div className="grid gap-3 sm:grid-cols-2">
				<FieldShell id={id("model")} label={t`Model`} error={fieldError("model")}>
					<Controller
						control={form.control}
						name="model"
						render={({ field }) => (
							<ModelSelect
								id={id("model")}
								models={models}
								value={field.value}
								onChange={(next) => field.onChange(withThinkingLevel(next, defaultModelThinkingLevel(models, next)))}
							/>
						)}
					/>
				</FieldShell>
				<FieldShell id={id("thinkingLevel")} label={t`Thinking level`}>
					<ThinkingLevelSelect
						id={id("thinkingLevel")}
						model={chosenModel}
						levels={thinkingLevels}
						value={model?.thinkingLevel ?? defaultModelThinkingLevel(models, model)}
						disabled={model === undefined}
						onChange={(level) => {
							if (model !== undefined) form.setValue("model", withThinkingLevel(model, level), { shouldDirty: true });
						}}
					/>
				</FieldShell>
				<FieldShell id={id("rulePreset")} label={t`Rule preset`} error={fieldError("rulePreset")}>
					<Controller
						control={form.control}
						name="rulePreset"
						render={({ field }) => (
							<RulePresetSelect id={id("rulePreset")} value={field.value} onChange={(next) => field.onChange(next)} />
						)}
					/>
				</FieldShell>
			</div>
			{rulePresetNote !== null && <p className="text-sm text-warn">{rulePresetNote}</p>}

			<FieldShell id={id("tokenBudget")} label={t`Token budget`} error={fieldError("tokenBudget")}>
				<Input
					id={id("tokenBudget")}
					inputMode="numeric"
					placeholder={t`unlimited`}
					{...form.register("tokenBudget")}
				/>
			</FieldShell>

			<div className="grid gap-3 sm:grid-cols-2" data-testid="schedule-report-fields">
				<FieldShell id={id("reportAccountId")} label={t`Report to`}>
					<Controller
						control={form.control}
						name="reportAccountId"
						render={({ field }) => (
							<Select
								value={field.value ?? "none"}
								onValueChange={(next) => field.onChange(next === "none" ? null : next)}
								disabled={accountRows.length === 0}
							>
								<SelectTrigger id={id("reportAccountId")} className="w-full">
									<SelectValue>
										{(selected: string | null) => {
											if (selected === null || selected === "none") return t`None`;
											const account = accountRows.find((row) => row.id === selected);
											return account === undefined
												? t`None`
												: `${account.displayName ?? account.platformUserId} (${account.channelName})`;
										}}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="none">{t`None`}</SelectItem>
									{accountRows.map((account) => (
										<SelectItem key={account.id} value={account.id}>
											{account.displayName ?? account.platformUserId} ({account.channelName})
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						)}
					/>
				</FieldShell>
				<FieldShell id={id("reportOn")} label={t`Send timing`}>
					<Controller
						control={form.control}
						name="reportOn"
						render={({ field }) => (
							<Select
								value={field.value}
								onValueChange={(next) => {
									if (typeof next === "string") field.onChange(next as ScheduleReportOn);
								}}
								disabled={reportAccountId === null}
							>
								<SelectTrigger id={id("reportOn")} className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="always">{t`Always`}</SelectItem>
									<SelectItem value="failure">{t`Only on failure`}</SelectItem>
									<SelectItem value="success">{t`Only on success`}</SelectItem>
								</SelectContent>
							</Select>
						)}
					/>
				</FieldShell>
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<TextField
					control={form.control}
					name="cron"
					label={t`Cron`}
					placeholder="*/5 * * * *"
					description={t`Five fields: minute hour day-of-month month day-of-week, in the chosen IANA timezone.`}
				/>
				<FieldShell id={id("timezone")} label={t`Timezone`} error={fieldError("timezone")}>
					<Input id={id("timezone")} list={`${prefix}-timezones`} {...form.register("timezone")} />
					<datalist id={`${prefix}-timezones`}>
						{TIMEZONES.map((tz) => (
							<option key={tz} value={tz} />
						))}
					</datalist>
				</FieldShell>
			</div>

			<div role="status" aria-label={t`Expected triggers`} className="min-h-5 text-sm">
				{preview.isError ? (
					<ErrorText error={preview.error} />
				) : preview.data ? (
					preview.data.length === 0 ? (
						<span className="text-muted-foreground">{t`No upcoming runs`}</span>
					) : (
						<div className="grid gap-1 text-muted-foreground">
							<p>{t`Expected to fire at:`}</p>
							<ul className="grid gap-0.5 pl-4 font-mono text-xs">
								{preview.data.map((time) => (
									<li key={time} data-testid="schedule-preview-time">
										{formatDateTimeNumeric(time)}
									</li>
								))}
								<li aria-hidden="true">……</li>
							</ul>
						</div>
					)
				) : (
					<span className="text-muted-foreground">{t`Expected to fire at: –`}</span>
				)}
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<CheckboxField control={form.control} name="catchUp" label={t`Catch up a missed trigger immediately`} />
				<CheckboxField control={form.control} name="enabled" label={t`Enabled`} />
			</div>

			<ErrorText error={error} />
			{Object.keys(form.formState.errors).length > 0 && <ErrorText error={t`Check the highlighted fields.`} />}
			<FormActions>
				{children}
				<Button type="submit" disabled={busy}>
					{submitLabel}
				</Button>
			</FormActions>
		</form>
	);
}
