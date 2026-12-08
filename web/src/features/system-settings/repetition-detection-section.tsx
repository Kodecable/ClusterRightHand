import type { SystemSettings } from "@crh/api";
import { zodResolver } from "@hookform/resolvers/zod";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { CheckboxField } from "@/components/form";
import { useSaveSystemSettings } from "./api";
import { applyServerFieldErrors } from "./form";
import { NumberField, SettingsSection } from "./section-form";

function formValues(settings: SystemSettings["repetitionDetection"]) {
	return {
		...settings,
		minChars: String(settings.minChars),
		minPeriod: String(settings.minPeriod),
		maxPeriod: String(settings.maxPeriod),
		repeats: String(settings.repeats),
	};
}

export function RepetitionDetectionSection({
	settings,
	defaults,
}: {
	settings: SystemSettings;
	defaults: SystemSettings;
}) {
	const { t } = useLingui();
	const save = useSaveSystemSettings();
	const [error, setError] = useState<unknown>();
	const schema = useMemo(() => {
		const count = (min: number) =>
			z
				.string()
				.refine(
					(value) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= min,
					t`Enter a whole number of ${min} or more.`,
				);
		return z
			.object({
				enabled: z.boolean(),
				checkReasoning: z.boolean(),
				checkText: z.boolean(),
				minChars: count(1),
				minPeriod: count(1),
				maxPeriod: count(1),
				repeats: count(2),
			})
			.refine((values) => Number(values.maxPeriod) >= Number(values.minPeriod), {
				path: ["maxPeriod"],
				message: t`Maximum period must be at least the minimum period.`,
			});
	}, [t]);
	type Values = z.infer<typeof schema>;
	const form = useForm<Values>({
		resolver: zodResolver(schema),
		defaultValues: formValues(settings.repetitionDetection),
	});
	const submit = form.handleSubmit(async (values) => {
		setError(undefined);
		try {
			const next = await save.mutateAsync({
				repetitionDetection: {
					...values,
					minChars: Number(values.minChars),
					minPeriod: Number(values.minPeriod),
					maxPeriod: Number(values.maxPeriod),
					repeats: Number(values.repeats),
				},
			});
			form.reset(formValues(next.repetitionDetection));
		} catch (failure) {
			setError(
				applyServerFieldErrors<Values>(failure, form.setError, {
					"repetitionDetection.enabled": "enabled",
					"repetitionDetection.checkReasoning": "checkReasoning",
					"repetitionDetection.checkText": "checkText",
					"repetitionDetection.minChars": "minChars",
					"repetitionDetection.minPeriod": "minPeriod",
					"repetitionDetection.maxPeriod": "maxPeriod",
					"repetitionDetection.repeats": "repeats",
				}),
			);
		}
	});
	const numberFields = [
		{ name: "minChars", label: t`Characters before checking`, min: 1 },
		{ name: "minPeriod", label: t`Minimum period in characters`, min: 1 },
		{ name: "maxPeriod", label: t`Maximum period in characters`, min: 1 },
		{ name: "repeats", label: t`Identical repeats required`, min: 2 },
	] as const;

	return (
		<SettingsSection
			title={<Trans>Repetition detection</Trans>}
			description={
				<Trans>Stop a model response when its output repeats and retry using the session's usual retry policy.</Trans>
			}
			onSubmit={submit}
			busy={save.isPending}
			dirty={form.formState.isDirty}
			error={error}
			testId="repetition-detection-section"
		>
			<CheckboxField control={form.control} name="enabled" label={<Trans>Enable repetition detection</Trans>} />
			<CheckboxField control={form.control} name="checkReasoning" label={<Trans>Check model reasoning</Trans>} />
			<CheckboxField control={form.control} name="checkText" label={<Trans>Check response text</Trans>} />
			<div className="grid gap-3 sm:grid-cols-2">
				{numberFields.map(({ name, label, min }) => (
					<NumberField
						key={name}
						control={form.control}
						name={name}
						label={label}
						min={min}
						description={<Trans>Default: {defaults.repetitionDetection[name]}.</Trans>}
					/>
				))}
			</div>
		</SettingsSection>
	);
}
