/**
 * The terminal subsystem's internal types (doc/design/pty.md): the copy crhs holds of one terminal,
 * the offsets of its two byte streams, the viewer and data-connection bookkeeping, and the in-memory
 * rule approvals.
 *
 * Nothing here is persisted: a terminal lives in crha's memory and in crhs's copy, and the two must
 * agree on what exists and where the streams continue, or the terminal is closed.
 */
import type { AuthorizationOption, PtyApproval, PtyViewer } from "@crh/api";
import type { DataFrame } from "@crh/protocol";
import type { WebSocket } from "ws";
import { UserError } from "../util/errors.ts";
import type { ScreenCursor, ScreenSnapshot, TerminalScreen } from "./emulator.ts";

declare const NODE_ID_BRAND: unique symbol;
declare const GUEST_ID_BRAND: unique symbol;

/** Branded managed-node ID: compile-time isolation from guest IDs. */
export type NodeId = string & { readonly [NODE_ID_BRAND]: never };
/** Branded guest session ID: compile-time isolation from node IDs. */
export type GuestId = string & { readonly [GUEST_ID_BRAND]: never };

export function asNodeId(id: string): NodeId {
	return id as NodeId;
}

export function asGuestId(id: string): GuestId {
	return id as GuestId;
}

/** The host of a terminal: a managed crha node or an ephemeral crhu guest process. */
export type TerminalHost =
	| { kind: "node"; nodeId: NodeId; nodeName: string | null }
	| {
			kind: "guest";
			guestId: GuestId;
			phase: "invited" | "claimed" | "joined";
			inviteExpiresAt: number;
			/** Confirmation deadline once claimed; null while invited. */
			claimDeadline: number | null;
			/** Whether the guest control connection is online. */
			connected: boolean;
			/** Untrusted metadata recorded after claim. */
			hostname: string | null;
			clientAddress: string | null;
			crhuVersion: string | null;
			/** True when a consumed invite secret was reused by another client. */
			claimConflict: boolean;
			/** True when crhu has a real local TTY attached (suppresses headless emulator query answers). */
			localAttached: boolean;
	  };

/** The host of a terminal approval request. */
export type TerminalApprovalHost =
	| { kind: "node"; nodeId: NodeId; nodeName: string | null }
	| { kind: "guest"; guestId: GuestId; hostname: string | null };

/** The terminal's state: `pending` while opening, `awaiting_guest` while waiting for crhu. */
export type TerminalState = "pending" | "awaiting_guest" | "running" | "exited";

/** Every way a terminal ends; the close reason travels in `pty.closed` and in `pty.close`. */
export type TerminalCloseReason =
	| "manual"
	| "idle"
	| "exited"
	| "session_deleted"
	| "crha_restarted"
	| "crhs_restarted"
	| "stream_lost"
	| "disabled"
	| "node_removed"
	| "node_access_revoked"
	| "user_removed"
	| "helper_lost"
	| "guest_expired"
	| "guest_declined"
	| "guest_aborted"
	| "guest_lost";

/** The stored authorization state of an opening privileged terminal, in the same shape a task records. */
export interface TerminalAuthorization {
	options: AuthorizationOption[];
	crhsRejected: { window: number | null } | null;
	rejectedBefore: string | null;
	attempt: number;
	lastRejection: { code: string; message: string; attempt: number; at: string } | null;
	/** The path the last `pty.open` used; null until one was sent. */
	path: "crhs" | "user" | null;
	updatedAt: string;
}

/** One WebUI viewer attached to a terminal. */
export interface Viewer extends PtyViewer {
	readonly socket: WebSocket;
	/** False while the first snapshot is being built; output is buffered, never sent before it. */
	ready: boolean;
	/** Output that arrived before the snapshot was sent. */
	pending: Uint8Array[];
}

/**
 * Where a rule approval stands (doc/design/pty.md "Rules"): `reviewing` while Auto Review judges it — not the
 * user's yet, so no surface lists it and a decision is refused — and `awaiting_user` when it is.
 */
export type ApprovalPhase = "reviewing" | "awaiting_user";

/** A rule approval waiting for the user on one terminal. */
export interface TerminalApproval extends PtyApproval {
	/** The acting session whose tool call waits; its root is the request's source. */
	readonly sessionId: string;
	/** Reviewing, or waiting for the user. */
	phase: ApprovalPhase;
	/** Resolves when the user or Auto Review settles the request. */
	resolve: (decision: ApprovalOutcome) => void;
}

export interface ApprovalOutcome {
	decision: "approved" | "rejected";
	by?: TerminalApprovalDecision["by"];
	reason?: string;
}

/**
 * How a terminal approval ended, kept on the terminal so a chat card can name the decider after the
 * in-memory approval is gone (the terminal itself may outlive it).
 */
export interface TerminalApprovalDecision {
	decision: "approved" | "rejected";
	by: { type: "user" | "system"; id: string };
	reason?: string;
	at: string;
}

/**
 * Where one session stands on a terminal's output (doc/design/pty.md "Agent tools"). `read` is where the next
 * reading starts; `scan` is where the next keyword match starts. They differ because a reading keeps the newest
 * output and drops the oldest, while a keyword in the dropped part must still match: a read that dropped output
 * leaves `scan` behind. Each is a {@link ScreenCursor}: the screen's top when it was taken plus the screen lines
 * already delivered, so a line redrawn after a reading comes back in its final form.
 */
export interface TerminalMarks {
	read: ScreenCursor;
	scan: ScreenCursor;
}

/**
 * What one `pty_read` or `pty_watch` returns (doc/design/pty.md "Agent tools"): the newest output written since
 * this session's last reading, then the screen. Both tools return it, so a keyword a watch ends on is in the text
 * the next read would have returned, and neither can hide output from the other.
 */
export interface TerminalRead {
	/** The newest output since this session's last reading, capped; empty on the alternate screen. */
	output: string;
	/** The screen as it is now, always returned: the program's picture is not in the output log. */
	screen: ScreenSnapshot;
	/** The oldest output was dropped to fit: this reading carries only the newest part. */
	truncated: boolean;
	/** How many bytes of the oldest output this reading dropped. */
	droppedBytes: number;
	/** Output was lost from the log before this session's reading started. */
	lost: boolean;
	/** A full-screen program holds the alternate screen, so its drawing is the screen and not readable output. */
	alternate: boolean;
}

/** One accepted terminal data connection. */
export interface TerminalDataConnection {
	hostId: NodeId | GuestId;
	ptyId: string;
	close(): void;
	/** Sends output bytes to the host, preserving order with the other writers. */
	send(bytes: Uint8Array): Promise<void>;
}

/** The terminal object crhs keeps. */
export interface Terminal {
	readonly id: string;
	host: TerminalHost;
	userId: string;
	username: string | null;
	privileged: boolean;
	argv: string[];
	rows: number | null;
	cols: number | null;
	/** The sanitized title the program set through OSC 0/2; untrusted, empty until it sets one. */
	title: string;
	createdBySessionId: string | null;
	/** Associated sessions, in association order. */
	sessionIds: string[];
	/** The idle timeout; null for a person-opened terminal. */
	idleTimeoutMs: number | null;
	/** crhs's clock at open (unix milliseconds). */
	readonly openedAt: number;
	state: TerminalState;
	exitCode: number | null;
	/** Why the process side ended; the close audit uses it after the retention. */
	exitReason: "exited" | "helper_lost" | null;
	endedAt: number | null;
	lastActivityAt: number;
	scrollbackBytes: number;
	/** The headless emulator fed with the terminal's output; created on the first data connection. */
	screen: TerminalScreen | null;
	/** The current data connection; a newer one replaces it. */
	connection: TerminalDataConnection | null;
	viewers: Map<string, Viewer>;
	/** Bytes written to the PTY and bytes received from it, for the close audit. */
	bytesIn: number;
	bytesOut: number;
	/** Output bytes received and fed to the screen: where the output stream continues. */
	outputReceived: number;
	/** Input bytes handed to the node, the absolute count of distinct bytes. */
	inputSent: number;
	/** The absolute offset of the first byte still in inputBuffer. */
	inputStart: number;
	/** The most recent input bytes handed to the node, for resending what it did not receive. */
	inputBuffer: Uint8Array;
	/** The authorization of an opening privileged terminal; null for an ordinary one. */
	authorization: TerminalAuthorization | null;
	/** The rule approval currently waiting, if any. */
	approval: TerminalApproval | null;
	/** How the last rule approval ended, for the chat card that showed it; null until one is decided. */
	approvalDecision: TerminalApprovalDecision | null;
	/** The running `pty_watch` calls, by tool call key; each callback re-checks its conditions. */
	watches: Map<string, () => void>;
	/** Where each session stands on the terminal's output: see {@link TerminalMarks}. */
	cursors: Map<string, TerminalMarks>;
	/** A tool call waiting for the open to finish; settled when the terminal runs or fails. */
	openWaiter: { resolve: () => void; reject: (err: Error) => void } | null;
	/** The tool call key that opened it, when an agent did; a replayed call finds it again. */
	callKey: string | null;
	/** The failure of an opening terminal, so an await sees why it never ran. */
	openError: Error | null;
	/** When the terminal became idle, per the idle rules; null while it is not idle. */
	idleSince: number | null;
	/** Set once the terminal started closing, so a second close is a no-op. */
	closing: boolean;
}

/** What a session may do with a terminal, as the tools and the API check it. */
export interface TerminalAccess {
	terminal: Terminal;
	/** The caller created the terminal or is associated with it. */
	session: boolean;
	/** The caller is the terminal's user or an administrator. */
	manage: boolean;
}

/** Structured rejection metadata on a TerminalError so tools format it without re-capturing outcomes or sentinel strings. */
export interface TerminalRejection {
	by?: TerminalApprovalDecision["by"];
	reason?: string;
}

/** A refusal the terminal subsystem returns; a UserError so tools render its code and the API maps its status. */
export class TerminalError extends UserError {
	declare readonly code: string;
	readonly rejection?: TerminalRejection;

	constructor(code: string, message: string, rejection?: TerminalRejection) {
		super(message, code);
		this.name = "TerminalError";
		if (rejection !== undefined) this.rejection = rejection;
	}
}

/** The frame a data connection sends; kept next to the type for the connection module. */
export type PtyFrame = DataFrame;
