/**
 * Runtime schemas for the terminal subsystem (doc/design/pty.md): the terminal view, the create and
 * resize bodies, the in-memory rule approvals and the signature wait.
 *
 * A terminal is memory-only: crhs keeps a copy of what crha holds, rebuilt from the node's `pty.list`
 * after a crhs restart. The id is a UUIDv7 chosen by crhs at open.
 */
import { z } from "zod";
import { ApprovalAlwaysAllowSchema, ApprovalHostSchema, ApprovalRequestSchema } from "./approval-request.ts";
import { PendingAuthorizationSchema, TaskAuthorizationRejectionSchema } from "./authorizations.ts";
import { ErrorResponseSchema } from "./common.ts";
import { ReviewVerdictSchema } from "./policy.ts";

/** The maximum accepted rows or columns, as crha validates them. */
export const PTY_MAX_SIZE = 1000;

export const PtySizeSchema = z
	.object({
		rows: z.number().int().min(1).max(PTY_MAX_SIZE),
		cols: z.number().int().min(1).max(PTY_MAX_SIZE),
	})
	.meta({ id: "PtySize" });

/**
 * A terminal's state. `pending` covers the wait for a rule approval, authorization, or `pty.open`
 * in flight; `awaiting_guest` waits for `crhu` to claim and confirm a guest invite; `running` and
 * `exited` are the object's own states.
 */
export const PtyStateSchema = z.enum(["pending", "awaiting_guest", "running", "exited"]).meta({
	id: "PtyState",
	description: "pending while opening, awaiting_guest while waiting for crhu, then running or exited.",
});

/** The host of a terminal: a managed crha node or a temporary guest crhu process. */
export const PtyHostSchema = z
	.discriminatedUnion("kind", [
		z.object({
			kind: z.literal("node"),
			nodeId: z.string(),
			nodeName: z.string().nullable().describe("The node's name, when it could be read."),
		}),
		z.object({
			kind: z.literal("guest"),
			guestId: z.string(),
			phase: z.enum(["invited", "claimed", "joined"]),
			inviteExpiresAt: z.string(),
			claimDeadline: z.string().nullable().describe("Confirmation deadline once claimed; null while invited."),
			connected: z.boolean().describe("Whether the guest control connection is currently online."),
			hostname: z.string().nullable().describe("Untrusted hostname reported by crhu."),
			clientAddress: z.string().nullable(),
			crhuVersion: z.string().nullable(),
			claimConflict: z.boolean().describe("True when a consumed invite secret was reused by another client."),
		}),
	])
	.meta({ id: "PtyHost" });

/** One WebUI viewer attached to a terminal. */
export const PtyViewerSchema = z
	.object({
		id: z.string().describe("The attach connection's id, stable for its lifetime."),
		userId: z.string(),
		username: z.string().nullable(),
		clientAddress: z.string().nullable().describe("The client address crhs saw, when it knew one."),
		attachedAt: z.string(),
	})
	.meta({ id: "PtyViewer" });

/**
 * A rule approval waiting for the user (doc/design/pty.md "Rules"): an agent's open, write or resize
 * that the session's rules judged `require-approval`. It lives in memory with the terminal. The
 * terminal's screen is Auto Review's context on the server and is deliberately not part of this view.
 */
export const PtyApprovalSchema = z
	.object({
		id: z.string(),
		method: z
			.enum(["pty.create", "pty.io", "guest.pty.create", "guest.pty.io"])
			.describe("The rule method the request was judged under."),
		privileged: z.boolean(),
		argv: z.array(z.string()).describe("For pty.create: the command the terminal would run."),
		input: z.string().nullable().describe("For pty.io: the text the agent would type, clipped."),
		keys: z.array(z.string()).describe("For pty.io: the named keys the agent would send."),
		createdAt: z.string(),
		attempt: z.number().optional().describe("For pty.create: the pty.open attempt the request belongs to."),
		review: ReviewVerdictSchema.optional().describe(
			"Auto Review's verdict when it escalated the request, so the panel shows its risk and reason; absent when no review ran.",
		),
		alwaysAllow: z.array(ApprovalAlwaysAllowSchema).describe("The server-built always-allow candidates."),
	})
	.meta({ id: "PtyApproval" });

/** One terminal as crhs holds it. */
export const PtyViewSchema = z
	.object({
		id: z.string(),
		host: PtyHostSchema,
		userId: z.string().describe("The person the terminal belongs to."),
		username: z.string().nullable(),
		privileged: z.boolean(),
		argv: z.array(z.string()).describe("The command; empty means the identity's login shell."),
		size: PtySizeSchema.nullable().describe("Null while awaiting a guest that will report its own initial size."),
		title: z
			.string()
			.describe(
				"The title the program set through OSC 0/2, sanitized (control characters removed, whitespace folded, at most 256 characters). Untrusted text: it is the page heading but never replaces the node in the tab or meta line.",
			),
		state: PtyStateSchema,
		exitCode: z.number().nullable().describe("The exit code once exited; null while it runs."),
		creatingSessionId: z.string().nullable().describe("The session whose agent opened it; null for a person."),
		sessionIds: z.array(z.string()).describe("The sessions associated with it, in association order."),
		idleTimeoutMs: z.number().nullable().describe("The idle timeout; null for a person-opened terminal."),
		openedAt: z.string(),
		endedAt: z.string().nullable(),
		lastActivityAt: z.string(),
		viewers: z.array(PtyViewerSchema),
		authorization: PendingAuthorizationSchema.nullable().describe(
			"The signature wait of a privileged terminal, when one waits; null otherwise.",
		),
		authorizationPhase: z
			.enum(["preparing", "waiting", "ended"])
			.nullable()
			.describe("The signature wait's phase; null when no authorization is involved."),
		rejection: TaskAuthorizationRejectionSchema.nullable(),
		approval: PtyApprovalSchema.nullable().describe("The rule approval waiting for the user, if any."),
		approvalRequest: ApprovalRequestSchema.nullable().describe(
			'The same approval as one compact request, for the shared decision panel (doc/design/access-control.md "Approvals").',
		),
	})
	.meta({ id: "PtyView" });

/**
 * One terminal approval as the approvals API lists it: the terminal it belongs to and the same compact
 * request every other waiting item carries (doc/design/access-control.md "Approvals"). `rootSessionId`
 * is the tree the acting session belongs to, which the session dock filters by; a privileged terminal's
 * signature wait uses the same item with a request whose phase is `awaiting_signature`.
 */
export const PtyApprovalItemSchema = z
	.object({
		terminalId: z.string(),
		host: ApprovalHostSchema,
		userId: z.string(),
		username: z.string().nullable(),
		rootSessionId: z.string().describe("The root session of the acting session's tree."),
		createdAt: z.string(),
		request: ApprovalRequestSchema,
	})
	.meta({ id: "PtyApprovalItem" });

/** `GET /api/ptys`: whether the subsystem is on and the terminals the caller may see. */
export const PtyListResponseSchema = z
	.object({
		enabled: z.boolean().describe("False hides the Terminals page and the agent tools."),
		terminals: z.array(PtyViewSchema),
	})
	.meta({ id: "PtyListResponse" });

export const PtyResponseSchema = z
	.object({
		terminal: PtyViewSchema.meta({ id: "PtyTerminal" }),
		inviteUrl: z.string().optional().describe("One-time invite URL; returned only on guest creation."),
		inviteExpiresAt: z.string().optional().describe("ISO timestamp when the invite expires."),
	})
	.meta({ id: "PtyResponse" });

/** `POST /api/ptys/{id}/invite`: reissue a guest terminal's one-time invite URL. */
export const PtyInviteResponseSchema = z
	.object({
		terminal: PtyViewSchema.meta({ id: "PtyInviteTerminal" }),
		inviteUrl: z.string(),
		inviteExpiresAt: z.string(),
	})
	.meta({ id: "PtyInviteResponse" });

/** `POST /api/ptys`: a person opens a node terminal or creates a guest terminal invite. */
export const PtyCreateBodySchema = z
	.union([
		z.object({
			target: z.literal("node").optional(),
			node: z.string().describe("A node id or name the caller has access to."),
			argv: z
				.array(z.string().min(1))
				.max(64)
				.optional()
				.describe("The command; omitted runs the identity's login shell."),
			privileged: z.boolean().optional().describe("Open it in the privileged mode, after its authorization."),
			size: PtySizeSchema.optional(),
		}),
		z.object({
			target: z.literal("guest"),
			size: PtySizeSchema.optional(),
		}),
	])
	.meta({ id: "PtyCreateBody" });

/** `POST /api/ptys/{id}/resize`: a terminal's one size changes only here or through an agent. */
export const PtyResizeBodySchema = PtySizeSchema.meta({ id: "PtyResizeBody" });

/**
 * `POST /api/ptys/{id}/approval`: the user's answer to a rule approval, through the same body every other
 * approval decision takes (`ApprovalBodySchema`). The route is described by `PtyView` and `PtyApprovalItem`.
 */

/** `GET /api/ptys/{id}/authorization`: the phase of the signature wait and its planned options. */
export const PtyAuthorizationResponseSchema = z
	.object({
		phase: z.enum(["preparing", "waiting", "ended"]),
		authorization: PendingAuthorizationSchema.nullable(),
	})
	.meta({ id: "PtyAuthorizationResponse" });

/** `GET /api/ptys/enabled`: whether the Terminals page and the agent tools exist. */
export const PtyEnabledSchema = z.object({ enabled: z.boolean() }).meta({ id: "PtyEnabled" });

/** `POST /api/ptys/{id}/authorization/reject`: the owner declines to sign. */
export const PtyRejectAuthorizationBodySchema = z
	.object({ reason: z.string().max(2000).optional().describe("Why the owner declined to sign.") })
	.meta({ id: "PtyRejectAuthorizationBody" });

/** The envelope of the terminal routes' expected failures. */
export const PtyErrorResponseSchema = ErrorResponseSchema;

/** The fields a terminal's owner or an administrator may change through the API. */
export type PtyApprovalItem = z.infer<typeof PtyApprovalItemSchema>;
export type PtyHost = z.infer<typeof PtyHostSchema>;
export type PtyCreateBody = z.infer<typeof PtyCreateBodySchema>;
export type PtyInviteResponse = z.infer<typeof PtyInviteResponseSchema>;
export type PtyResizeBody = z.infer<typeof PtyResizeBodySchema>;
export type PtyAuthorizationResponse = z.infer<typeof PtyAuthorizationResponseSchema>;
export type PtyEnabled = z.infer<typeof PtyEnabledSchema>;
export type PtyRejectAuthorizationBody = z.infer<typeof PtyRejectAuthorizationBodySchema>;
