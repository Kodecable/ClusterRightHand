/**
 * Wire types from doc/design/protocol.md. All field names are camelCase; the encoded
 * form is a fixed-length array in the order declared here, except Facts and the metrics
 * snapshot, the protocol's text-keyed maps.
 */
import {
	bool,
	bytes,
	type Codec,
	enumOf,
	field,
	type Infer,
	int,
	keyedMap,
	list,
	nullable,
	openName,
	SchemaError,
	sha256,
	text,
	textMap,
	tuple,
	uint,
	uint64,
	union,
} from "./schema.ts";

export const PROTOCOL_MAJOR = 1;
/**
 * An incompatible change bumps the major version and the Noise prologue, so a peer with another
 * major is refused at the handshake (doc/design/protocol.md "Version negotiation"). The minor version is
 * additive: new commands and events are negotiated through the handshake's `commands` field, new task
 * kinds through `hello.taskKinds`, and new methods, match types, roles and capabilities are open names.
 * Major 1 is the protocol of v0.4.0-rc.1, the first release under the compatibility rules
 * (doc/design/compatibility.md "Protocol"). Minor 1 adds the terminal names as optional names
 * (doc/design/protocol.md "Version negotiation"), minor 2 adds `metrics.collect`
 * (doc/design/metrics.md "crha nodes"), and minor 3 adds the guest terminal profile.
 */
export const PROTOCOL_MINOR = 3;

/**
 * The Noise prologue's version prefix, `"crh/"` followed by the major version
 * (doc/design/protocol.md "Handshake payloads"). The full prologue is this prefix followed by the server's
 * challenge, so a peer with another major fails the Noise handshake itself.
 */
export const NOISE_PROLOGUE_PREFIX = `crh/${PROTOCOL_MAJOR}`;

/**
 * crha names its major in the WebSocket request as the subprotocol `crh.<major>`, so crhs picks the
 * prologue and codec before the Noise handshake and refuses a major it does not serve with HTTP 426
 * (doc/design/protocol.md "The major in the clear").
 */
export const SUBPROTOCOL_PREFIX = "crh.";

/** The subprotocol that names `major`. */
export function subprotocolFor(major: number): string {
	return `${SUBPROTOCOL_PREFIX}${major}`;
}

/**
 * The major a `Sec-WebSocket-Protocol` header names: the major of the first `crh.<n>` entry, or
 * `undefined` when it names none or when that entry is malformed. A request must name its major; crhs
 * refuses one that does not like a major it does not serve.
 */
export function majorFromSubprotocols(header: string | undefined): number | undefined {
	const entries = (header ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.startsWith(SUBPROTOCOL_PREFIX));
	const first = entries[0];
	if (first === undefined) return undefined;
	const digits = first.slice(SUBPROTOCOL_PREFIX.length);
	if (!/^[1-9][0-9]{0,5}$/.test(digits)) return undefined;
	return Number(digits);
}

/**
 * The data connection's Noise prologue prefix, `"crh-data/1"` (doc/design/protocol.md "Data connections").
 * Its own prefix means a data handshake can never be taken for a control one, or the reverse.
 */
export const DATA_NOISE_PROLOGUE_PREFIX = "crh-data/1";

/**
 * A terminal's data connection has its own prologue prefix, `"crh-pty/1"`: a terminal handshake can
 * never be taken for a transfer's, or the reverse (doc/design/pty.md "crha").
 */
export const PTY_NOISE_PROLOGUE_PREFIX = "crh-pty/1";

/** Guest control connection Noise prologue prefix (`crh-guest/<major>`). */
export const GUEST_NOISE_PROLOGUE_PREFIX = `crh-guest/${PROTOCOL_MAJOR}`;

/** Guest terminal data connection Noise prologue prefix (`crh-guest-pty/<major>`). */
export const GUEST_PTY_NOISE_PROLOGUE_PREFIX = `crh-guest-pty/${PROTOCOL_MAJOR}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `s` is a canonical lowercase UUID. */
export function isUuid(s: string): boolean {
	return UUID_RE.test(s);
}

/** One data frame is at most this many bytes, so it fits a Noise message (doc/design/protocol.md "Data connections"). */
export const DATA_CHUNK_BYTES = 32 * 1024;

/** A data connection that delivers no frame for this long fails the transfer. */
export const DATA_IDLE_TIMEOUT_MS = 90_000;

// ---------------------------------------------------------------------------
// Handshake payloads (Noise IK messages, not frames)
// ---------------------------------------------------------------------------

/**
 * The `shells` fact: the sh and bash a node discovered when crha started. `bash` is text, null or
 * absent when the node has none; the encoder omits it (doc/design/protocol.md "Events").
 */
export interface Shells {
	sh: string;
	bash?: string | null;
}

const shellsMap = keyedMap<Shells>("shells", [
	{ wire: "sh", field: "sh", codec: text, required: true },
	{ wire: "bash", field: "bash", codec: nullable(text) },
]);

export const shellsCodec: Codec<Shells> = {
	name: shellsMap.name,
	encode(value) {
		// No bash is encoded as an absent key, not as null (doc/design/protocol.md "Events").
		return shellsMap.encode(value.bash === null ? { ...value, bash: undefined } : value);
	},
	decode(value) {
		return shellsMap.decode(value);
	},
};

/**
 * Facts is one of the protocol's map bodies (doc/design/protocol.md "Events"). hostname is required; every other
 * field is optional and absent when the node did not report it — absent means unknown, not empty.
 * Text keys a peer does not know are ignored; a non-text key is a decode error.
 */
export interface Facts {
	hostname: string;
	/**
	 * One line for people and models, such as "linux, amd64, Ubuntu 24.04.4 LTS". Never parsed: nothing may
	 * branch on it.
	 */
	platform?: string;
	/** Short sentences about the system for people and models ("Found apt."), at most 16 lines and 1 KiB. */
	hints?: string;
	notesPath?: string;
	clockOffsetMs?: number;
	shells?: Shells;
	/** Whether crhs may upgrade this node, and why not (doc/design/distribution.md "Who can self-upgrade"). */
	selfUpgrade?: SelfUpgrade;
	/** The upgrade log, read with an ordinary file.read (doc/design/distribution.md "Upgrade log and rollback"). */
	upgradeLogPath?: string;
}

/**
 * The `self_upgrade` fact. `reasons` are open names: a node may report a reason this crhs does not
 * know, which it shows as is.
 */
export interface SelfUpgrade {
	available: boolean;
	reasons: string[];
	/** The architecture of the crha binary the node needs (Go's GOARCH: amd64, arm64). */
	arch?: string;
}

export const selfUpgradeCodec = keyedMap<SelfUpgrade>("self_upgrade", [
	{ wire: "available", field: "available", codec: bool, required: true },
	{ wire: "reasons", field: "reasons", codec: list(openName("reason")), required: true },
	{ wire: "arch", field: "arch", codec: openName("arch") },
]);

export const factsCodec = keyedMap<Facts>("facts", [
	{ wire: "hostname", field: "hostname", codec: text, required: true },
	{ wire: "platform", field: "platform", codec: text },
	{ wire: "hints", field: "hints", codec: text },
	{ wire: "notes_path", field: "notesPath", codec: text },
	{ wire: "clock_offset_ms", field: "clockOffsetMs", codec: int },
	{ wire: "shells", field: "shells", codec: shellsCodec },
	{ wire: "self_upgrade", field: "selfUpgrade", codec: selfUpgradeCodec },
	{ wire: "upgrade_log_path", field: "upgradeLogPath", codec: text },
]);

export const enrollmentCodec = tuple([
	["tokenSecret", text],
	["hostname", text],
	["facts", factsCodec],
]);
export type Enrollment = Infer<typeof enrollmentCodec>;

export const handshakeInitCodec = tuple([
	["protocolMajor", uint],
	["protocolMinor", uint],
	["commands", list(text)],
	["crhaVersion", text],
	["clientTimeMs", int],
	["enroll", nullable(enrollmentCodec)],
]);
export type HandshakeInit = Infer<typeof handshakeInitCodec>;

export const handshakeResponseCodec = tuple([
	["protocolMajor", uint],
	["protocolMinor", uint],
	["commands", list(text)],
	["connectionId", text],
	["serverTimeMs", int],
	["nodeState", enumOf("active", "pending")],
	["nodeId", text],
]);
export type HandshakeResponse = Infer<typeof handshakeResponseCodec>;

// ---------------------------------------------------------------------------
// Shared bodies
// ---------------------------------------------------------------------------

export const errorCodec = tuple([
	["code", text],
	["message", text],
]);
export type WireError = Infer<typeof errorCodec>;
/** Protocol `Error` (named `WireError` here so it cannot shadow the global). */
export type Error = WireError;

export const outputAckCodec = tuple([
	["taskId", text],
	["offset", uint],
]);
export type OutputAck = Infer<typeof outputAckCodec>;

export const taskStatusCodec = tuple([
	["taskId", text],
	["state", enumOf("running", "exited", "unknown")],
	["outputEnd", uint],
]);
export type TaskStatus = Infer<typeof taskStatusCodec>;

// ---------------------------------------------------------------------------
// Task specs
// ---------------------------------------------------------------------------

export const inputRefCodec = tuple([
	["size", uint],
	["sha256", sha256],
]);
export type InputRef = Infer<typeof inputRefCodec>;

export const commandCodec = union(
	{
		argv: field("argv", list(text)),
		shell: field("shell", text),
	},
	{ untagged: true },
);
export type Command = Infer<typeof commandCodec>;

export const execSpecCodec = tuple([
	["command", commandCodec],
	["env", textMap],
	["cwd", text],
	["stdin", nullable(inputRefCodec)],
]);
export type ExecSpec = Infer<typeof execSpecCodec>;

export const editCodec = tuple([
	["oldText", text],
	["newText", text],
]);
export type Edit = Infer<typeof editCodec>;

/**
 * The page of a `file.read` is at most this many bytes, whole lines only
 * (doc/design/execution.md "Task types"): the node stops at the first line that would not fit.
 */
export const FILE_READ_MAX_BYTES = 50 * 1024;

/**
 * The entries of a `file.list` result must fit the `task.exit` frame, so the node stops listing
 * once their fields reach this many bytes and reports the result as truncated
 * (doc/design/protocol.md "Task results").
 */
export const FILE_LIST_MAX_BYTES = 32 * 1024;

/**
 * The crhs-side end of a transfer (doc/design/protocol.md "Data connections"): the node opens a data
 * connection to crhs for `transfer_id`, a random id crhs generates per dispatch attempt. The union
 * leaves room for presigned URLs and node-to-node endpoints.
 */
export const transferEndpointCodec = union({
	crhs: field("transferId", text),
});
export type TransferEndpoint = Infer<typeof transferEndpointCodec>;

/**
 * The largest requested file mode: the nine permission bits. Setuid, setgid and sticky are not
 * requestable; changing them needs an exec chmod under a `spec` authorization
 * (doc/design/execution.md "File tasks").
 */
export const MAX_FILE_MODE = 0o777;

function checkFileMode(value: number): number {
	const mode = uint.encode(value) as number;
	if (mode > MAX_FILE_MODE) throw new SchemaError(`file mode: above 0777: ${mode}`);
	return mode;
}

/** A requested file mode, at most the nine permission bits. */
export const fileModeCodec: Codec<number> = {
	name: "file mode",
	encode: checkFileMode,
	decode: checkFileMode,
};

const taskSpecBranches = {
	exec: execSpecCodec,
	"file.read": tuple([
		["path", text],
		["startLine", uint],
		["lineCount", uint],
	]),
	"file.write": tuple([
		["path", text],
		["content", inputRefCodec],
		["overwrite", bool],
		["mode", fileModeCodec],
		["owner", text],
		["group", text],
		["createParentDirs", bool],
	]),
	"file.push": tuple([
		["path", text],
		["size", uint],
		["sha256", sha256],
		["overwrite", bool],
		["mode", fileModeCodec],
		["owner", text],
		["group", text],
		["createParentDirs", bool],
		["endpoint", transferEndpointCodec],
	]),
	"file.pull": tuple([
		["path", text],
		["maxBytes", uint],
		["endpoint", transferEndpointCodec],
	]),
	"file.edit": tuple([
		["path", text],
		["edits", list(editCodec)],
	]),
	"file.stat": tuple([["path", text]]),
	"file.list": tuple([
		["path", text],
		["limit", uint],
	]),
	/**
	 * Installs crha `version` for `arch`, whose binary (`size`, `sha256`) arrives on a data connection
	 * (doc/design/distribution.md "The upgrade task"). Always privileged; sent only to a node whose
	 * `hello.taskKinds` lists it.
	 */
	"node.upgrade": tuple([
		["version", text],
		["arch", text],
		["size", uint],
		["sha256", sha256],
		["endpoint", transferEndpointCodec],
	]),
	/**
	 * Opens a privileged [terminal](pty.md): the argv to run, empty for the privileged identity's
	 * login shell. It is never a task (see `BASE_TASK_KINDS`); the spec exists so a terminal's
	 * authorization reuses the `spec` command limit, with the terminal id standing in for the task
	 * id (doc/design/pty.md "Privilege").
	 */
	"pty.create": tuple([["argv", list(text)]]),
} as const;

export const taskSpecCodec = union(taskSpecBranches);

/**
 * Every task kind this version decodes, in the union's order; Go's protocol.TaskSpecKinds is the same
 * list. A kind is not necessarily a task: `pty.create` is decoded for authorizations only and is
 * never sent in `task.start`, so it is not in `BASE_TASK_KINDS` or a node's `hello.taskKinds`.
 */
export const TASK_SPEC_KINDS: readonly string[] = Object.freeze(Object.keys(taskSpecBranches));
export type TaskSpec = Infer<typeof taskSpecCodec>;

export const outputModeCodec = union({
	full: tuple([
		["spillBytes", uint],
		["spillLines", uint],
	]),
	text: tuple([]),
	status: tuple([]),
});
export type OutputMode = Infer<typeof outputModeCodec>;

export const taskStartCodec = tuple([
	["taskId", text],
	["attempt", uint],
	["spec", taskSpecCodec],
	["privileged", bool],
	["authorizations", list(bytes)],
	/** CBOR(CosignTicket) confirming this use of the authorization, or null (doc/design/protocol.md "Cosign ticket"). */
	["cosign", nullable(bytes)],
	["timeoutMs", uint],
	["killGraceMs", uint],
	["output", outputModeCodec],
]);
export type TaskStart = Infer<typeof taskStartCodec>;

export const outcomeCodec = union({
	code: int,
	signal: text,
	error: errorCodec,
});
export type Outcome = Infer<typeof outcomeCodec>;

// ---------------------------------------------------------------------------
// Task results
// ---------------------------------------------------------------------------

/**
 * The page a `file.read` task kept: the lines it holds and whether the scan reached the end of the
 * file (doc/design/execution.md "Task types"). `total` is the file's line count and is present only at the end.
 */
export const fileReadResultCodec = tuple([
	["from", uint],
	["to", uint],
	["eof", bool],
	["total", nullable(uint)],
	["tooLong", bool],
]);
export type FileReadResult = Infer<typeof fileReadResultCodec>;

/** The metadata a `file.stat` task reports (doc/design/protocol.md "Task results"). */
export const fileStatResultCodec = tuple([
	["path", text],
	["type", text],
	["size", int],
	["mode", text],
	["uid", int],
	["gid", int],
	["owner", text],
	["group", text],
	["mtime", text],
	["linkTarget", nullable(text)],
]);
export type FileStatResult = Infer<typeof fileStatResultCodec>;

/** One directory entry of a `file.list` task. */
export const fileListEntryCodec = tuple([
	["name", text],
	["type", text],
	["size", int],
	["mode", text],
	["mtime", text],
]);
export type FileListEntry = Infer<typeof fileListEntryCodec>;

/** The entries a `file.list` task listed, and whether the limit cut the directory short. */
export const fileListResultCodec = tuple([
	["entries", list(fileListEntryCodec)],
	["truncated", bool],
]);
export type FileListResult = Infer<typeof fileListResultCodec>;

/** What a `file.write` task wrote. */
export const fileWriteResultCodec = tuple([
	["bytes", uint],
	["created", bool],
]);
export type FileWriteResult = Infer<typeof fileWriteResultCodec>;

/** What a `file.edit` task replaced. */
export const fileEditResultCodec = tuple([["replacements", uint]]);
export type FileEditResult = Infer<typeof fileEditResultCodec>;

/** What a `file.pull` task sent: the size and SHA-256 of the file's bytes (doc/design/library.md "File plane"). */
export const filePullResultCodec = tuple([
	["size", uint],
	["sha256", sha256],
]);
export type FilePullResult = Infer<typeof filePullResultCodec>;

/**
 * The structured result of a task, carried in `task.exit.result` (doc/design/protocol.md "Task results"). Its
 * tag is the task kind; a kind that reports nothing structured has no branch. The result never
 * travels in the output stream, which keeps the task's text output alone.
 */
export const taskResultCodec = union({
	"file.read": fileReadResultCodec,
	"file.stat": fileStatResultCodec,
	"file.list": fileListResultCodec,
	"file.write": fileWriteResultCodec,
	"file.edit": fileEditResultCodec,
	"file.pull": filePullResultCodec,
});
export type TaskResult = Infer<typeof taskResultCodec>;

export const taskExitCodec = tuple([
	["taskId", text],
	["outcome", outcomeCodec],
	["timedOut", bool],
	["cancelled", bool],
	// The end offset of the output crha can still deliver; a lost tail is omitted
	// (doc/design/protocol.md "Events").
	["outputEnd", uint],
	["outputFile", text],
	// The line count of the whole output stream (doc/design/protocol.md "Events").
	["outputLines", uint],
	// Whether crha lost buffered output; OutputEnd then ends before the loss
	// (doc/design/protocol.md "Events").
	["outputLost", bool],
	["result", nullable(taskResultCodec)],
]);
export type TaskExit = Infer<typeof taskExitCodec>;

// ---------------------------------------------------------------------------
// Command bodies
// ---------------------------------------------------------------------------

/**
 * The task kinds every node of this major runs, whether or not its hello lists them. Any other kind
 * is sent only to a node whose `hello.taskKinds` lists it, so a kind can be added in a minor version
 * (doc/design/protocol.md "Version negotiation").
 */
export const BASE_TASK_KINDS: readonly string[] = Object.freeze([
	"exec",
	"file.read",
	"file.write",
	"file.push",
	"file.pull",
	"file.edit",
	"file.stat",
	"file.list",
]);

/** Whether a node whose hello listed `advertised` runs tasks of `kind`. */
export function nodeRunsKind(kind: string, advertised: ReadonlySet<string>): boolean {
	return BASE_TASK_KINDS.includes(kind) || advertised.has(kind);
}

export const helloCodec = tuple([
	["tasks", list(taskStatusCodec)],
	["taskKinds", list(text)],
	["privilegedMode", text],
]);
export type Hello = Infer<typeof helloCodec>;

export const welcomeCodec = tuple([["acks", list(outputAckCodec)]]);
export type Welcome = Infer<typeof welcomeCodec>;

export const pingCodec = tuple([["seq", uint]]);
export type Ping = Infer<typeof pingCodec>;

export const taskInputCodec = tuple([
	["taskId", text],
	["offset", uint],
	["data", bytes],
]);
export type TaskInput = Infer<typeof taskInputCodec>;

export const taskCancelCodec = tuple([["taskId", text]]);
export type TaskCancel = Infer<typeof taskCancelCodec>;

export const taskQueryCodec = tuple([["taskId", text]]);
export type TaskQuery = Infer<typeof taskQueryCodec>;

export const emptyCodec = tuple([]);
export type Empty = Infer<typeof emptyCodec>;

// ---------------------------------------------------------------------------
// Terminal bodies (doc/design/protocol.md "Commands")
// ---------------------------------------------------------------------------

/**
 * The body of `pty.open`: the terminal id crhs chose, its argv (empty means the identity's login
 * shell), its initial size, its privileged flag and the size of crha's scrollback ring buffer. A
 * privileged terminal also carries its authorization as `task.start` does: `attempt`, the
 * authorizations (CBOR authorization objects) and crhs's cosign ticket, or null. An unprivileged
 * one carries 0, an empty list and null.
 */
export const ptyOpenCodec = tuple([
	["ptyId", text],
	["argv", list(text)],
	["rows", uint],
	["cols", uint],
	["privileged", bool],
	["scrollbackBytes", uint],
	["attempt", uint],
	["authorizations", list(bytes)],
	["cosign", nullable(bytes)],
]);
export type PtyOpen = Infer<typeof ptyOpenCodec>;

/** The body of `pty.resize`: the terminal id and its new size. */
export const ptyResizeCodec = tuple([
	["ptyId", text],
	["rows", uint],
	["cols", uint],
]);
export type PtyResize = Infer<typeof ptyResizeCodec>;

/** The body of `pty.close`: the terminal id and the reason it ended. */
export const ptyCloseCodec = tuple([
	["ptyId", text],
	["reason", text],
]);
export type PtyClose = Infer<typeof ptyCloseCodec>;

/**
 * The reasons a `pty.exited` event can name: the process ended by itself, or a privileged terminal
 * lost its privileged mode (doc/design/pty.md "Lifecycle").
 */
export const PTY_EXIT_REASONS = ["exited", "helper_lost"] as const;

/**
 * The body of the `pty.exited` event: the terminal id, the process's exit code and the reason it
 * ended. The code is a signed integer, so a killed process can report -1 (doc/design/pty.md
 * "Lifecycle").
 */
export const ptyExitedCodec = tuple([
	["ptyId", text],
	["exitCode", int],
	["reason", text],
]);
export type PtyExited = Infer<typeof ptyExitedCodec>;

/**
 * One terminal in `pty.list`: its id, whether its process has exited, and its exit code (0 while it
 * runs). crhs only reconciles its memory-only copy against this, so the entry carries nothing else
 * (doc/design/pty.md "Reconnect").
 */
export const ptyStatusCodec = tuple([
	["ptyId", text],
	["exited", bool],
	["exitCode", int],
]);
export type PtyStatus = Infer<typeof ptyStatusCodec>;

/**
 * The body of the `pty.list` event, sent after `hello` (doc/design/pty.md "Reconnect"). It is a
 * one-element tuple: the terminals list. Each `ptyStatus` carries its own id, so there is no outer
 * terminal id.
 */
export const ptyListCodec = tuple([["terminals", list(ptyStatusCodec)]]);
export type PtyList = Infer<typeof ptyListCodec>;

// ---------------------------------------------------------------------------
// Guest PTY profile (doc/design/pty.md, doc/design/protocol.md)
// ---------------------------------------------------------------------------

export const MAX_GUEST_COMMANDS = 64;
export const MAX_GUEST_TARGETS = 8;
export const MAX_CRHU_VERSION_BYTES = 64;
export const GUEST_SECRET_BYTES = 32;
export const MAX_GUEST_HOSTNAME_BYTES = 255;

export const GUEST_DECLINE_REASONS = ["user_declined", "spawn_failed", "no_tty"] as const;

const uuidText: Codec<string> = {
	name: "uuid",
	encode(value) {
		const encoded = text.encode(value);
		if (!isUuid(value)) throw new SchemaError(`uuid: invalid UUID ${JSON.stringify(value)}`);
		return encoded;
	},
	decode(value) {
		const decoded = text.decode(value);
		if (!isUuid(decoded)) throw new SchemaError(`uuid: invalid UUID ${JSON.stringify(decoded)}`);
		return decoded;
	},
};

function boundedText(maxBytes: number, label: string): Codec<string> {
	return {
		name: label,
		encode(value) {
			const encoded = text.encode(value);
			if (UTF8_ENCODER.encode(value).length > maxBytes) {
				throw new SchemaError(`${label}: exceeds ${maxBytes} bytes`);
			}
			return encoded;
		},
		decode(value) {
			const decoded = text.decode(value);
			if (UTF8_ENCODER.encode(decoded).length > maxBytes) {
				throw new SchemaError(`${label}: exceeds ${maxBytes} bytes`);
			}
			return decoded;
		},
	};
}

function boundedList<T>(inner: Codec<T>, max: number, label: string): Codec<T[]> {
	const items = list(inner);
	return {
		name: label,
		encode(value) {
			if (Array.isArray(value) && value.length > max) {
				throw new SchemaError(`${label}: ${value.length} items, at most ${max} allowed`);
			}
			return items.encode(value);
		},
		decode(value) {
			const decoded = items.decode(value);
			if (decoded.length > max) {
				throw new SchemaError(`${label}: ${decoded.length} items, at most ${max} allowed`);
			}
			return decoded;
		},
	};
}

const guestSecretCodec: Codec<Uint8Array | null> = {
	name: "guest_secret",
	encode(value) {
		if (value === null) return null;
		const encoded = bytes.encode(value);
		if (value.length !== GUEST_SECRET_BYTES) {
			throw new SchemaError(`guest_secret: expected ${GUEST_SECRET_BYTES} bytes, got ${value.length}`);
		}
		return encoded;
	},
	decode(value) {
		const decoded = nullable(bytes).decode(value);
		if (decoded !== null && decoded.length !== GUEST_SECRET_BYTES) {
			throw new SchemaError(`guest_secret: expected ${GUEST_SECRET_BYTES} bytes, got ${decoded.length}`);
		}
		return decoded;
	},
};

/** Body of `guest.accept` command (client -> crhs): local PTY process spawned with actual dimensions. */
export const guestAcceptCodec = tuple([
	["targetId", uuidText],
	["rows", uint],
	["cols", uint],
	["localAttached", bool],
]);
export type GuestAccept = Infer<typeof guestAcceptCodec>;

/** Body of `guest.decline` event (client -> crhs): user declined or spawn failed. */
export const guestDeclineCodec = tuple([["reason", openName("guest.decline.reason")]]);
export type GuestDecline = Infer<typeof guestDeclineCodec>;

/** Body of `guest.resize` optional command (client -> crhs): local TTY SIGWINCH resize request. */
export const guestResizeCodec = tuple([
	["ptyId", uuidText],
	["rows", uint],
	["cols", uint],
]);
export type GuestResize = Infer<typeof guestResizeCodec>;

/** Body of `guest.activity` optional event (client -> crhs): throttled local keyboard activity for idle tracking. */
export const guestActivityCodec = tuple([["ptyId", uuidText]]);
export type GuestActivity = Infer<typeof guestActivityCodec>;

/** GuestTarget discriminated union; currently only `"pty"`. Null rows/cols let crhu pick its local TTY size. */
export const guestTargetPtyCodec = tuple([
	["ptyId", uuidText],
	["rows", nullable(uint)],
	["cols", nullable(uint)],
	["scrollbackBytes", uint],
]);
export type GuestTargetPty = Infer<typeof guestTargetPtyCodec>;

export const guestTargetCodec = union({
	pty: guestTargetPtyCodec,
});
export type GuestTarget = Infer<typeof guestTargetCodec>;

/** Payload of Noise IK message 1 on `/guest` (crhu -> crhs). */
export const guestHandshakeInitCodec = tuple([
	["protocolMajor", uint],
	["protocolMinor", uint],
	["commands", boundedList(openName("command"), MAX_GUEST_COMMANDS, "guest.commands")],
	["targets", boundedList(openName("target"), MAX_GUEST_TARGETS, "guest.targets")],
	["crhuVersion", boundedText(MAX_CRHU_VERSION_BYTES, "guest.crhu_version")],
	["clientTimeMs", int],
	["secret", guestSecretCodec],
	["hostname", boundedText(MAX_GUEST_HOSTNAME_BYTES, "guest.hostname")],
]);
export type GuestHandshakeInit = Infer<typeof guestHandshakeInitCodec>;

/** Payload of Noise IK message 2 on `/guest` (crhs -> crhu). */
export const guestHandshakeResponseCodec = tuple([
	["protocolMajor", uint],
	["protocolMinor", uint],
	["commands", list(openName("command"))],
	["connectionId", text],
	["serverTimeMs", int],
	["guestId", text],
	["disconnectGraceMs", uint],
	["target", guestTargetCodec],
]);
export type GuestHandshakeResponse = Infer<typeof guestHandshakeResponseCodec>;

// ---------------------------------------------------------------------------
// Host metrics (doc/design/metrics.md "crha nodes")
// ---------------------------------------------------------------------------

/**
 * The limits of one metrics sample (doc/design/metrics.md "Limits"): crha truncates before sending,
 * and the decoder rejects a body beyond them.
 */
export const MAX_METRICS_CORES = 1024;
export const MAX_METRICS_DISKS = 64;
export const MAX_METRICS_INTERFACES = 256;

/**
 * A filesystem's configured name, which is also its series identity: 1-64 characters of
 * `[A-Za-z0-9_-]`. The same rule crha applies to `[metrics].disks[].name` (doc/design/metrics.md
 * "Limits"), checked again here because a node's answer is untrusted input.
 */
export const METRICS_DISK_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether a filesystem name is the protocol's form. */
export function isValidMetricsDiskName(name: string): boolean {
	return METRICS_DISK_NAME_PATTERN.test(name);
}

/** The byte limit of an interface name: Linux's `IFNAMSIZ` minus the terminator. */
const METRICS_INTERFACE_NAME_MAX_BYTES = 15;

/** The characters an interface name may not contain: '/', ':', Unicode white space and control (Cc). */
const METRICS_INTERFACE_NAME_FORBIDDEN = /[/:\p{White_Space}\p{Cc}]/u;

const UTF8_ENCODER = new TextEncoder();

/**
 * An interface name from /proc/net/dev (doc/design/metrics.md "Limits"): 1-15 bytes of UTF-8 (Linux's
 * `IFNAMSIZ` minus the terminator is a byte limit, not a character limit), not "." or "..", and
 * containing no '/', ':', Unicode white space or control character. That keeps real names such as
 * `eth0`, `wg+0`, `br-1a2b`, `wlan0.100` and `网卡0`. An interface name is never a series name: crhs
 * sums every interface's counters into the `net.*` series (server/src/metrics/compute.ts
 * computeNetwork), so the rule only has to keep a name fit for a log line.
 */
export function isValidMetricsInterfaceName(name: string): boolean {
	// A JavaScript string can hold a lone surrogate, which UTF-8 cannot encode. Go rejects the same name
	// as invalid UTF-8, and the encoder would otherwise substitute U+FFFD and count its three bytes, so
	// the two rules agree only by rejecting it here.
	if (!name.isWellFormed()) return false;
	const bytes = UTF8_ENCODER.encode(name).length;
	if (bytes < 1 || bytes > METRICS_INTERFACE_NAME_MAX_BYTES) return false;
	if (name === "." || name === "..") return false;
	return !METRICS_INTERFACE_NAME_FORBIDDEN.test(name);
}

/** Whether a core index is one the protocol keeps; `/proc/stat` cores are numbered from 0. */
export function isValidMetricsCoreIndex(index: number): boolean {
	return Number.isSafeInteger(index) && index >= 0 && index < MAX_METRICS_CORES;
}

/**
 * A list that drops individual entries failing a semantic check, so one bad filesystem or interface
 * name does not lose the whole sample (doc/design/metrics.md "Limits"). The element limit still rejects
 * the whole body like every other list, and a structurally malformed entry is still a decode error:
 * only a well-formed entry whose name (or core index) is outside the protocol's form is dropped.
 */
function filteredList<T>(
	inner: Codec<T>,
	max: number,
	what: string,
	valid: (value: T) => boolean,
	reason: (value: T) => string,
): Codec<T[]> {
	const items = list(inner);
	const check = (values: T[]): T[] => {
		if (values.length > max) throw new SchemaError(`${what}: ${values.length} values, at most ${max} allowed`);
		return values;
	};
	return {
		name: items.name,
		encode(value) {
			if (Array.isArray(value)) check(value as T[]);
			const encoded = items.encode(value);
			for (const item of value as T[]) {
				if (!valid(item)) throw new SchemaError(`${what}: ${reason(item)}`);
			}
			return encoded;
		},
		decode(value) {
			// The list's own structure and each entry's structure are checked first; only then is a
			// well-formed entry with an out-of-form name/index dropped.
			return check(items.decode(value)).filter(valid);
		},
	};
}

/**
 * The `cpu` line of /proc/stat: `busy` and `total` jiffies. The total is the sum of user, nice,
 * system, idle, iowait, irq, softirq and steal; guest and guest_nice are already counted in user
 * and nice. Busy is total minus idle and iowait (doc/design/metrics.md "crha nodes").
 */
export const metricsCPUTotalCodec = tuple([
	["busy", uint64],
	["total", uint64],
]);
export type MetricsCPUTotal = Infer<typeof metricsCPUTotalCodec>;

/** One online core's `cpu<n>` line: its index, and the same two jiffy counters. */
export const metricsCoreCodec = tuple([
	["index", uint],
	["busy", uint64],
	["total", uint64],
]);
export type MetricsCore = Infer<typeof metricsCoreCodec>;

/** The `cpu` field: the `cpu` line and every core present in /proc/stat; offline cores are absent. */
export const metricsCPUCodec = tuple([
	["total", metricsCPUTotalCodec],
	[
		"cores",
		filteredList(
			metricsCoreCodec,
			MAX_METRICS_CORES,
			"metrics.cpu.cores",
			(core) => isValidMetricsCoreIndex(core.index),
			(core) => `core index ${core.index} is not below ${MAX_METRICS_CORES}`,
		),
	],
]);
export type MetricsCPU = Infer<typeof metricsCPUCodec>;

/**
 * The three load averages in thousandths (1.23 is 1230). The CBOR profile has no floats, and
 * /proc/loadavg prints two decimals, so the integer is exact (doc/design/metrics.md "crha nodes").
 */
export const metricsLoadsCodec = tuple([
	["l1", uint],
	["l5", uint],
	["l15", uint],
]);
export type MetricsLoads = Infer<typeof metricsLoadsCodec>;

/** /proc/meminfo's byte values: MemTotal, MemAvailable, Cached and MemFree. */
export const metricsMemoryCodec = tuple([
	["totalBytes", uint64],
	["availableBytes", uint64],
	["cachedBytes", uint64],
	["freeBytes", uint64],
]);
export type MetricsMemory = Infer<typeof metricsMemoryCodec>;

/** /proc/meminfo's SwapTotal and SwapFree in bytes. */
export const metricsSwapCodec = tuple([
	["totalBytes", uint64],
	["freeBytes", uint64],
]);
export type MetricsSwap = Infer<typeof metricsSwapCodec>;

/**
 * One configured filesystem: `["ok", [name, path, total_bytes, used_bytes]]`, or
 * `["error", [name, path, error]]` when statfs failed or timed out
 * (doc/design/metrics.md "crha nodes").
 */
export const metricsDiskCodec = union({
	ok: tuple([
		["name", text],
		["path", text],
		["totalBytes", uint64],
		["usedBytes", uint64],
	]),
	error: tuple([
		["name", text],
		["path", text],
		["error", text],
	]),
});
export type MetricsDisk = Infer<typeof metricsDiskCodec>;

/** One selected interface's /proc/net/dev counters. */
export const metricsInterfaceCodec = tuple([
	["name", text],
	["rxBytes", uint64],
	["txBytes", uint64],
	["rxPackets", uint64],
	["txPackets", uint64],
]);
export type MetricsInterface = Infer<typeof metricsInterfaceCodec>;

/**
 * The body of `metrics.collect`: a text-keyed map with snake_case keys, every one optional, so a
 * source crha could not read is absent rather than zero (doc/design/metrics.md "crha nodes").
 * Unknown text keys are ignored like Facts, so a field added later does not break an older crhs.
 */
export interface MetricsSnapshot {
	bootId?: string;
	uptimeSec?: number;
	cpu?: MetricsCPU;
	loads?: MetricsLoads;
	memory?: MetricsMemory;
	swap?: MetricsSwap;
	disks?: MetricsDisk[];
	interfaces?: MetricsInterface[];
}

export const metricsSnapshotCodec = keyedMap<MetricsSnapshot>("metrics", [
	{ wire: "boot_id", field: "bootId", codec: text },
	{ wire: "uptime_sec", field: "uptimeSec", codec: uint },
	{ wire: "cpu", field: "cpu", codec: metricsCPUCodec },
	{ wire: "loads", field: "loads", codec: metricsLoadsCodec },
	{ wire: "memory", field: "memory", codec: metricsMemoryCodec },
	{ wire: "swap", field: "swap", codec: metricsSwapCodec },
	{
		wire: "disks",
		field: "disks",
		codec: filteredList(
			metricsDiskCodec,
			MAX_METRICS_DISKS,
			"metrics.disks",
			(disk) => isValidMetricsDiskName(disk.name),
			(disk) => `filesystem name ${JSON.stringify(disk.name)} is not 1-64 characters of [A-Za-z0-9_-]`,
		),
	},
	{
		wire: "interfaces",
		field: "interfaces",
		codec: filteredList(
			metricsInterfaceCodec,
			MAX_METRICS_INTERFACES,
			"metrics.interfaces",
			(iface) => isValidMetricsInterfaceName(iface.name),
			(iface) =>
				`interface name ${JSON.stringify(iface.name)} is not 1-15 UTF-8 bytes without '/', ':', white space or a control character`,
		),
	},
]);

// ---------------------------------------------------------------------------
// Event bodies
// ---------------------------------------------------------------------------

export const taskOutputCodec = tuple([
	["taskId", text],
	["offset", uint],
	["data", bytes],
]);
export type TaskOutput = Infer<typeof taskOutputCodec>;

export const nodeStatusCodec = tuple([
	["nodeId", text],
	["state", enumOf("pending", "active", "rejected")],
	["message", text],
]);
export type NodeStatus = Infer<typeof nodeStatusCodec>;

export const taskExitAckCodec = tuple([["taskId", text]]);
export type TaskExitAck = Infer<typeof taskExitAckCodec>;

// ---------------------------------------------------------------------------
// Data connections (doc/design/protocol.md "Data connections")
// ---------------------------------------------------------------------------

/**
 * The client payload of a data connection's Noise IK handshake: the protocol major first, so a
 * receiver can reject a future major without parsing the rest, then the task and transfer ids crhs
 * checks against the task it dispatched.
 */
export const dataConnectionInitCodec = tuple([
	["protocolMajor", uint],
	["taskId", text],
	["transferId", text],
]);
export type DataConnectionInit = Infer<typeof dataConnectionInitCodec>;

/** The server payload of a data connection's handshake: the protocol major only. */
export const dataConnectionResponseCodec = tuple([["protocolMajor", uint]]);
export type DataConnectionResponse = Infer<typeof dataConnectionResponseCodec>;

/**
 * The client payload of a terminal's data connection: the protocol major, the terminal id crhs
 * checks against the terminal it tracks, and how many input bytes crha has received. crhs continues
 * the input stream from that byte (doc/design/pty.md "crha").
 */
export const ptyConnectionInitCodec = tuple([
	["protocolMajor", uint],
	["ptyId", text],
	["inputReceived", uint],
]);
export type PtyConnectionInit = Infer<typeof ptyConnectionInitCodec>;

/**
 * The server payload of a terminal's data connection: the protocol major and how many output bytes
 * crhs has received. crha continues the output stream from that byte (doc/design/pty.md "crha").
 */
export const ptyConnectionResponseCodec = tuple([
	["protocolMajor", uint],
	["outputReceived", uint],
]);
export type PtyConnectionResponse = Infer<typeof ptyConnectionResponseCodec>;

/** The abort code of a data connection whose byte stream cannot continue without a gap. */
export const PTY_STREAM_LOST = "stream_lost";

/**
 * One data frame after the handshake: a chunk of bytes, the end of the transfer, or an abort with
 * the error code that ended it. Chunks are in order, and the sender stops at `end` or `abort`.
 */
export const dataFrameCodec = union({
	data: field("bytes", bytes),
	end: tuple([]),
	abort: field("code", text),
});
export type DataFrame = Infer<typeof dataFrameCodec>;
