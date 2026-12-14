# Data model

crhs stores its state in one relational database — SQLite or PostgreSQL — using a single schema for
both. crhs accesses its own tables through Kysely, while pi-durable keeps its tables in the same
database under the `pi_` prefix ([Storage](agent-runtime.md#storage)). Table definitions live in
`server/src/storage/schema.ts` and migrations in `server/src/storage/migrations/`; this document
describes the storage conventions, constraints, search design, and retention policy.

## Storage backends

SQLite serves single-machine setups, small installations, and debugging. PostgreSQL is for team
deployments with many users and long conversation histories. Maintaining one schema and running every
migration on both dialects prevents divergence.

Conventions shared across both dialects:

- **Primary keys** are UUIDv7 strings ordered by creation time, avoiding dialect-specific UUID types
  while preserving insert-order index locality.
- **JSON** is stored as `text` and parsed in crhs; `JSONB` is avoided because it reorders keys and
  rejects certain escapes.
- **Timestamps** are ISO 8601 UTC strings; **booleans** are `0` and `1`.
- **Large counters and byte counts** that can exceed 2^31 (task I/O and caps, library quotas and file
  sizes, image cache bytes) use `bigint` on PostgreSQL (`integer` on SQLite is already 64-bit). The
  PostgreSQL driver parses `int8` globally as JavaScript `number` (all stored values stay below 2^53)
  so read sites never risk string concatenation on missed conversions. Smaller fields (IDs, exit
  codes, ports, flags) stay `integer`.

On SQLite, crhs and pi-durable open two connections to the same file. Because `node:sqlite` is
synchronous, both connections funnel all statements through one serialized queue, with transactions
holding the queue from `BEGIN IMMEDIATE` through commit/rollback. SQLite runs in WAL mode with
`synchronous = NORMAL`: an application crash loses no committed transactions, though a power loss can
drop the last few without corruption.

On PostgreSQL (14+ recommended), crhs enables `lz4` TOAST compression on conversation records at
startup rather than in a migration, so databases upgraded to an `lz4`-capable server pick it up
automatically.

## Naming and identifiers

References store the target's UUID, with three exceptions: an authorization's ID is the SHA-256 of
its payload (making it self-verifying), audit events use a database-assigned sequence number, and
durable rows use pi-durable's own IDs.

- **Shared node/group namespace:** nodes and node groups store both the display name and a lowercase
  key ([Node groups and names](access-control.md#node-groups-and-names)). Uniqueness within each
  table is a database constraint; uniqueness across both tables is enforced transactionally in crhs.
- **Foreign keys** are used where the target is fixed and cascades with its parent. They are omitted
  for polymorphic references (shares, access grants), history that must outlive its subject (a task's
  node or group, a fork's source session), and references into `pi_`-prefixed durable tables owned by
  pi-durable; those deletions are handled explicitly.
- **`org_id`** appears on every organization-scoped table even though crhs currently creates a single
  organization, so multi-organization support will not require rewriting every table
  ([User model](access-control.md#user-model)).

## Schema migrations

Migrations are numbered, explicitly listed TypeScript modules (never directory-scanned, so source and
bundled builds run the exact same list) executed at startup before serving. The chain starts at
`0001_initial` (`v0.4.0-rc.1`, creating all base tables and seeding the default organization and
built-in extensions) and is strictly append-only ([Compatibility](compatibility.md#database)):
released migrations are never edited, renamed, reordered, or squashed.

- Every migration runs on both dialects and inlines any helpers it needs so later application changes
  cannot alter past migrations.
- All pending migrations run inside a single transaction (including transactional DDL on SQLite), so
  a failed upgrade leaves the schema untouched.
- Because SQLite cannot alter constraints or drop columns referenced by foreign keys, such migrations
  rebuild the table while keeping foreign key checks enabled.
- Widening an `integer` column to `bigint` is PostgreSQL-only (SQLite ignores integer width).
- pi-durable's PostgreSQL tables maintain their own version chain; a database newer than the binary
  refuses to open.

## Conversation content search

Only PostgreSQL searches message content; SQLite searches session titles only. On PostgreSQL, the
durable adapter maintains a generated column holding each entry's searchable text: user-typed text
(the first text block, excluding attachment notes and timestamps) and assistant text, omitting
thinking, tool calls, tool output, and compactions. Extraction tolerates malformed shapes (returning
nothing instead of failing) and caps length without altering the underlying record.

Because PostgreSQL text rejects `U+0000` and lone UTF-16 surrogates, a failing generated column would
abort durable commits and take down every active session. crhs therefore sanitizes text entering
messages or leaving tools, and the SQL extraction function replaces NUL escapes with `U+FFFD` as a
second line of defense.

Every search keyword must match either the title or an entry in the session tree via substring scan.
No index is created yet; adding a `pg_trgm` GIN index is the planned step when scale requires it
(full-text search would change substring and tokenization semantics). Enabling the column rewrites
the entries table once and roughly doubles compressed message text storage.

## Domain tables and invariants

Detailed behavioral rules live in each subsystem's design doc; this section summarizes the key
storage boundaries and invariants.

### Users, settings, and secrets

- **Users and credentials:** signing credentials require proof of possession before insertion (an
  SSHSIG over a server challenge or Passkey attestation). Passwords are nullable for future OIDC
  users; accounts are disabled rather than deleted. API tokens, WebUI session tokens, enrollment
  tokens, and channel link codes are stored only as hashes
  ([Access control](access-control.md#ownership-access-grants-and-sharing)).
- **Settings:** org-scoped runtime settings live in `settings` as validated JSON per key and reload
  in memory on every write. Per-user preferences (`user_settings`) are created lazily on first change;
  missing rows mean defaults. Unlinking a channel account clears any `default_notification_account`
  pointing to it (`ON DELETE SET NULL`).
- **Secrets:** private keys and credentials (SSH keys, model API keys, channel secrets, extension
  headers, crhs's Noise and authorization signing keys) live in `secrets`, encrypted with the master
  key with row ID and kind bound as associated data so ciphertexts cannot be transplanted between
  rows. `server_meta` records a non-secret master-key identifier to detect a mismatched key file at
  startup.

### Nodes

A node row stores registration state (`pending` or `active`), Noise public key (crha) or hop routes
with pinned fingerprints (SSH), last reported facts and privilege mode, cached trust report and
digest ([Trust cache](privilege.md#trust-cache)), and crhs-side display metadata (`user_remark` and
`emoji`, kept separate from the node-local notes file in [Node notes](agent-runtime.md#node-notes)).

- Online status and run identities are never persisted; they come from live connections.
- Node metrics (`metric_series`, `metric_buckets`) and rolling 30-day traffic counters
  (`node_traffic`, rolled lazily on read or flush) cascade on node deletion
  ([Metrics](metrics.md#storage)).

### Tasks, rules, and authorizations

- **Tasks and task groups:** store their spec in [JSON storage form](protocol.md#json-storage-forms)
  (without bulk input bytes), lifecycle `state`, compare-and-set `rev`
  ([Task row concurrency](execution.md#task-row-concurrency)), rule-chain evaluation, approval/Auto
  Review state, authorization plan (keeping exact `sign` payload bytes and spec across restarts),
  kept head/tail output, and result. Complete output stays on the node.
- **Pending input lifecycle:** input needed to dispatch a waiting task or group is stored in
  `pending_input` while awaiting approval or authorization, cleared once claimed for dispatch (the
  in-flight send holds the extracted bytes in memory), re-persisted if a node refuses authorization
  before acceptance and the task returns to waiting, and cleared when a task ends. This is why an
  interrupted claim cannot resume after a crhs restart
  ([No duplicate execution and authorization retry](execution.md#no-duplicate-execution-and-authorization-retry)).
- **No node/group FK on tasks:** task history survives node or group deletion.
- **`source_tool_task`** links a task, task group, or external call back to the durable tool task
  that created it so [Auto Review](access-control.md#auto-review) can inspect the exact original call
  (null for WebUI/MCP/API-token work).
- **Rules and authorizations:** rule sets belong to sessions, subagents, API tokens, or schedule
  templates (copied into each scheduled run's root session). Approvals are stored on the waiting task
  or external call rather than in a separate table. Authorizations are stored once per payload hash
  with all attached signatures; revocation and consumption live on the node
  ([Used list](privilege.md#used-list)).

### Agent

- **Sessions:** link durable conversations to their owner, tree, schedule, model, title, denormalized
  `run_state` (for SQL filtering/sorting), quota, token accounting, disabled extensions, latest
  origin (`last_used_from`, for chat notifications), completion-notice wake counter (`notice_wakes`),
  and todo snapshots (`todos` and `todos_at_compaction`, [Todo list](todo.md)). Unread markers exist
  only on roots; a per-owner creation request ID makes session creation idempotent. Fork origin
  columns carry no FK so deleting a source session leaves forks intact
  ([Forking](agent-runtime.md#forking)).
- **Jobs:** one row per model-started `exec` task/group, external call, or subagent run, keyed by a
  unique `call_key` derived from the durable tool call ([Jobs](jobs.md#job-model)). Projections
  (`state`, `outcome`, `wait`) are recomputed per job and `settled_at` is written once.
- **Extensions and external calls:** `extensions` stores both MCP servers (with cached tool list,
  `tools_rev`, and encrypted header secret) and seeded built-ins (whose descriptions stay constants in
  code). `external_calls` holds pending/in-flight external call approval state, including the
  per-tool `tool_rev` the call was judged against so an MCP tool definition change during an approval
  wait cannot bypass re-checking ([MCP connections](extensions.md#mcp-connections)); terminal rows
  clear their arguments and retain only state and `finished_at` as a crash-replay marker
  ([Extensions](extensions.md#external-calls)).
- **Channels:** `channels` stores bot configuration and encrypted credentials; `channel_accounts`
  uniquely binds a platform account to one CRH user; `channel_threads` binds each private chat to a
  session or `/new` draft ([Chat channels](channels.md)).
- **Schedules:** a schedule's run row is inserted before its session exists and is unique on
  `(schedule_id, fire_time)` to prevent duplicate triggers; the session ID is derived from the run ID
  for idempotent submission ([Schedule model](scheduling.md#schedule-model)).

### Libraries

`libraries` holds one row per user or user group with limits and usage; `library_files` tracks files
keyed by `(library_id, path)` while raw bytes live in the storage backend under random object keys.
Database rows are the source of truth and unreferenced objects are swept
([Metadata and objects](library.md#metadata-and-objects)). `library_skills` indexes valid
`skills/<name>/SKILL.md` files in the same transaction as file writes ([Skills](library.md#skills)).
A user group with a non-empty library cannot be deleted.

### Audit

Audit events are append-only, ordered by a database-assigned sequence number, stored in canonical
JSON, and carry no hash chain ([Tamper resistance](access-control.md#tamper-resistance)). A failed
audit write is logged but never fails the already-completed action.

## Retention

Retention periods in **System settings** govern finished tasks, authorizations, audit events, and
finished durable tool tasks
([crhs configuration](../guide/reference/crhs-config.md#system-settings)). An hourly sweep (also run
shortly after startup) deletes expired rows in small batches, sweeping each table independently:

- **In-progress work is never deleted:** only finished tasks, task groups, and settled jobs are
  eligible.
- **Minimum 1-day floor:** retention cannot be set below one day so a tool call replaying after a
  crash still finds its existing task/job/external call by ID instead of re-executing. Terminal
  `external_calls` rows are always kept for one day after `finished_at`; settled jobs follow task
  retention with the same one-day floor and fall back gracefully if their underlying task row was
  already swept ([Completion notices](jobs.md#completion-notices)).
- **Authorizations** are deleted once their deadline has passed by the retention period.
- **Channel link codes** are deleted as soon as used or expired.
- **Metric buckets** use per-level retention settings and remove orphaned series with them
  ([Metrics](metrics.md#storage)).
- **Audit floor:** the newest 16,384 audit sequence numbers are always kept, protecting against
  forward clock jumps wiping the log and preventing SQLite sequence reuse.
- **Durable tool tasks:** deleting finished durable tool tasks is the one operation outside
  pi-durable's public storage contract. It depends on invariants that must be re-verified on every
  pi-durable upgrade (only live tasks are scanned on recovery, terminal records are immutable, and
  live owners/wait targets do not change) and leaves alone any row still referenced or unparseable.
  Conversation content is never deleted by retention.
