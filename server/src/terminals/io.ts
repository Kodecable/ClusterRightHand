/**
 * Terminal data plane (doc/design/pty.md): sizing, input buffering/resending, emulator wiring,
 * `pty_read`/`pty_watch`/`pty_scan_style`, WebUI viewer attachment/broadcasting, and
 * offset-resumed data connections (`PtyWire`).
 */
import type { TransportCiphers } from "@crh/noise";
import { PTY_STREAM_LOST } from "@crh/protocol";
import type { WebSocket } from "ws";
import type { Audit } from "../audit/audit.ts";
import type { SessionUser } from "../auth/sessions.ts";
import type { Cluster } from "../cluster/cluster.ts";
import { getServerLogger } from "../logging/logging.ts";
import { newId } from "../util/id.ts";
import { tailUtf8 } from "../util/text.ts";
import { PtyWire } from "./connection.ts";
import { type StyleScanResult, type StyleScanTarget, TerminalScreen } from "./emulator.ts";
import type { GuestHub } from "./guest-hub.ts";
import {
	type GuestId,
	type NodeId,
	type Terminal,
	type TerminalCloseReason,
	type TerminalDataConnection,
	TerminalError,
	type TerminalRead,
	type Viewer,
} from "./types.ts";

const log = getServerLogger("terminals");

/** How many bytes of sent input crhs keeps to resend on a data-connection reconnect. */
export const INPUT_BUFFER_BYTES = 64 * 1024;
/** The newest output bytes one `pty_read` or `pty_watch` returns. */
export const OUTPUT_READ_BYTES = 40 * 1024;
/** A viewer socket holding more than this in its write buffer is dropped (`slow`). */
export const VIEWER_BUFFER_BYTES = 4 * 1024 * 1024;

/** What one `pty_watch` reports: why it ended, and the reading a `pty_read` would have returned. */
export interface WatchResult {
	reason: "timeout" | "keyword" | "bell" | "exited" | "closed" | "session_stopped";
	keyword?: string;
	/** Absent when the terminal is gone by the time the watch ends: there is nothing left to read. */
	read?: TerminalRead;
}

export interface TerminalIoOptions {
	cluster: Cluster;
	audit: Audit | undefined;
	guestHub: () => GuestHub | undefined;
	maybeRetireExited: (terminal: Terminal) => void;
	closeTerminal: (terminal: Terminal, reason: TerminalCloseReason, options: { send: boolean; audit: boolean }) => void;
}

export function closeViewer(viewer: Viewer, reason: string): void {
	try {
		if (viewer.socket.readyState === 1) {
			viewer.socket.send(JSON.stringify({ type: "closed", reason }), () => viewer.socket.close(1000, "closed"));
		} else {
			viewer.socket.terminate();
		}
	} catch {
		try {
			viewer.socket.terminate();
		} catch {}
	}
}

function recordInput(terminal: Terminal, bytes: Uint8Array): void {
	terminal.inputSent += bytes.length;
	if (bytes.length >= INPUT_BUFFER_BYTES) {
		terminal.inputBuffer = bytes.slice(bytes.length - INPUT_BUFFER_BYTES);
		terminal.inputStart = terminal.inputSent - terminal.inputBuffer.length;
		return;
	}
	let buffer = new Uint8Array(terminal.inputBuffer.length + bytes.length);
	buffer.set(terminal.inputBuffer);
	buffer.set(bytes, terminal.inputBuffer.length);
	if (buffer.length > INPUT_BUFFER_BYTES) {
		terminal.inputStart += buffer.length - INPUT_BUFFER_BYTES;
		buffer = buffer.slice(buffer.length - INPUT_BUFFER_BYTES);
	}
	terminal.inputBuffer = buffer;
}

function isConnectionError(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "ConnectionError";
}

export class TerminalIo {
	readonly #options: TerminalIoOptions;

	constructor(options: TerminalIoOptions) {
		this.#options = options;
	}

	/**
	 * Feeds the headless emulator's answers to terminal queries into the terminal's input stream,
	 * and propagates OSC title changes to viewers.
	 */
	wireEmulatorAnswers(terminal: Terminal): void {
		const screen = terminal.screen;
		if (!screen) return;
		const encoder = new TextEncoder();
		screen.onData((data) => {
			if (terminal.state !== "running") return;
			if (terminal.host.kind === "guest" && terminal.host.localAttached) return;
			void this.write(terminal, encoder.encode(data)).catch((err: unknown) => {
				if (err instanceof TerminalError) return;
				log.error("sending a terminal emulator answer failed: {error}", { error: err });
			});
		});
		screen.onTitleChange((title) => {
			if (terminal.title === title) return;
			terminal.title = title;
			terminal.lastActivityAt = Date.now();
			this.broadcastState(terminal);
		});
	}

	/** Changes the terminal's one size; attaching never resizes it (doc/design/pty.md "The terminal object"). */
	async resize(terminal: Terminal, rows: number, cols: number): Promise<void> {
		if (terminal.closing) throw new TerminalError("closed", "the terminal was closed");
		if (rows < 1 || cols < 1 || rows > 1000 || cols > 1000) {
			throw new TerminalError("invalid_size", "rows and cols must be between 1 and 1000");
		}
		if (terminal.state === "exited") throw new TerminalError("exited", "the terminal has exited");
		if (terminal.rows === rows && terminal.cols === cols) return;
		terminal.rows = rows;
		terminal.cols = cols;
		if (terminal.screen) {
			terminal.screen.resize(rows, cols);
		} else {
			terminal.screen = new TerminalScreen(rows, cols);
			this.wireEmulatorAnswers(terminal);
		}
		terminal.lastActivityAt = Date.now();
		if (terminal.state === "running") {
			if (terminal.host.kind === "node") {
				const link = this.#options.cluster.terminalNodeLink(terminal.host.nodeId);
				if (link) {
					try {
						await link.peer.request("pty.resize", { ptyId: terminal.id, rows, cols }, { timeoutMs: 10_000 });
					} catch (err) {
						if (!isConnectionError(err)) throw err;
					}
				}
			} else {
				const hub = this.#options.guestHub();
				if (hub) {
					try {
						await hub.resize(terminal.host.guestId, terminal.id, rows, cols);
					} catch (err) {
						if (!isConnectionError(err)) throw err;
					}
				}
			}
		}
		this.broadcastState(terminal);
	}

	/** Writes input as a viewer or an agent types it, preserving arrival order. */
	async write(terminal: Terminal, bytes: Uint8Array): Promise<void> {
		if (terminal.state !== "running") throw new TerminalError("not_running", "the terminal is not running");
		const connection = terminal.connection;
		if (!connection) throw new TerminalError("not_connected", "the terminal has no data connection");
		terminal.bytesIn += bytes.length;
		terminal.lastActivityAt = Date.now();
		recordInput(terminal, bytes);
		try {
			await connection.send(bytes);
		} catch {
			throw new TerminalError("not_connected", "the terminal's data connection ended");
		}
	}

	/** The terminal's shown screen. */
	async screen(
		terminal: Terminal,
	): Promise<{ text: string; cursor: { row: number; col: number }; rows: number; cols: number }> {
		if (!terminal.screen) throw new TerminalError("not_running", "the terminal has no screen yet");
		return terminal.screen.screen();
	}

	/** `pty_scan_style`: scans 1-based rows or columns on the visible screen and returns merged style spans. */
	async scanStyle(terminal: Terminal, targets: readonly StyleScanTarget[]): Promise<StyleScanResult> {
		if (!terminal.screen) throw new TerminalError("not_running", "the terminal has no screen yet");
		const screen = terminal.screen;
		await screen.whenIdle();
		if (terminal.screen !== screen) throw new TerminalError("not_running", "the terminal closed");
		const rows = screen.terminal.rows;
		const cols = screen.terminal.cols;
		for (const target of targets) {
			if (target.axis === "row" && (target.index < 1 || target.index > rows)) {
				throw new TerminalError("invalid_argument", `row ${target.index} is out of range (1..${rows})`);
			}
			if (target.axis === "col" && (target.index < 1 || target.index > cols)) {
				throw new TerminalError("invalid_argument", `col ${target.index} is out of range (1..${cols})`);
			}
		}
		return screen.scanStyleNow(targets);
	}

	/** `pty_read` and `pty_watch`: the newest output since this session's marks, then the screen. */
	async read(terminal: Terminal, sessionId: string, options: { matched?: boolean } = {}): Promise<TerminalRead> {
		if (!terminal.screen) throw new TerminalError("not_running", "the terminal has no screen yet");
		const screen = terminal.screen;
		await screen.whenIdle();
		if (terminal.screen !== screen) throw new TerminalError("not_running", "the terminal closed");
		const snapshot = await screen.screen();
		if (terminal.screen !== screen) throw new TerminalError("not_running", "the terminal closed");
		if (screen.alternate) {
			const now = screen.cursorNow();
			terminal.cursors.set(sessionId, { read: now, scan: now });
			return { output: "", screen: snapshot, truncated: false, droppedBytes: 0, lost: false, alternate: true };
		}
		const marks = terminal.cursors.get(sessionId) ?? { read: screen.cursorNow(), scan: screen.cursorNow() };
		const { text: pending, next, lost } = screen.readSince(marks.read);
		const output = tailUtf8(pending, OUTPUT_READ_BYTES);
		const droppedBytes = Buffer.byteLength(pending, "utf8") - Buffer.byteLength(output, "utf8");
		const scan = options.matched === true || droppedBytes === 0 ? next : marks.scan;
		terminal.cursors.set(sessionId, { read: next, scan });
		return { output, screen: snapshot, truncated: droppedBytes > 0, droppedBytes, lost, alternate: false };
	}

	/** `pty_watch`: blocks until keyword, BEL, timeout, exit/close, or session stop. */
	async watch(
		terminal: Terminal,
		sessionId: string,
		options: { timeoutMs: number; keywords: readonly string[]; bell: boolean; signal?: AbortSignal },
	): Promise<WatchResult> {
		const initial = terminal.screen;
		if (!initial) throw new TerminalError("not_running", "the terminal has no screen yet");
		await initial.whenIdle();
		if (terminal.screen !== initial) throw new TerminalError("not_running", "the terminal closed");
		const keywords = options.keywords.filter((keyword) => keyword !== "");
		const longest = keywords.length === 0 ? 0 : Math.max(...keywords.map((keyword) => keyword.length));
		const marks = terminal.cursors.get(sessionId) ?? { read: initial.cursorNow(), scan: initial.cursorNow() };
		let cursor = marks.scan;
		let checkedGen = -1;
		let bells = initial.bellCount;
		const startedAt = Date.now();
		return new Promise<WatchResult>((resolve) => {
			let done = false;
			let timer: NodeJS.Timeout | undefined;
			let offAlternate: (() => void) | undefined;
			const finish = (reason: WatchResult["reason"], keyword?: string) => {
				if (done) return;
				done = true;
				cleanup();
				void this.read(terminal, sessionId, { matched: true }).then(
					(read) => resolve({ reason, ...(keyword === undefined ? {} : { keyword }), read }),
					() => resolve({ reason, ...(keyword === undefined ? {} : { keyword }) }),
				);
			};
			const onAbort = () => finish("session_stopped");
			const cleanup = () => {
				if (timer) clearTimeout(timer);
				terminal.watches.delete(key);
				options.signal?.removeEventListener("abort", onAbort);
				offAlternate?.();
			};
			const key = newId();
			const check = () => {
				if (done) return;
				const current = terminal.screen;
				if (!current) return finish("closed");
				if (terminal.closing) return finish("closed");
				if (terminal.state === "exited") return finish("exited");
				if (options.bell && current.bellCount > bells) return finish("bell");
				bells = current.bellCount;
				if (current.alternate) {
					if (longest > 0) {
						const text = current.screenTextNow();
						for (const keyword of keywords) {
							if (text.includes(keyword)) return finish("keyword", keyword);
						}
					}
				} else if (longest > 0 && current.normalGen !== checkedGen) {
					checkedGen = current.normalGen;
					const { text, next } = current.readSince(cursor, longest - 1);
					for (const keyword of keywords) {
						if (text.includes(keyword)) return finish("keyword", keyword);
					}
					cursor = next;
				}
				if (Date.now() - startedAt >= options.timeoutMs) finish("timeout");
			};
			offAlternate = initial.onAlternateChange(() => {
				checkedGen = -1;
				check();
			});
			timer = setTimeout(() => finish("timeout"), options.timeoutMs);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			terminal.watches.set(key, check);
			if (options.signal?.aborted) finish("session_stopped");
			else check();
		});
	}

	/** Attaches a WebUI viewer: the first frame is the serialized screen, then live output. */
	async attachViewer(
		terminal: Terminal,
		user: SessionUser,
		socket: WebSocket,
		clientAddress: string | null,
		options: { cancelled?: () => boolean } = {},
	): Promise<Viewer> {
		const cancelled = options.cancelled ?? (() => false);
		if (cancelled()) throw new TerminalError("closed", "the attachment was revoked");
		const viewer: Viewer = {
			id: newId(),
			userId: user.userId,
			username: user.username,
			clientAddress,
			attachedAt: new Date().toISOString(),
			socket,
			ready: false,
			pending: [],
		};
		const snapshot = terminal.screen ? await terminal.screen.snapshot() : "";
		if (cancelled()) throw new TerminalError("closed", "the attachment was revoked");
		if (socket.readyState !== 1) throw new TerminalError("closed", "the viewer disconnected");
		if (terminal.closing) throw new TerminalError("closed", "the terminal closed");
		viewer.ready = true;
		terminal.viewers.set(viewer.id, viewer);
		this.sendJson(socket, { type: "snapshot", data: snapshot, rows: terminal.rows, cols: terminal.cols });
		for (const bytes of viewer.pending.splice(0)) this.#sendBinary(viewer, bytes);
		this.broadcastState(terminal);
		this.#options.audit?.record({
			actor: { type: "user", id: user.userId, onBehalfOfUserId: user.userId },
			action: "pty.attached",
			target: { type: "pty", id: terminal.id },
			detail: { viewer: viewer.id, client_address: clientAddress },
		});
		if (terminal.state === "exited") {
			this.sendJson(socket, { type: "exited", exitCode: terminal.exitCode ?? -1, reason: "exited" });
		}
		return viewer;
	}

	/** Detaches a viewer; an exited terminal may close now that nobody watches it. */
	detachViewer(terminal: Terminal, viewer: Viewer): void {
		if (!terminal.viewers.delete(viewer.id)) return;
		this.broadcastState(terminal);
		this.#options.audit?.record({
			actor: { type: "user", id: viewer.userId, onBehalfOfUserId: viewer.userId },
			action: "pty.detached",
			target: { type: "pty", id: terminal.id },
			detail: { viewer: viewer.id, client_address: viewer.clientAddress },
		});
		this.#options.maybeRetireExited(terminal);
	}

	broadcastState(terminal: Terminal): void {
		const frame = {
			type: "state",
			rows: terminal.rows,
			cols: terminal.cols,
			title: terminal.title,
			state: terminal.state,
			viewers: [...terminal.viewers.values()].map((viewer) => ({
				id: viewer.id,
				userId: viewer.userId,
				username: viewer.username,
				clientAddress: viewer.clientAddress,
				attachedAt: viewer.attachedAt,
			})),
		};
		for (const viewer of terminal.viewers.values()) this.sendJson(viewer.socket, frame);
	}

	sendJson(socket: WebSocket, value: unknown): void {
		if (socket.readyState === 1) socket.send(JSON.stringify(value));
	}

	acceptDataConnection(
		terminal: Terminal,
		hostId: NodeId | GuestId,
		ws: WebSocket,
		ciphers: TransportCiphers,
		init: { ptyId: string; inputReceived: number },
	): void {
		const screen = terminal.screen;
		if (!screen) {
			try {
				ws.close(1008, "unknown terminal");
			} catch {}
			return;
		}
		if (init.inputReceived < terminal.inputStart || init.inputReceived > terminal.inputSent) {
			this.#abortStream(terminal, ws, ciphers);
			return;
		}
		terminal.connection?.close();
		let wire: PtyWire | null = null;
		const connection: TerminalDataConnection = {
			hostId,
			ptyId: terminal.id,
			close: () => {
				wire?.close("closed");
			},
			send: async (bytes) => {
				if (!wire) throw new Error("terminal data connection closed");
				await wire.send(bytes);
			},
		};
		wire = new PtyWire(ws, ciphers, {
			onData: (bytes) => {
				if (terminal.screen !== screen) return;
				terminal.bytesOut += bytes.length;
				terminal.outputReceived += bytes.length;
				terminal.lastActivityAt = Date.now();
				screen.write(bytes);
				this.#broadcastOutput(terminal, bytes);
				for (const check of [...terminal.watches.values()]) check();
				void screen.whenIdle().then(() => {
					for (const check of [...terminal.watches.values()]) check();
				});
			},
			onEnd: () => {},
			onAbort: (code) => {
				if (code === PTY_STREAM_LOST) {
					this.#options.closeTerminal(terminal, "stream_lost", { send: true, audit: true });
				}
			},
			onClose: () => {
				if (terminal.connection === connection) terminal.connection = null;
			},
		});
		if (terminal.state !== "exited" && init.inputReceived < terminal.inputSent) {
			const missing = terminal.inputBuffer.subarray(init.inputReceived - terminal.inputStart);
			if (missing.length > 0) {
				void wire.send(missing).catch(() => {});
			}
		}
		if (!wire.closed) terminal.connection = connection;
	}

	#broadcastOutput(terminal: Terminal, bytes: Uint8Array): void {
		for (const viewer of [...terminal.viewers.values()]) {
			if (!viewer.ready) {
				viewer.pending.push(bytes);
				continue;
			}
			if (viewer.socket.readyState === 1 && viewer.socket.bufferedAmount > VIEWER_BUFFER_BYTES) {
				this.detachViewer(terminal, viewer);
				closeViewer(viewer, "slow");
				continue;
			}
			this.#sendBinary(viewer, bytes);
		}
	}

	#sendBinary(viewer: Viewer, bytes: Uint8Array): void {
		if (viewer.socket.readyState !== 1) return;
		viewer.socket.send(bytes, { binary: true });
	}

	#abortStream(terminal: Terminal, ws: WebSocket, ciphers: TransportCiphers): void {
		const wire = new PtyWire(ws, ciphers, {
			onData: () => {},
			onEnd: () => {},
			onAbort: () => {},
			onClose: () => {},
		});
		void wire.abort(PTY_STREAM_LOST).finally(() => {
			this.#options.closeTerminal(terminal, "stream_lost", { send: true, audit: true });
		});
	}
}
