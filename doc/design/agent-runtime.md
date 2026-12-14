# Agent runtime

The agent runtime runs every session as a pi-durable `Conversation`. It manages session lifecycle,
translates user inputs into model requests, exposes cluster and extension tools to the model, and
records run state, token usage, and generation statistics behind one facade so the rest of crhs and
the WebUI never depend on pi types.

## Why pi-durable

CRH builds on `pi-durable` and `pi-ai` (without `pi-env`, since nodes execute through the Cluster
API):

- `pi-durable` provides multi-conversation hosting in one process, commit-before-display durability,
  crash recovery, durable tool tasks that reattach on replay, idempotent submissions, and subagent
  conversations.
- `pi-coding-agent` (file-based sessions, single cwd, no subagents) and bare `pi-agent-core`
  (requiring custom persistence, compaction, and subagents) were rejected.

Because `pi-durable` is experimental, it is pinned exactly and isolated behind `AgentRuntime`
(guarded by tests forbidding pi imports outside the agent runtime and storage adapters).

## Storage

Durable tables live in the same database as crhs's tables under the `pi_` prefix so deployments back
up a single database:

- **SQLite** uses pi-durable's upstream storage on a second connection sharing crhs's serialized
  statement queue ([Storage backends](data-model.md#storage-backends)).
- **PostgreSQL** uses crhs's port of the SQLite schema, keeping records as JSON text (never JSONB)
  and adding the generated column for
  [conversation content search](data-model.md#conversation-content-search). An advisory lock enforces
  single-owner access.
- Both backends pass pi-durable's storage conformance suite in CI.
- Because durable commits cannot join crhs transactions, cross-layer consistency relies on
  idempotency: client request IDs deduplicate creates/submissions, and task/job IDs derived from
  durable tool calls let replays reattach instead of re-executing.

## Model configuration

Administrators configure model providers in the database (environment variables never silently alter
provider config; API keys are encrypted with the master key and never returned):

- **Built-in providers** inherit pi-ai's model catalog, context windows, and thinking support, using
  API keys (no per-user subscription OAuth).
- **Custom providers** target any Chat Completions or Responses endpoint with administrator-listed
  models, optional plain-text routing headers, and optional provider session-ID fields/headers for
  upstream prompt caching and affinity. Changing a provider's base URL requires re-entering or
  clearing its stored API key so credentials cannot be redirected silently.

To prevent unrelated prompts from poisoning a conversation's upstream prompt cache, each stream uses
its own stable provider session ID: the main conversation keeps durable's ID, while compaction, Auto
Review, and title generation derive distinct deterministic UUIDv5 IDs. Network fetch errors are
enriched with host and phase context where the provider adapter accepts a custom fetch. Cost is not
tracked, and compaction uses the session's own model.

### Model discovery

Custom providers support **List provider models** (`GET {baseUrl}/models` executed server-side with
the saved key and headers, 15s timeout). Selected models are added as Chat Completions models and
pre-filled from a cached `models.dev` catalog (`models-dev/api.json` under the data directory,
refreshed at most once per 24 hours via single-flight GET with atomic write, falling back to pi-ai's
bundled catalog or disabled via `[models] catalog_download = false`).

Catalog matching checks exact host + model ID first, then any provider with that ID, then the suffix
after the last `/`. Multiple matches take conservative minimums for context/output and intersections
for image/reasoning capabilities; unmatched models default to 32,768 context and 4,096 max output.
Reasoning models receive standard thinking config mapped from catalog effort options, editable
afterwards.

### Thinking levels

Thinking levels follow pi-ai (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Explicit
requests must be supported by the model; omitting a level picks the middle supported level above
`off` (preferring higher on ties, or `off` if unsupported). Subagents without an explicit model
inherit their parent's model and level. Level labels are never translated (custom display name if
defined, else raw ID).

## Cluster tools

Cluster tools are defined once and adapted to both pi-durable (agent sessions) and MCP so the two
surfaces stay identical:

| Tool | Purpose |
|---|---|
| `list_nodes`, `node_info` | Accessible nodes, facts, and node notes |
| `exec` | Run a command (foreground wait or background `exec` job) |
| `read_file`, `write_file`, `edit_file`, `list_dir`, `stat` | File operations on nodes or libraries |
| `copy_file`, `view_image` | Whole-file transfers, WebUI file deliveries, and cached image input ([Agent tools](library.md#agent-tools)) |
| `job_wait`, `job_cancel`, `job_list` | Follow, cancel, or inspect actor-scoped background [jobs](jobs.md) |
| `pty_open`, `pty_list`, `pty_read`, `pty_watch`, `pty_write`, `pty_resize`, `pty_close` | Interactive [terminals](pty.md#agent-tools) (agent sessions only when enabled) |
| `todo_write` | Root session's todo list ([Todo list](todo.md); omitted for subagents and MCP) |
| `search_tools`, `call_tool`, `ext__<ext>__<tool>` | Discover and invoke [extension](extensions.md#tools-for-the-model) tools |
| `search_docs`, `read_doc`, `api_request` | Built-in `crhs-docs` and `crhs-api` [extensions](extensions.md#built-in-extensions) |

Arguments are `snake_case`, node-scoped tools take `targets` (node/group references or `_all`), and
file modes are octal strings (e.g. `"0644"`). Unknown argument names are rejected before execution
with targeted suggestions naming valid fields rather than raw JSON-schema errors.

### Tool categories and shared components

Task-backed tools (`exec` and file tools) share one adapter that resolves targets, derives
replay-safe task IDs from the durable tool call, waits, and formats output:

- **`exec` and extension calls** accept `wait` (default 10 min in sessions, 30 s in MCP). `wait`
  only bounds how long the tool blocks (including approval/signature waits); on expiry it returns a
  waiting/running status with the job ID while work continues in the background
  ([Jobs](jobs.md#background-extension-calls)). The model sees only the job ID; underlying task IDs
  travel in WebUI-only `details`.
- **File tools** block until completion (including approval/signature waits) because they normally
  finish quickly; aborting the tool call cancels the task.
- **Batch execution:** a single non-group target creates one task; any group or multi-node list
  creates a task group with bounded parallelism, optional `fail_fast`, and bounded output
  ([Task groups](execution.md#task-groups), [Batch output](execution.md#batch-output)).
- **`unknown` tasks** return an error stating whether the command may have run; late node results
  append to the note without changing the `unknown` outcome.

### Read anchors

`read_file` pages by line offset (matching `grep -n` and avoiding mid-UTF-8 cuts). To avoid
re-scanning large SFTP or library files on deep pages, crhs keeps a bounded, in-memory,
cross-session cache of `(line → byte offset)` anchors tagged with a file version (SHA-256 for
immutable library objects; size + mtime + trailing 4 KiB hash before the anchor for SFTP; none for
crha, where local scans are cheap). Anchors contain no file content, stay outside the task spec and
authorization hash, and fall back to scanning from byte 0 on any mismatch.

**Known SFTP consistency gap:** because SFTP provides no device/inode and only one-second mtime
precision, an equal-size modification occurring within the same second that does not alter the
4 KiB verification window immediately before the anchor goes undetected, which can shift reported
line numbers on a deep page. `edit_file` matches text content rather than line numbers and is
unaffected; immutable library objects keyed by SHA-256 do not have this gap.

### Tool output

Raw `exec` output and `read_file` pages return as unescaped plain text followed by a bracketed note
block (node, state, truncation range, output file path, and privilege mode applied) so synthetic
metadata is unambiguous and `edit_file` matching stays exact. Lists and facts return compact JSON.

- **Sanitization:** NUL bytes and unpaired UTF-16 surrogates are replaced with `U+FFFD` before
  reaching the model or database ([Conversation content search](data-model.md#conversation-content-search)).
- **Size bounds:** a global backstop of 128 KiB / 2,560 lines applies to every tool result; paging
  tools use tighter per-page budgets (`exec`/`read_file`/extensions: 2,000 lines or 50 KiB; `pty`:
  40 KiB output + 8 KiB screen).
- **WebUI `details`:** tool results attach structured metadata (task/job IDs, outcomes,
  `copy_file` delivery descriptors) consumed by the WebUI and omitted from model prompts.

## Sessions

Each session binds a `sessions` row to a durable conversation owned by its creator (sharing never
changes whose node access or rules apply):

- **Idempotent creation:** created atomically with its first message using a client request ID;
  failed initial submissions roll back the session so empty sessions never exist.
- **Configuration:** title, model, remaining budget, and root rule preset take effect on the next
  model request; rejected model updates roll back the row.
- **Compaction:** runs automatically near context thresholds or on `/compact` (charged against
  quota). Root todo snapshots are frozen at compaction and re-attached to the summary message
  ([Compaction](todo.md#compaction)).
- **Event stream:** WebUI clients follow committed events (excluding system messages) with separate
  history paging; reconnecting refreshes from durable snapshots.

### Message delivery

| Sender, surface | Session state | Behavior |
|---|---|---|
| Owner (WebUI or chat) | `running` | Queued to steer at the next step boundary; WebUI offers **Send now** to reserve pending inputs, stop the active run, and start the next turn immediately (surviving restarts). |
| Owner (chat) | Waiting for approval/signature | Admitted, then pending waits are rejected so the message steers immediately. |
| Owner (WebUI) | Waiting for approval/signature/budget | Composer held by the decision dock. |
| Owner (chat) | Waiting for budget | Refused with a reply. |
| Shared user or subagent | `running` | Queued as a follow-up after the current turn. |

### Session goals

Owners of regular root sessions can set a persistent objective via `/goal <objective>` (up to 4,000
chars, submitted as an ordinary owner message), inspect it with `/goal`, or pause it with
`/goal pause` (not available on schedules or subagents). Goals transition between `working`,
`blocked`, and `complete` (reported via `goal_update`):

- Active (`working`/`blocked`) goals are injected into model requests, including across compaction.
- While `working`, crhs automatically triggers up to 16 sequential follow-up rounds between owner
  messages once the conversation, jobs, and completion wakes settle, using idempotent SQL/durable
  reservations for crash safety.
- A new owner message reopens a `blocked` goal (preserving its objective and last blocker) and
  resets the round budget; ordinary messages leave `complete` goals complete. Manual pause or stop
  transitions the goal to `blocked`; forks drop the active goal while retaining historical entries.

### Forking

An owner can fork any session at the final completed assistant reply of an ended turn (never mid-turn
or on tool/thinking entries), using a `requestId` for idempotency:

- Shares prior durable entries by reference via `Conversation.fork(at)` without copying transcripts.
- Creates an independent root session with fresh provider session IDs (isolating prompt caches), a
  deep copy of the source root's rule set, the source's current model/extensions/instructions, a
  copied todo list, and reset run state/quotas/usage/shares. Approvals, tasks, task groups, external
  calls, and subagents from the source are never inherited.
- Records `forked_from_session_id`/`forked_from_entry_id` without foreign keys so deleting the
  source leaves forks intact. API responses return `forkedFrom` only when the source still exists and
  the caller has permission to view it (otherwise `null`), preserving access isolation across shared
  sessions. Fork titles append a localized fork suffix within the 60-char limit and skip title
  generation.

## Model presets

Three administrator-configured model presets govern system prompts and helper models (distinct from
rule presets `Ask`, `Auto Review`, and `Yolo`):

| Model preset | Model | Purpose |
|---|---|---|
| Session | Chosen per session | Optional custom system prompt |
| Auto Review | Optional (defaults to root session model at `low` thinking) | Model and guidance prompt for [Auto Review](access-control.md#auto-review) |
| Title generation | Optional (defaults to session model at lowest supported thinking) | Model and prompt for session titles |

Each preset's editable prompt is paired with fixed protocol instructions in code.

- **Timeouts and retries:** conversation calls rely on the harness's 3-retry policy. Auto Review and
  title generation apply a 300 s idle limit (reset on every stream event, including thinking deltas)
  and a single shared 600 s overall budget across all attempts and backoff delays, clamping each
  attempt to the remaining budget. Auto Review runs at `temperature: 0`, retries transient
  provider/transport errors and idle timeouts up to 3 times with backoff, and gets 1 independent
  immediate retry for a missing or malformed `submit_review` tool call (never retrying deterministic
  provider errors, caller aborts, overall timeouts, or `high+approve` contradictions). Token usage
  accumulates across attempts, and any timeout or error escalates to the user. Title generation does
  not retry in-call.

### Session system prompt

Assembled once on the session's first model request and persisted verbatim so the provider prompt
cache stays intact across turns, restarts, and compactions (later edits to settings, skills, or
`AGENTS.md` apply to new sessions; forks and subagents assemble their own prompts):

1. **Session preset prompt** (or default assistant instructions).
2. **Fixed tool guide:** cross-tool rules (sent-time format, targets, read-before-write, approval/
   unknown outcomes, jobs, extensions, untrusted subagent summaries). Per-tool mechanics live in
   tool schemas shared with MCP.
3. **Owner context:** username, display name, up to 20 user groups (quoted as data), and accessible
   libraries.
4. **Mode note:** for subagents (parent sees only final answer; report instead of asking) and
   scheduled runs (unattended; follow schedule prompt strictly).
5. **Available extensions:** description and tool counts.
6. **Skills:** owner's indexed [skills](library.md#skills) (or an overflow notice).
7. **User instructions:** `AGENTS.md` from the owner's personal library (up to 32 KiB inline, else a
   pointer to `read_file`; [AGENTS.md](library.md#agentsmd)).

### Message time

Every submitted user message appends a persisted timestamp block (local date/time, weekday, IANA
zone, UTC offset, and zone source) so prompt caches stay stable while the model knows the current
time. WebUI uses the browser zone (falling back to server), schedules use their configured zone, and
chat/MCP/subagents default to the server zone. Transcripts, search, titles, and Auto Review read
only the first text block so the timestamp stays invisible to users.

### Title generation

Untitled user sessions generate a title asynchronously after their first run ends using the latest
user message and final answer. Manual titles or explicit clears always win atomically. Subagents
use their task prefix and scheduled runs use the schedule name. All titles are single-line strings
capped at 60 Unicode code points across creation, editing, forking, and generation.

## Subagents

Subagents are child sessions with their own immutable rule level (strictly narrowing ancestors),
optional token quota, and model, nested up to 2 levels below a root. Child IDs derive from the
parent's durable tool call for replay safety. Child conversations are independent of the tool call
that spawned them, so stopping a session explicitly cancels its entire subtree and jobs. Parents run
children foreground or `background: true` and manage them with `job_wait`, `job_cancel`,
`subagent_list`, and `subagent_decide`.

### Session state

Each session denormalizes its `run_state` (`idle`, `running`, or `awaiting` with priority
`quota > approval > signature`) for SQL filtering and sorting, updated via a per-session coalescing
reconciler:

- **Startup recovery order:** runtime dependencies initialize first, pi-durable resumes unfinished
  runs and tool calls, and — before crhs accepts external requests — stored `run_state` is reconciled
  against durable state, orphaned approval/signature waits with no active tool call are ended (while
  preserving waits held by live background jobs), and recovered runs remain watched until they return
  to `idle`. Terminal waits live in memory only and do not participate in crash recovery.
- Waits reflect tasks, external calls, and memory-only terminal waits ([Terminals](pty.md#approvals)).
- **Reviewing is not waiting:** requests under [Auto Review](access-control.md#auto-review) stay
  `running` until escalated; stopping a session or ending a run still rejects them along with all
  other waits and orphaned tool waits (live background jobs keep their waits).
- Crashes or failed writes bound recovery through pi-durable's retry/restart limits and expose the
  final failure on reconnect.

### Handling subagent requests

- Subagent approvals escalate up the rule chain to the nearest ancestor whose cumulative result is
  `allow`, then to Auto Review or the owner; quota exhaustions go to the direct parent (or owner for
  a root).
- Pending subagent requests and [job completion notices](jobs.md#completion-notices) attach to the
  handler's next tool result inside escaped tagged JSON blocks marked as untrusted data.
- If the handler is idle, crhs wakes it with a `crh.notice` entry (never a user message), avoiding
  polling loops.

## Defaults

| Setting | Default |
|---|---|
| `exec` output / spill threshold | Tail of 2,000 lines or 50 KiB (always spilled to node file on truncation) |
| `exec` command timeout | None |
| `read_file` page | 2,000 lines or 50 KiB |
| `list_dir` entries | 500 default, 5,000 max |
| `exec` / extension `wait` | 10 minutes (agent sessions), 30 seconds (MCP) |
| `node_info` notes | Truncated at 8 KiB |
| Search tools (`grep`/`find`) | None dedicated; use `exec` |
| Automatic compaction | pi-durable defaults (background before blocking threshold) |

## Quota and token accounting

Quotas are safety budgets (output tokens only, never cost or org/user limits) stopping runaway loops
and unattended schedules. Every completed model call charges all ancestor levels in the chain after
completion:

- **Enforcement:** a call may dip a level below zero; the next tool call pauses and asks the direct
  parent (or owner for a root) to grant more tokens or end the run (`quota.granted`/`quota.denied`).
- **Three separate measures:**
  - **Budget used:** output tokens across the session tree (independent of context length and cache
    hits; drives quota checks).
  - **Usage:** total input + output tokens across the tree (display only).
  - **Context fill:** latest main-call input size of this session only (excludes compaction, review,
    and title calls).
  - Unreported provider usage is estimated from request/response size.

## Session statistics

Main-agent calls record turns, steps, time-to-first-token, decode time, and tree-wide prompt cache
hit rate at the provider stream wrapper (display-only, no effect on quotas). Per-turn transcript
usage badges are computed on read over up to 512 entries per turn (omitted for longer turns,
unreported usage, and subagents).

## Node notes

A node note is a normal Markdown file on a crha node whose path crha reports in `facts`. `node_info`
returns it truncated to 8 KiB; edits use standard file tools (with full rules and audit). SSH nodes
have no notes. Because notes persist across sessions, they are a prompt-injection vector audited via
file writes.

## Prompt injection

Logs, node output, files, node notes, skill descriptions, and MCP responses can all carry attacker
content, so the model is never a security boundary:

- Execution and privilege decisions live outside the model in crhs rules and node trust configs.
- Auto Review isolates itself from assistant text, tool outputs, and node data using fenced JSON
  blocks ([Auto Review](access-control.md#auto-review)).
- Subagent summaries and library skills are quoted as untrusted data; library and node-note writes
  are audited.

## Dependency versioning

`pi-ai` and `pi-durable` are pinned to exact versions. Upgrades must pass the SQLite and PostgreSQL
storage conformance suites, metering/statistics tests, agent end-to-end tests, and performance
benchmarks ([Agent runtime tests](testing/server.md#agent-runtime-tests)), because storage or hook
changes can silently break persistence, recovery, or token accounting.
