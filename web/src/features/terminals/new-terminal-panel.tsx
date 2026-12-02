import type { PtyCreateBody, PtySize, PtyView } from "@crh/api";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { EntityPicker } from "@/components/entity-picker";
import { FieldShell } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogFooter, DialogScrollArea } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorMessage } from "@/lib/api/client";
import { splitArgv } from "@/lib/argv";
import { useCreateTerminal } from "./api";

/** crha's largest accepted rows or columns (doc/design/pty.md "The terminal object"). */
const MAX_DIMENSION = 1000;
/** The API's most argv entries. */
const MAX_ARGV = 64;

function parseDimension(value: string): number | undefined {
	if (value.trim() === "") return undefined;
	const number = Number(value);
	return Number.isInteger(number) && number >= 1 && number <= MAX_DIMENSION ? number : Number.NaN;
}

/**
 * Creating a terminal (doc/design/webui.md "Terminals page", "Session tools"): pick an active crha node,
 * optionally a command (split like a shell line), the privileged mode and a size. The panel is the dialog's
 * body, so it owns the form and its footer, and it never navigates: the host decides where the new terminal
 * goes — its page from the terminals page, a dock tab from the session tools column.
 */
export function NewTerminalPanel({
	onClose,
	onCreated,
	submitLabel,
}: {
	onClose: () => void;
	/** The created terminal; `sized` says the form asked for rows and columns, so a dock must not fit it itself. */
	onCreated: (terminal: PtyView, sized: boolean) => void;
	submitLabel?: React.ReactNode;
}) {
	const { t } = useLingui();
	const create = useCreateTerminal();
	const [nodeId, setNodeId] = useState("");
	const [command, setCommand] = useState("");
	const [privileged, setPrivileged] = useState(false);
	const [rows, setRows] = useState("");
	const [cols, setCols] = useState("");
	const [error, setError] = useState<string>();
	const [fieldErrors, setFieldErrors] = useState<{ command?: string; size?: string }>({});

	const submit = async () => {
		setError(undefined);
		setFieldErrors({});
		const nextErrors: { command?: string; size?: string } = {};
		if (nodeId === "") {
			setError(t`Choose a node.`);
			return;
		}
		const argv = splitArgv(command);
		if (argv.length > MAX_ARGV) {
			nextErrors.command = t`A command has at most ${MAX_ARGV} arguments.`;
		} else if (argv.some((argument) => argument === "")) {
			nextErrors.command = t`Remove the empty argument.`;
		}
		const parsedRows = parseDimension(rows);
		const parsedCols = parseDimension(cols);
		if (Number.isNaN(parsedRows) || Number.isNaN(parsedCols)) {
			nextErrors.size = t`Enter whole numbers from 1 to ${MAX_DIMENSION}.`;
		} else if ((parsedRows === undefined) !== (parsedCols === undefined)) {
			nextErrors.size = t`Give both rows and columns, or neither.`;
		}
		if (Object.keys(nextErrors).length > 0) {
			setFieldErrors(nextErrors);
			return;
		}
		const size: PtySize | undefined =
			parsedRows !== undefined && parsedCols !== undefined ? { rows: parsedRows, cols: parsedCols } : undefined;
		const body: PtyCreateBody = {
			node: nodeId,
			...(argv.length > 0 ? { argv } : {}),
			...(privileged ? { privileged: true } : {}),
			...(size === undefined ? {} : { size }),
		};
		try {
			const terminal = await create.mutateAsync(body);
			onClose();
			onCreated(terminal, size !== undefined);
		} catch (caught) {
			setError(errorMessage(caught));
		}
	};

	return (
		<form
			className="flex min-h-0 flex-1 flex-col"
			data-testid="new-terminal-panel"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
		>
			<DialogScrollArea className="mx-0 my-0 grid flex-1 content-start gap-3 px-4 py-4">
				<FieldShell id="new-terminal-node" label={<Trans>Node</Trans>}>
					<EntityPicker
						kind="terminalNode"
						id="new-terminal-node"
						label={t`Node`}
						includeDisabled={false}
						value={nodeId === "" ? null : nodeId}
						onChange={(id) => setNodeId(id ?? "")}
						disabled={create.isPending}
						testId="new-terminal-node-picker"
					/>
				</FieldShell>
				<FieldShell
					id="new-terminal-command"
					label={<Trans>Command</Trans>}
					description={
						<Trans>Leave empty for the login shell. Arguments are split like a shell line; quotes group words.</Trans>
					}
					error={fieldErrors.command}
				>
					<Input
						id="new-terminal-command"
						value={command}
						disabled={create.isPending}
						placeholder={t`e.g. top -d 5`}
						onChange={(event) => setCommand(event.target.value)}
					/>
				</FieldShell>
				<div className="flex items-start gap-2">
					<Checkbox
						id="new-terminal-privileged"
						className="mt-0.5"
						checked={privileged}
						disabled={create.isPending}
						onCheckedChange={(checked) => setPrivileged(Boolean(checked))}
					/>
					<Label htmlFor="new-terminal-privileged">
						<Trans>Run in the privileged mode</Trans>
					</Label>
				</div>
				<div className="flex flex-wrap items-start gap-3">
					<FieldShell id="new-terminal-rows" label={<Trans>Rows</Trans>} error={fieldErrors.size} className="w-28">
						<Input
							id="new-terminal-rows"
							inputMode="numeric"
							value={rows}
							disabled={create.isPending}
							placeholder={t`Default`}
							onChange={(event) => setRows(event.target.value)}
						/>
					</FieldShell>
					<FieldShell id="new-terminal-cols" label={<Trans>Columns</Trans>} className="w-28">
						<Input
							id="new-terminal-cols"
							inputMode="numeric"
							value={cols}
							disabled={create.isPending}
							placeholder={t`Default`}
							onChange={(event) => setCols(event.target.value)}
						/>
					</FieldShell>
				</div>
			</DialogScrollArea>
			{error !== undefined && error !== null && (
				<p role="alert" className="shrink-0 px-4 pb-3 text-sm text-danger">
					{error}
				</p>
			)}
			<DialogFooter className="mx-0 mb-0 rounded-none">
				<Button type="button" variant="outline" onClick={onClose} disabled={create.isPending}>
					<Trans>Cancel</Trans>
				</Button>
				<Button type="submit" disabled={create.isPending} aria-busy={create.isPending || undefined}>
					{submitLabel ?? <Trans>Open terminal</Trans>}
				</Button>
			</DialogFooter>
		</form>
	);
}
