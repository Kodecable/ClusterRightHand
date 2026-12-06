import type {
	BatchOutputMode,
	ModelPresetKind,
	OutputMode,
	ScheduleReportOn,
	ScheduleRunStatus,
	TaskGroupState,
	TaskState,
} from "@crh/api";
import type { ColumnType, Generated } from "kysely";

/**
 * The task, output and schedule unions describe the API as well as the columns. They are imported for the
 * table interfaces below and re-exported so callers that know a column's type through the schema keep their
 * existing import path.
 */
export type {
	BatchOutputMode,
	ModelPresetKind,
	OutputMode,
	ScheduleReportOn,
	ScheduleRunStatus,
	TaskGroupState,
	TaskState,
};

/** Timestamps are stored as ISO 8601 UTC strings on both dialects; see doc/design/data-model.md. */
type CreatedAt = ColumnType<string, string, never>;

export interface OrgsTable {
	id: string;
	name: string;
	created_at: CreatedAt;
}

export interface UsersTable {
	id: string;
	org_id: string;
	username: string;
	display_name: string;
	email: string | null;
	kind: "admin" | "member";
	password_hash: string | null;
	status: "active" | "disabled";
	created_at: CreatedAt;
}

export interface UserGroupsTable {
	id: string;
	org_id: string;
	name: string;
	source: "local";
	created_at: CreatedAt;
}

export interface UserGroupMembersTable {
	user_group_id: string;
	user_id: string;
	created_at: CreatedAt;
}

/** One user's or user group's library, with its limits and hot usage counters (doc/design/library.md "Libraries"). */
export interface LibrariesTable {
	id: string;
	owner_kind: "user" | "user_group";
	/** Points at users.id or user_groups.id depending on owner_kind; no foreign key, the owner row is created with it. */
	owner_id: string;
	max_files: number;
	max_file_bytes: number;
	max_total_bytes: number;
	used_files: number;
	used_bytes: number;
	created_at: CreatedAt;
}

/** One file of a library; the bytes are an object in the backend under a random key. */
export interface LibraryFilesTable {
	library_id: string;
	path: string;
	size: number;
	sha256: string;
	media_type: string;
	backend: string;
	object_key: string;
	created_by: string | null;
	created_at: CreatedAt;
	updated_at: string;
}

/**
 * One `skills/<name>/SKILL.md` of a library (doc/design/library.md "Skills"): its name and description, or
 * why it is not a skill. Written in the same transaction as the file row.
 */
export interface LibrarySkillsTable {
	library_id: string;
	/** The `SKILL.md` path. */
	path: string;
	sha256: string;
	name: string | null;
	description: string | null;
	/** Why the file is not a skill; null for a valid one. */
	invalid: string | null;
}

/** The image cache's index (doc/design/library.md "Image cache"); the bytes live on crhs's local disk. */
export interface ImageCacheTable {
	/** Hex SHA-256; also the cache file's name. */
	sha256: string;
	bytes: number;
	mime: string;
	last_used_at: string;
	/** When the current bytes were written to the cache; a hit moves only `last_used_at`. */
	stored_at: string;
}

export interface WebSessionsTable {
	id: string;
	/** Hex SHA-256 of the cookie token. */
	token_hash: string;
	user_id: string;
	created_at: CreatedAt;
	expires_at: string;
	last_seen_at: string;
	ip: string | null;
	user_agent: string | null;
}

export interface SharesTable {
	id: string;
	org_id: string;
	/** Sessions only: nodes are shared through node_access_grants. */
	resource_type: "session";
	/** No foreign key: resources live in different tables. */
	resource_id: string;
	grantee_type: "user" | "user_group";
	/** No foreign key: points at users or user_groups depending on grantee_type. */
	grantee_id: string;
	/** session: "view" | "chat". */
	access: "view" | "chat";
	created_by_user_id: string;
	created_at: CreatedAt;
}

/**
 * Node access grants: an administrator grants a user or user group access to a node or node group,
 * one level (view and run tasks). Grantee and target ids are polymorphic, so there are no foreign keys;
 * deleting a grantee or target deletes its grants explicitly (node-access.ts).
 */
export interface NodeAccessGrantsTable {
	id: string;
	org_id: string;
	grantee_type: "user" | "user_group";
	grantee_id: string;
	target_type: "node" | "node_group";
	target_id: string;
	created_by_user_id: string;
	created_at: CreatedAt;
}

/**
 * An extension (doc/design/extensions.md): an administrator-connected MCP server or a built-in of crhs.
 * The two kinds share one namespace; `crhs-docs` and `crhs-api` are reserved for the built-ins.
 */
export interface ExtensionsTable {
	id: string;
	org_id: string;
	/** Lowercase letters, digits and `-`, not starting with a digit; unique across both kinds. */
	name: string;
	kind: "mcp" | "builtin";
	/**
	 * The administrator's description of an MCP extension; null means the server's own. Always null for a
	 * built-in extension, whose description is a constant of crhs.
	 */
	description: string | null;
	/** The Streamable HTTP endpoint; null for a built-in extension. */
	url: string | null;
	/** The `secrets` row holding the JSON request headers, encrypted with the master key. */
	headers_secret_id: string | null;
	/** JSON { username?: string, session?: string }: headers that receive the CRH identity. */
	identity_headers: string | null;
	enabled: number;
	list_directly: number;
	/** `everyone` or `granted`; built-in extensions default to everyone. */
	availability: "everyone" | "granted";
	/** Whether `readOnlyHint` may make a tool `ext.read`; null for a built-in extension. */
	trust_annotations: number | null;
	/** The per-call timeout; null for a built-in extension. */
	timeout_ms: number | null;
	/** The MCP server's `instructions` at its last successful listing. */
	server_instructions: string | null;
	/** The MCP server's `serverInfo.description` at its last successful listing. */
	server_description: string | null;
	/** JSON list of the server's tools at its last successful listing, each with the rev it last changed at. */
	tools: string | null;
	/** Bumped whenever a refresh finds a tool added, removed or changed. */
	tools_rev: Generated<number>;
	/** When the tool list was last refreshed successfully. */
	refreshed_at: string | null;
	/** Why the last refresh failed; null when it succeeded. */
	refresh_error: string | null;
	/** A built-in's settings: JSON { values, secrets } with the plain values and the names of the secrets set. */
	config: string | null;
	/** The `secrets` row with a built-in's secret settings, encrypted with the master key. */
	config_secret_id: string | null;
	created_at: CreatedAt;
	updated_at: string;
}

/**
 * Who may use an extension: a user or a user group, in the same polymorphic grant shape as node access.
 * No foreign keys; deleting an extension or grantee deletes its grants explicitly.
 */
export interface ExtensionGrantsTable {
	id: string;
	org_id: string;
	extension_id: string;
	grantee_type: "user" | "user_group";
	grantee_id: string;
	created_by_user_id: string;
	created_at: CreatedAt;
}

/** The state of one external tool call (doc/design/extensions.md "External calls"). */
export type ExternalCallState =
	| "awaiting_approval"
	| "running"
	| "succeeded"
	| "failed"
	| "rejected"
	| "cancelled"
	| "unknown";

/**
 * One external MCP tool call, the object its approval belongs to. It carries the task approval columns,
 * the server, tool, arguments and operation, and only the state that must survive while the call is in
 * progress. Its id is derived from the durable tool call, so a replayed call finds this row instead of
 * calling the server again; a terminal row keeps its state and `finished_at` as that marker and clears its
 * arguments. The result is in the transcript and the decision in the audit log.
 */
export interface ExternalCallsTable extends ApprovalColumns {
	id: string;
	org_id: string;
	actor_type: string;
	actor_id: string;
	on_behalf_of_user_id: string;
	extension_name: string;
	tool_name: string;
	/** JSON arguments as the model sent them; null once the call is terminal. */
	arguments: string | null;
	/** JSON { method, target }: `ext.read`/`ext.write` on `<extension>/<tool>`, or `api.read`/`api.write` on a route. */
	operation: string;
	/** JSON tool annotations, when the server listed any. */
	annotations: string | null;
	/** The durable tool task of the tool call that made it, for Auto Review; null when no tool call made it. */
	source_tool_task: string | null;
	/** The tool's rev when the call was judged; a changed tool ends a call that waited. Null for a built-in. */
	tool_rev: number | null;
	state: ExternalCallState;
	created_at: CreatedAt;
	finished_at: string | null;
}

/** The kind of work a job tracks (doc/design/jobs.md "Scope"). */
export type JobKind = "exec" | "call" | "subagent";
/** The one state vocabulary every job kind projects to (doc/design/jobs.md "States"). */
export type JobState = "waiting" | "running" | "settled";
/** What a waiting job waits for; `decision` is a subagent request its parent's agent must decide. */
export type JobWait = "approval" | "signature" | "quota" | "decision";
/** The completion-notice state of a job (doc/design/jobs.md "Completion notices"); written in a later phase. */
export type JobNotice = "none" | "pending" | "delivered" | "collected";

/**
 * One job: the model's handle on work a tool call started (doc/design/jobs.md "Job model"). The row is a
 * projection of the task, task group, external call or child session behind it; `state`, `outcome` and
 * `wait` are recomputed by that kind's adapter, never written by it.
 */
export interface JobsTable {
	id: string;
	org_id: string;
	actor_type: string;
	actor_id: string;
	on_behalf_of_user_id: string;
	/** The session whose tool call started it; null for an MCP client. */
	session_id: string | null;
	/** The durable tool call key; a replayed tool call finds the same job. */
	call_key: string;
	kind: JobKind;
	resource_type: "task" | "task_group" | "external_call" | "session";
	resource_id: string;
	/** JSON TaskAction, the same structured action approvals show. */
	action: string;
	state: JobState;
	/** JSON TaskOutcome once the job is settled. */
	outcome: string | null;
	wait: JobWait | null;
	/** A `call` job's rendered result while it is kept; exec and subagent jobs keep none. */
	result: string | null;
	notice: JobNotice;
	created_at: CreatedAt;
	settled_at: string | null;
}

export interface ServerMetaTable {
	key: string;
	value: string;
}

/**
 * One low-frequency runtime setting, in its API form (doc/guide/reference/crhs-config.md "System
 * settings"). A missing row means the default applies; the WebAuthn values are stored separately.
 */
export interface SettingsTable {
	org_id: string;
	/** The setting's key, e.g. `public_url`, `retention.tasks` or `auth.captcha`. */
	key: string;
	/** JSON-encoded value; `"null"` is an explicit unset (public_url, real_ip_header, webauthn.rp_id). */
	value: string;
	updated_at: string;
	updated_by_user_id: string | null;
}

export interface SecretsTable {
	id: string;
	org_id: string;
	/** What the secret is; also bound into the ciphertext as associated data. */
	kind: string;
	ciphertext: string;
	created_at: CreatedAt;
}

export interface NodesTable {
	id: string;
	org_id: string;
	name: string;
	/** Lowercase form of `name`; the shared node/node-group namespace compares this. Required on insert. */
	name_key: string;
	/**
	 * The administrator's free-form user remark on the node, one line of at most 50 Unicode code points
	 * (doc/design/webui.md "Node pages"); null when unset, which an empty remark also stores. A row insert
	 * may omit it: the column is nullable.
	 */
	user_remark: ColumnType<string | null, string | null | undefined, string | null>;
	/** An optional emoji shown left of the node's name (doc/design/webui.md "Node pages"); null when unset. */
	emoji: ColumnType<string | null, string | null | undefined, string | null>;
	transport: "client" | "ssh";
	status: "pending" | "active";
	/** Base64 of the node's 32-byte X25519 static key. */
	public_key: string | null;
	hostname: string | null;
	/** JSON text. */
	facts: string | null;
	client_version: string | null;
	privileged_mode: string | null;
	last_seen_at: string | null;
	created_at: CreatedAt;
	approved_at: string | null;
	approved_by_user_id: string | null;
	ssh_host: string | null;
	ssh_port: number | null;
	ssh_user: string | null;
	/** Pinned host fingerprint, "SHA256:…". */
	ssh_host_fingerprint: string | null;
	/** The target hop's credential. */
	ssh_credential_id: string | null;
	/** JSON [{ host, port, user, hostFingerprint, credentialId }], the jump hosts in order. */
	ssh_jumps: string | null;
	/** JSON TrustReport of the last trust.summary event; null before the first one. */
	trust_report: ColumnType<string | null, string | null | undefined, string | null>;
	/** Hex SHA-256(CBOR(TrustSummary)); null before the first trust summary. */
	trust_digest: ColumnType<string | null, string | null | undefined, string | null>;
	trust_updated_at: ColumnType<string | null, string | null | undefined, string | null>;
}

/**
 * One metric series of a node (doc/design/metrics.md "Storage"): `cpu.total`, `net.rx_bytes` and the like.
 * `first_seen_at` and `last_seen_at` are ISO 8601 UTC strings; `last_seen_at` is written at most once per
 * level-2 (5 minute) bucket per series.
 */
export interface MetricSeriesTable {
	id: string;
	node_id: string;
	name: string;
	kind: "gauge" | "delta";
	first_seen_at: string;
	last_seen_at: string;
}

/**
 * One aggregated bucket of a series (doc/design/metrics.md "Storage"). `bucket_start` is a UTC epoch
 * millisecond instant aligned to the level's width and is `bigint` on PostgreSQL; the pg int8 parser reads
 * it as a number. For a delta series `sum` is the total and `min`/`max` the smallest and largest delta.
 */
export interface MetricBucketsTable {
	series_id: string;
	/** 1 = 1 minute, 2 = 5 minutes, 3 = 1 hour, 4 = 1 day. */
	level: number;
	bucket_start: number;
	count: number;
	sum: number;
	min: number;
	max: number;
	last: number;
}

/**
 * A node's cumulative traffic for its current 30-day period (doc/design/metrics.md "Traffic totals").
 * `period_start` and `next_reset_at` are ISO 8601 instants; the fixed period means crhs never stores a
 * timezone or does calendar math. The row is deleted with the node.
 */
export interface NodeTrafficTable {
	node_id: string;
	period_start: string;
	next_reset_at: string;
	rx_bytes: number;
	tx_bytes: number;
}

export interface NodeGroupsTable {
	id: string;
	org_id: string;
	name: string;
	/** Lowercase form of `name`; unique per organization and shared with node names. */
	name_key: string;
	/** An optional emoji shown left of the node group's name (doc/design/webui.md "Node pages"); null when unset. */
	emoji: ColumnType<string | null, string | null | undefined, string | null>;
	created_at: CreatedAt;
	updated_at: string;
}

export interface NodeGroupMembersTable {
	node_group_id: string;
	node_id: string;
}

export interface EnrollmentTokensTable {
	id: string;
	org_id: string;
	created_by_user_id: string;
	/** Hex SHA-256 of the token secret. */
	token_hash: string;
	/** Set for a re-enrollment token: enrolling replaces this node's key instead of creating a node. */
	bound_node_id: string | null;
	name_hint: string | null;
	expires_at: string;
	used_at: string | null;
	used_by_node_id: string | null;
	created_at: CreatedAt;
}

/** Who must handle a waiting approval: an agent session, or the user (the task's on_behalf user). */
export type ApprovalHandlerType = "agent" | "user";

/** Columns shared by tasks and task groups for the rule chain and approval (doc/design/access-control.md "Approvals"). */
interface ApprovalColumns {
	/** JSON [{ type, id }], root first; null for a user acting in person. */
	rule_chain: string | null;
	/** JSON ApprovalRecord: the evaluation, then the decision. */
	approval: string | null;
	/** Base64 input, kept only while waiting for approval. */
	pending_input: string | null;
	/** The root session of the session tree (for a scheduled task, the session below its schedule); groups approvals. */
	root_session_id: string | null;
	/** Who handles the waiting approval; null unless the task is waiting. A user is on_behalf_of_user_id. */
	handler_type: ApprovalHandlerType | null;
	/** The agent session that handles it; null when the user does. */
	handler_session_id: string | null;
}

export interface TasksTable extends ApprovalColumns {
	id: string;
	org_id: string;
	node_id: string;
	task_group_id: string | null;
	kind: string;
	/** TaskSpec in the JSON form of doc/design/protocol.md "JSON storage forms", without the input bytes. */
	spec: string;
	input_size: number | null;
	input_sha256: string | null;
	/** Dispatch attempt, from 1; only an authorization retry increments it (doc/design/protocol.md "task.start"). */
	attempt: number;
	/**
	 * Row version: every write to the row bumps it, and a write derived from an earlier read
	 * names the `rev` it read so a row changed in between is not overwritten with a stale decision.
	 */
	rev: ColumnType<number, number | undefined, number>;
	privileged: number;
	/** JSON authorization state (doc/design/privilege.md "Server-side authorization"): options, payload id, attempt, trust digest, what refusals ruled out, last rejection. */
	authorization: ColumnType<string | null, string | null | undefined, string | null>;
	timeout_ms: number | null;
	/** `full` for a single task; the task group's mode for its tasks. */
	output_mode: OutputMode;
	/** The capped output this task keeps; null takes the default for its mode. */
	max_lines: number | null;
	max_bytes: number | null;
	state: TaskState;
	exit_code: number | null;
	signal: string | null;
	timed_out: number;
	/** Executor error code, client rejection, or the unknown reason. */
	error_code: string | null;
	error_message: string | null;
	actor_type: string;
	actor_id: string;
	on_behalf_of_user_id: string;
	created_at: CreatedAt;
	dispatched_at: string | null;
	accepted_at: string | null;
	finished_at: string | null;
	/**
	 * The single output stream's byte total. It is a PostgreSQL `bigint`, which the int8 type
	 * parser (storage/pg-int8.ts) reads as a number.
	 */
	output_bytes: number;
	/** The kept head and tail of the single output stream, base64. */
	output_head: string | null;
	output_tail: string | null;
	/** crhs's own line about the task (the SSH privileged notice); it is not part of the output. */
	notice: string | null;
	/** Total lines of the merged output, reported by crha in task.exit. */
	output_lines: number | null;
	output_file: string | null;
	/** 1 when crha lost buffered output before the task exited (doc/design/execution.md "Output"). */
	output_lost: ColumnType<number, number | undefined, number>;
	/** The task's structured result in the JSON form of doc/design/protocol.md "Task results"; null when it has none. */
	result: string | null;
	/** The file plane transfer: JSON { transferId, location } for file.push/file.pull (doc/design/library.md). */
	transfer: string | null;
	/**
	 * Why a dedicated feature created this task, such as `browse` for the node file manager
	 * (doc/design/execution.md "Task purpose"). Null for ordinary tasks; the task API never sets it.
	 */
	purpose: string | null;
	/**
	 * The durable tool task of the tool call that created the task, when a tool call did: Auto Review reads its
	 * name and arguments from the session transcript. Null for tasks created by an API token, MCP or a WebUI action.
	 */
	source_tool_task: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface TaskGroupsTable extends ApprovalColumns {
	id: string;
	org_id: string;
	targets: string;
	node_ids: string;
	kind: string;
	parallel: number;
	fail_fast: number;
	/** The batch output mode, fixed when the task group is created. */
	output_mode: BatchOutputMode;
	/** Per-node caps for the kept output; null takes the defaults, 8KB / 128 lines. */
	node_max_lines: number | null;
	node_max_bytes: number | null;
	/** 1 when the task group's tasks are privileged tasks (doc/design/privilege.md). */
	privileged: number;
	skipped: string;
	state: TaskGroupState;
	actor_type: string;
	actor_id: string;
	on_behalf_of_user_id: string;
	created_at: CreatedAt;
	finished_at: string | null;
	/** TaskSpec JSON (doc/design/protocol.md "JSON storage forms"), kept while waiting for approval. */
	spec: string | null;
	timeout_ms: number | null;
	/** Why a dedicated feature created this group; null for ordinary work (doc/design/execution.md "Task purpose"). */
	purpose: string | null;
	/**
	 * The durable tool task of the tool call that created the group, when a tool call did: Auto Review reads its
	 * name and arguments from the session transcript. Null for groups created by an API token, MCP or a WebUI action.
	 */
	source_tool_task: ColumnType<string | null, string | null | undefined, string | null>;
	/**
	 * A transfer group's crhs-side source location (JSON), shared by every member; null for other groups
	 * (doc/design/library.md "Copies"). Members are created only once the group is approved, so a group
	 * waiting for approval keeps its source here across a restart.
	 */
	transfer: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface AuthorizationsTable {
	/** Hex SHA-256 of the payload bytes. */
	id: string;
	org_id: string;
	/** Base64 of the CBOR payload bytes, kept verbatim so the id stays verifiable. */
	payload: string;
	/** JSON Signature[] (doc/design/protocol.md "Authorization object"). */
	signatures: string;
	/** The user who signed it; null for a crhs-only authorization. */
	issuer_user_id: string | null;
	/** JSON string[] of one-shot task ids; null for a reusable authorization. */
	task_ids: string | null;
	/** ISO 8601 UTC. */
	deadline: string;
	created_at: CreatedAt;
}

export interface SigningCredentialsTable {
	id: string;
	user_id: string;
	kind: "ssh" | "webauthn";
	name: string;
	/** ssh: an authorized_keys line; webauthn: base64 COSE public key. */
	public_key: string;
	/** ssh: "SHA256:…" fingerprint; null for webauthn. */
	fingerprint: string | null;
	/** webauthn: base64url credential id; null for ssh. */
	credential_id: string | null;
	/** webauthn only. */
	rp_id: string | null;
	/** webauthn only: JSON string[] of the origins the credential was registered for. */
	origins: ColumnType<string | null, string | null | undefined, string | null>;
	created_at: CreatedAt;
}

export interface ApiTokensTable {
	id: string;
	org_id: string;
	user_id: string;
	name: string;
	token_hash: string;
	created_at: CreatedAt;
	expires_at: string | null;
	revoked_at: string | null;
	last_used_at: string | null;
}

export type RuleScopeType = "session" | "schedule" | "api_token";

export interface RuleSetsTable {
	id: string;
	org_id: string;
	scope_type: RuleScopeType;
	scope_id: string;
	rule_preset: string | null;
	default_action: string;
	/** JSON Rule[], the rules added on top of the rule preset's. */
	rules: string;
	updated_at: string;
}

export interface AuditEventsTable {
	/**
	 * Database-generated: SQLite's rowid (integer primary key) or PostgreSQL's identity bigint.
	 * PostgreSQL returns bigint as a string; listAuditEvents converts it to a number.
	 */
	seq: Generated<number>;
	id: string;
	org_id: string;
	ts: string;
	actor_type: string;
	actor_id: string;
	on_behalf_of_user_id: string | null;
	action: string;
	target_type: string | null;
	target_id: string | null;
	/** Canonical JSON. */
	detail: string;
}

export interface ModelPresetsTable {
	org_id: string;
	kind: ModelPresetKind;
	/** JSON ModelRef; null: unset. */
	model: string | null;
	/** Custom system prompt; null: use the default prompt. */
	system_prompt: string | null;
	updated_at: string;
}

/** A session's run state (doc/design/agent-runtime.md "Session state"): roots and subagents share it. */
export type SessionState = "idle" | "running" | "awaiting";
/** What an awaiting session waits for; quota outranks approval, approval outranks authorization. */
export type WaitingKind = "quota" | "approval" | "authorization";

export interface SessionsTable {
	id: string;
	org_id: string;
	owner_user_id: string;
	conversation_id: string;
	parent_session_id: string | null;
	/** The session this one was forked from (doc/design/agent-runtime.md "Forking"); null for every other session. */
	forked_from_session_id: string | null;
	/** The source's final reply entry the fork's history ends at, inclusively; null without one. */
	forked_from_entry_id: ColumnType<string | number | null, string | number | null | undefined, string | number | null>;
	/** The root of this session's tree; the session itself for a root (doc/design/webui.md "Session list API"). */
	root_session_id: string;
	/** The schedule whose run created this root session; nulled when the schedule is deleted. */
	schedule_id: string | null;
	/** Generated or user-given title; null shows the WebUI's localized default (doc/design/agent-runtime.md "Title generation"). */
	title: string | null;
	/** Whether a title still wants generating; cleared by a success or a manual rename (SQLite/PostgreSQL 0/1). */
	title_pending: ColumnType<number, number | undefined, number | undefined>;
	/** The client request id that created the session and its first message; unique per owner. */
	create_request_id: ColumnType<string | null, string | null | undefined, string | null>;
	/** JSON ModelRef. */
	model: string;
	status: "active" | "archived";
	created_at: CreatedAt;
	updated_at: string;
	archived_at: string | null;
	/** Durable submission of the last input, for a parent waiting on this session's answer. */
	last_submission_id: string | null;
	/**
	 * JSON string[] of extension names the owner turned off for this session
	 * (doc/design/extensions.md "Extensions"). A subagent copies its parent's list and may only add to it.
	 */
	disabled_extensions: string | null;
	/**
	 * The session's system prompt, assembled at its first model request and used unchanged afterwards
	 * (doc/design/agent-runtime.md "Session system prompt"); null until then.
	 */
	system_prompt: ColumnType<string | null, string | null | undefined, string | null>;
	/** The session's own run state (doc/design/agent-runtime.md "Session state"); the session list aggregates it over the tree. */
	state: SessionState;
	/**
	 * JSON `TodoItem[]` of the root session's current list, written by `todo_write` (doc/design/todo.md
	 * "Storage"); null when the session never had one or the list was cleared.
	 */
	todos: string | null;
	/** JSON `TodoItem[]` frozen when a compaction was planned; appended to its summary on every request. */
	todos_at_compaction: string | null /** Why the session waits; null unless `state` is `awaiting`. */;
	waiting_kind: WaitingKind | null;
	/** While awaiting a quota: the exhausted level to top up. */
	waiting_level_id: string | null;
	/** While awaiting a quota: the level's parent agent handles it; null when the level is the root (its owner does). */
	waiting_handler_id: string | null;
	state_changed_at: string | null;
	/** When the tree last left `running` for `idle`/`awaiting`, so its owner has new output; roots only. */
	reply_at: string | null;
	/** When the owner last opened the tree; `reply_at > owner_read_at` means unread; roots only. */
	owner_read_at: string | null;
	/** Where the session was last used (doc/design/channels.md "Notifications"): `web`, a channel thread id, or null. */
	last_used_from: ColumnType<string | null, string | null | undefined, string | null>;
	/**
	 * Completion-notice wakes since the last user-authored input (doc/design/jobs.md "Completion notices"):
	 * capped by `jobs.max_consecutive_wakes` and reset by a user message.
	 */
	notice_wakes: ColumnType<number, number | undefined, number>;
	/** Remaining token quota at any level (doc/design/agent-runtime.md "Quota and token accounting"); null: unlimited. Signed: one call may overspend it. */
	quota_tokens: ColumnType<string | number | null, string | number | null | undefined, string | number | null>;
	/** The budget measure: output tokens spent by this session and its subagents. */
	budget_used_tokens: ColumnType<string | number, string | number | undefined, string | number>;
	/** The statistics measure: input + output tokens of this session and its subagents. */
	usage_tokens: ColumnType<string | number, string | number | undefined, string | number>;
	/** The input size of this session's own last main-agent call; null before the first. */
	context_tokens: ColumnType<string | number | null, string | number | null | undefined, string | number | null>;
	/** Own main-agent steps that ended in this session (doc/design/agent-runtime.md "Session statistics"). */
	stat_steps: ColumnType<string | number, string | number | undefined, string | number>;
	/** Own user inputs that led to at least one step. */
	stat_turns: ColumnType<string | number, string | number | undefined, string | number>;
	/** The newest submission already counted in `stat_turns`; null before the first step. */
	counted_submission_id: string | null;
	/** Total time to first streamed delta over the steps it was observed for. */
	stat_ttft_ms: ColumnType<string | number, string | number | undefined, string | number>;
	/** Steps whose first delta was observed (the divisor of the average TTFT). */
	stat_ttft_steps: ColumnType<string | number, string | number | undefined, string | number>;
	/** Total decode time (message end minus first delta) over the steps that had one. */
	stat_decode_ms: ColumnType<string | number, string | number | undefined, string | number>;
	/** Output tokens decoded in `stat_decode_ms`. */
	stat_decode_tokens: ColumnType<string | number, string | number | undefined, string | number>;
	/** Input (input + cache read + cache write) tokens of every call, accumulated up the tree. */
	prompt_tokens: ColumnType<string | number, string | number | undefined, string | number>;
	/** Cache-read tokens of every call, accumulated up the tree. */
	cache_read_tokens: ColumnType<string | number, string | number | undefined, string | number>;
}

/** One chat channel bot (doc/design/channels.md "Channels"). */
export interface ChannelsTable {
	id: string;
	org_id: string;
	/** Lowercase letters, digits and `-`, not starting with a digit; unique. */
	name: string;
	kind: "telegram" | "satori";
	enabled: number;
	/** The `secrets` row holding the credentials JSON, encrypted with the master key. */
	credentials_secret_id: string | null;
	/** JSON of kind-specific non-secret settings (a Satori gateway's URL, platform and bot id). */
	config: string | null;
	/** Plain text shown to users before they link a chat. */
	link_instructions: string | null;
	/** The last platform update id handled, so a restart does not handle an update twice. */
	cursor: string | null;
	created_at: CreatedAt;
	updated_at: string;
}

/** One platform account linked to one CRH user (doc/design/channels.md "Accounts"). */
export interface ChannelAccountsTable {
	id: string;
	channel_id: string;
	platform: string;
	platform_user_id: string;
	/** The private chat to send to; Telegram's user id. */
	platform_chat_id: string | null;
	user_id: string;
	display_name: string | null;
	/** The platform's most recently reported language tag; null until the account's first message carried one. */
	language_code: string | null;
	linked_at: string;
}

/** A one-time link code, stored hashed (doc/design/channels.md "Accounts"). */
export interface ChannelLinkCodesTable {
	id: string;
	org_id: string;
	user_id: string;
	/** Hex SHA-256 of the code. */
	code_hash: string;
	expires_at: string;
	used_at: string | null;
	created_at: CreatedAt;
}

/** A private chat (and topic) mapped to one session (doc/design/channels.md "Conversations"). */
export interface ChannelThreadsTable {
	id: string;
	channel_id: string;
	platform: string;
	chat_id: string;
	topic_id: string | null;
	/** The session the thread is on; null while the thread holds a draft. */
	session_id: string | null;
	/** JSON draft settings before the first message starts a session; null on a thread with a session. */
	draft: string | null;
	/** 1 for a chat's current session; platforms with topics keep 0. */
	current: number;
	created_at: CreatedAt;
	updated_at: string;
}

/** One user's preferences (doc/design/data-model.md "User settings"). */
export interface UserSettingsTable {
	user_id: string;
	/** The UI and chat-bot language; null uses the browser's choice. */
	locale: "en" | "zh-CN" | null;
	/** JSON ModelRef for new sessions, thinking level included; null uses the session model preset. */
	default_model: string | null;
	/** RulePreset for new sessions; null means `ask`. */
	default_rule_preset: string | null;
	/** 1 shows a progress status/draft in chat while a turn runs. */
	show_progress: number;
	/** A linked chat account notifications go to when the WebUI is not open; FK channel_accounts.id, ON DELETE SET NULL. */
	default_channel_account_id: string | null;
	updated_at: string;
}

export interface ModelProvidersTable {
	id: string;
	org_id: string;
	provider_id: string;
	kind: "builtin" | "custom";
	builtin: string | null;
	name: string;
	base_url: string | null;
	secret_id: string | null;
	models: string | null;
	/** custom: JSON Record<string, string>, extra request headers. */
	headers: string | null;
	/** custom: JSON { headers?: string[], body?: string[] }, fields that carry the crh session id. */
	session_id: string | null;
	enabled: number;
	created_at: CreatedAt;
	updated_at: string;
}

export interface SshCredentialsTable {
	id: string;
	org_id: string;
	name: string;
	public_key: string;
	secret_id: string;
	created_at: CreatedAt;
}

export interface SchedulesTable {
	id: string;
	org_id: string;
	owner_user_id: string;
	name: string;
	/** The user message every run submits to its new session. */
	prompt: string;
	/** JSON ModelRef. */
	model: string;
	/** The new session's root quota; null means unlimited. */
	token_budget: ColumnType<string | number | null, string | number | null | undefined, string | number | null>;
	cron: string;
	timezone: string;
	/** SQLite/PostgreSQL store booleans as 0/1. */
	catch_up: number;
	enabled: number;
	/** ISO 8601 UTC; null while disabled. */
	next_run_at: string | null;
	/** The owner's linked chat account a finished run's report goes to; null means no report. */
	report_account_id: string | null;
	/** Which finished runs are reported; always "always" while no target is set. */
	report_on: ScheduleReportOn;
	created_at: CreatedAt;
	updated_at: string;
}

export interface ScheduleRunsTable {
	id: string;
	schedule_id: string;
	/** ISO 8601 UTC, the configured instant this run stands for (manual runs: the click time). */
	fire_time: string;
	manual: number;
	status: ScheduleRunStatus;
	/** Derived from the run id, so a retried submit finds the same session. */
	session_id: string | null;
	reason: string | null;
	created_at: CreatedAt;
	started_at: string | null;
	finished_at: string | null;
}

export interface SessionGoalsTable {
	session_id: string;
	id: string;
	objective: string;
	revision: number;
	state: import("@crh/api").GoalState;
	reason: string | null;
	reason_code: import("@crh/api").SessionGoal["reasonCode"];
	rounds: number;
	rounds_at_owner_input: number;
	owner_entry_id: string | null;
}

export interface SessionGoalRoundsTable {
	request_id: string;
	session_id: string;
	goal_id: string;
	round: number;
	submission_id: string | null;
}

export interface Database {
	orgs: OrgsTable;
	users: UsersTable;
	user_groups: UserGroupsTable;
	user_group_members: UserGroupMembersTable;
	libraries: LibrariesTable;
	library_files: LibraryFilesTable;
	library_skills: LibrarySkillsTable;
	image_cache: ImageCacheTable;
	web_sessions: WebSessionsTable;
	shares: SharesTable;
	server_meta: ServerMetaTable;
	settings: SettingsTable;
	secrets: SecretsTable;
	nodes: NodesTable;
	metric_series: MetricSeriesTable;
	metric_buckets: MetricBucketsTable;
	node_traffic: NodeTrafficTable;
	node_groups: NodeGroupsTable;
	node_group_members: NodeGroupMembersTable;
	node_access_grants: NodeAccessGrantsTable;
	enrollment_tokens: EnrollmentTokensTable;
	tasks: TasksTable;
	task_groups: TaskGroupsTable;
	ssh_credentials: SshCredentialsTable;
	signing_credentials: SigningCredentialsTable;
	authorizations: AuthorizationsTable;
	api_tokens: ApiTokensTable;
	rule_sets: RuleSetsTable;
	audit_events: AuditEventsTable;
	sessions: SessionsTable;
	session_goals: SessionGoalsTable;
	session_goal_requests: { session_id: string; request_id: string };
	session_goal_rounds: SessionGoalRoundsTable;
	model_providers: ModelProvidersTable;
	model_presets: ModelPresetsTable;
	channels: ChannelsTable;
	channel_accounts: ChannelAccountsTable;
	channel_link_codes: ChannelLinkCodesTable;
	channel_threads: ChannelThreadsTable;
	user_settings: UserSettingsTable;
	extensions: ExtensionsTable;
	extension_grants: ExtensionGrantsTable;
	external_calls: ExternalCallsTable;
	jobs: JobsTable;
	schedules: SchedulesTable;
	schedule_runs: ScheduleRunsTable;
}
