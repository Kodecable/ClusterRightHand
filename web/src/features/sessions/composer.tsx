import type { SessionView } from "@crh/api";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ErrorText } from "@/components/error-state";
import { Textarea } from "@/components/ui/textarea";
import { useModels } from "@/features/settings/api";
import { useAuth } from "@/lib/session";
import { defaultModelThinkingLevel, withThinkingLevel } from "@/lib/thinking-level";
import { useAbortSession, useCompactSession, usePatchSession, useSendMessage, useSessionGoalCommand } from "./api";
import { AttachmentChips, AttachmentMenu, AttachmentPickerDialog, useComposerAttachments } from "./attachments";
import { SessionComposerFooter } from "./composer-footer";
import {
	ComposerShell,
	composerMessage,
	handleComposerKey,
	UnknownCommandHint,
	useTextareaAutosize,
} from "./composer-input";
import { ComposerMeta } from "./composer-meta";
import {
	executeFrontendSlashCommand,
	goalObjectiveArg,
	isFrontendSlashCommand,
	parseSlashCommand,
} from "./slash-commands";
import { useSlashCompletion } from "./slash-completion";

const COMMAND_NOT_SENT_HINT = msg`/{name}: {description} (not sent as a message)`;
const COMMAND_HINT = msg`/{name}: {description}`;

export interface ComposerProps {
	session: SessionView;
	/** There is something this session (or its tree) runs that Stop can end. */
	stoppable: boolean;
	onOpenGoal?: () => void;
}

/**
 * The message composer (doc/design/webui.md "Composer"): multiline, Enter sends and
 * Shift+Enter adds a line, the send is disabled while there is nothing to send
 * or no chat capability, and a running session can be aborted here.
 *
 * One composer per session: the form is keyed by the session id, so the draft,
 * the pending send and its error never carry over to the next session, and a
 * send that answers after the reader moved on cannot clear the new draft.
 */
export function Composer(props: ComposerProps) {
	return <ComposerForm key={props.session.id} {...props} />;
}

function ComposerForm({ session, stoppable, onOpenGoal }: ComposerProps) {
	const { t, i18n } = useLingui();
	const [text, setText] = useState("");
	// The server dedupes sends by request id, so a retry after a lost response
	// keeps the id of the unanswered attempt; only a success or a new text resets it.
	const [requestId, setRequestId] = useState<string>();
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const [maxHeight, setMaxHeight] = useState<number>();
	const send = useSendMessage(session.id);
	const compact = useCompactSession(session.id);
	const abort = useAbortSession(session.id);
	const goal = useSessionGoalCommand(session.id);
	const patch = usePatchSession(session.id);
	const models = useModels();
	const availableModels = models.data ?? [];
	const pending = send.isPending || compact.isPending || goal.isPending || patch.isPending;
	const canSetGoal = session.capabilities.configure && session.parentSessionId === null && session.scheduleId == null;
	const canChangePermission = session.capabilities.configure && session.parentSessionId === null;
	const auth = useAuth();
	// Only the session's owner may attach files; the server refuses anyone else too.
	const canAttach = auth.user !== null && auth.user.id === session.ownerUserId;
	const attachments = useComposerAttachments(canAttach ? auth.user?.username : undefined);
	const [pickerOpen, setPickerOpen] = useState(false);

	// The textarea grows with its content, but never past two fifths of the
	// session page's own height. That height does not depend on the composer, so
	// a taller draft cannot shrink the cap that limits it and feed the growth
	// back into itself; only the page is observed, so a streaming frame that
	// mutates rows deep inside the transcript does not force a layout here.
	useEffect(() => {
		const page = textareaRef.current?.closest<HTMLElement>('[data-testid="session-page"]') ?? null;
		let frame: number | null = null;

		const read = () => {
			const available = page?.clientHeight ?? window.innerHeight;
			const next = Math.max(36, Math.floor(available * 0.4));
			setMaxHeight((current) => (current === next ? current : next));
		};
		const schedule = () => {
			if (frame !== null) return;
			frame = requestAnimationFrame(() => {
				frame = null;
				read();
			});
		};
		const resize = new ResizeObserver(schedule);
		if (page !== null) resize.observe(page);
		read();
		window.addEventListener("resize", schedule);
		return () => {
			if (frame !== null) cancelAnimationFrame(frame);
			resize.disconnect();
			window.removeEventListener("resize", schedule);
		};
	}, []);

	useTextareaAutosize(textareaRef, text, maxHeight ?? Number.POSITIVE_INFINITY);

	const parsedCommand = parseSlashCommand(text);

	const submit = async () => {
		const message = composerMessage(text);
		if (message === "" || pending) return;
		// A command asks the server to act instead of sending a message; only an
		// exact registered name counts, so `/compactor` stays a normal message.
		const command = parseSlashCommand(text);
		if (command !== undefined) {
			// The failed send's error must not mask this command's own.
			send.reset();
			if (isFrontendSlashCommand(command.command.name)) {
				compact.reset();
				goal.reset();
				patch.reset();
				try {
					const result = await executeFrontendSlashCommand({
						name: command.command.name,
						args: command.args,
						canConfigure: session.capabilities.configure,
						canChangePermission,
						models: availableModels,
						currentModel: session.model,
						onModelChange: async (model) => {
							await patch.mutateAsync({
								model: withThinkingLevel(model, defaultModelThinkingLevel(availableModels, model)),
							});
						},
						onThinkingLevelChange: async (thinkingLevel) => {
							await patch.mutateAsync({
								model: { provider: session.model.provider, modelId: session.model.modelId, thinkingLevel },
							});
						},
						onRulePresetChange: async (rulePreset) => {
							await patch.mutateAsync({ rulePreset });
						},
						i18n,
					});
					if (!result.ok) {
						toast.error(result.message);
						return;
					}
					setText("");
					setRequestId(undefined);
				} catch {
					// `patch.error` is rendered below the input.
				}
				return;
			}
			if (command.command.name === "goal") {
				if (!canSetGoal) {
					toast.error(t`Only the owner of a regular root session can set its goal.`);
					return;
				}
				if (command.args === "") {
					onOpenGoal?.();
					setText("");
					return;
				}
				if (command.args === "pause") {
					compact.reset();
					goal.mutate(
						{ action: "pause" },
						{
							onSuccess: () => {
								setText("");
								setRequestId(undefined);
							},
						},
					);
					return;
				}
			} else {
				goal.reset();
				const instructions = command.args;
				compact.mutate(
					{ instructions: instructions === "" ? undefined : instructions },
					{
						onSuccess: ({ outcome }) => {
							setText("");
							if (outcome === "nothing") {
								toast.info(
									t`Nothing to compact yet: the most recent ~20k tokens of the conversation are always kept as they are.`,
								);
							} else if (outcome === "failed") {
								toast.error(t`Compaction failed.`);
							}
						},
					},
				);
				return;
			}
		}
		compact.reset();
		goal.reset();
		const id = requestId ?? crypto.randomUUID();
		setRequestId(id);
		send.mutate(
			{
				text: message,
				requestId: id,
				...(attachments.sendable.length > 0 ? { attachments: attachments.sendable } : {}),
			},
			{
				onSuccess: () => {
					setText("");
					setRequestId(undefined);
					attachments.clear();
				},
			},
		);
	};

	const completion = useSlashCompletion({
		text,
		textareaRef,
		onComplete: (draft) => {
			setText(draft);
			setRequestId(undefined);
		},
		onSubmit: () => void submit(),
		skillOwnerId: session.capabilities.chat && canAttach ? auth.user?.id : undefined,
		showCommands: true,
		showGoal: canSetGoal,
		showConfigCommands: session.capabilities.configure,
		showPermission: canChangePermission,
		models: availableModels,
		currentModel: session.model,
	});

	const stop = () => {
		abort.mutate();
	};

	if (!session.capabilities.chat) {
		return (
			<div className="shrink-0 border-t">
				<p
					className="mx-auto w-full max-w-(--session-column) px-3 py-2 text-sm text-muted-foreground"
					data-slot="composer-readonly"
				>
					<Trans>You have view access: the owner can let you send messages by sharing it for chat.</Trans>
				</p>
			</div>
		);
	}

	const error = send.error ?? compact.error ?? goal.error ?? patch.error;

	return (
		<ComposerShell
			inputId="composer-input"
			onSubmit={() => void submit()}
			after={<ComposerMeta session={session} />}
			onDropFiles={canAttach ? attachments.addFiles : undefined}
		>
			{canAttach && <AttachmentChips attachments={attachments} />}
			<Textarea
				ref={textareaRef}
				id="composer-input"
				data-testid="composer-input"
				rows={1}
				value={text}
				style={{ maxHeight, fieldSizing: "fixed" }}
				placeholder={t`/ for commands, Shift+Enter for a new line`}
				disabled={pending}
				{...completion.inputProps}
				onKeyDown={(event) => handleComposerKey(event, () => void submit(), completion.onKeyDown)}
				onPaste={(event) => {
					if (!canAttach) return;
					const files = [...event.clipboardData.files];
					if (files.length === 0) return;
					event.preventDefault();
					attachments.addFiles(files);
				}}
				onChange={(event) => {
					setText(event.target.value);
					completion.reset();
					// A new draft is a new message: a retry must not be deduped against the old one.
					setRequestId(undefined);
				}}
				className="min-h-9 resize-none overflow-y-auto rounded-none border-0 bg-transparent px-3 py-2 pr-2 shadow-none focus-visible:ring-0 dark:bg-transparent disabled:bg-transparent dark:disabled:bg-transparent"
			/>
			{completion.menu}
			{parsedCommand !== undefined && (
				<p className="px-3 pb-1 text-xs text-muted-foreground" data-testid="slash-hint">
					{i18n._({
						// A `/goal <objective>` is sent as the message that sets the goal; the other commands act
						// here instead of being sent (doc/design/agent-runtime.md "Session goals").
						...(canSetGoal && goalObjectiveArg(parsedCommand) !== undefined ? COMMAND_HINT : COMMAND_NOT_SENT_HINT),
						values: {
							name: parsedCommand.command.name,
							description: i18n._(parsedCommand.command.description),
						},
					})}
				</p>
			)}
			{completion.unknownCommand && <UnknownCommandHint />}
			{error !== null && error !== undefined && (
				<div className="px-3 pb-1">
					<ErrorText error={error} />
				</div>
			)}
			<div className="px-2 pb-1.5">
				<SessionComposerFooter
					session={session}
					stoppable={stoppable}
					sending={pending}
					sendDisabled={text.trim() === "" || attachments.busy || attachments.failures > 0}
					stopPending={abort.isPending}
					onStop={stop}
					attach={
						canAttach ? (
							<AttachmentMenu attachments={attachments} onChooseLibrary={() => setPickerOpen(true)} />
						) : undefined
					}
				/>
			</div>
			{canAttach && (
				<AttachmentPickerDialog
					open={pickerOpen}
					onOpenChange={setPickerOpen}
					onSelect={(files) => attachments.addLibraryFiles(files)}
				/>
			)}
		</ComposerShell>
	);
}
