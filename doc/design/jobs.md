# Jobs

A job is the model's unified handle on tool-initiated work that may outlive its tool call: an `exec`
task or task group, an extension call, or a subagent run. The model sees one id, one wait/cancel
interface, and one completion notice regardless of what runs underneath.

A job is a read-only projection and control handle, not a second control plane: tasks, task groups,
external calls, and subagent sessions keep their own tables, state machines, rules, approvals, and
signatures ([Layering principles](architecture.md#layering-principles)).

## Scope

| Tool | Job kind | Underlying work |
|---|---|---|
| `exec` (single / multi-node) | `exec` | One task or task group |
| `call_tool`, `ext__<extension>__<tool>`, `api_request` | `call` | One external call |
| `subagent` | `subagent` | Child session run |

- Only agent session and MCP tool calls create jobs (WebUI **Run task**, chat commands, and schedule
  machinery do not).
- File tools, `copy_file`, `view_image`, and directory copies stay synchronous without jobs so closing an
  abandoned request cancels the task instead of letting a write land later.

## Job model

Each job row (`jobs`, see [Data model](data-model.md#agent)) projects its underlying record
through a per-kind adapter (serialized per job to prevent out-of-order writes, reconciled on startup
before serving requests):

- **IDs**: `<kind>-<16 hex>` deterministically derived from the durable tool call key in agent sessions
  (so crashed/replayed calls find the same job), or a fresh random key for stateless MCP requests. IDs
  are not capabilities; every operation checks ownership.
- **States**: `waiting` (with `wait`: `approval`, `signature`, `quota`, or `decision`), `running`
  (including Auto Review `reviewing`), and `settled` (terminal, carrying unified `TaskOutcome`).
- **Settled is final**: once `settled_at` is set, projections never move a job back to `running` or
  `waiting`.
- **Subagent settlement invariant**: a `subagent` job settles only when the child session is idle, all of
  its own jobs have settled, and no pending notice wake for it is queued or in flight (unless the child
  has hit `jobs.max_consecutive_wakes`, in which case it settles with its existing answer).
- **Adapter boundary**: the job layer interacts with underlying records exclusively through a per-kind
  adapter (`project`, `wait`, `cancel`, `render`); adapters never write `jobs` directly.

### Ownership

A job is visible to and controllable by the actor that started it and its ancestor sessions up to the
root (plus the root's owner in the WebUI; share viewers see jobs read-only). An API token sees only jobs
it started; another session of the same user cannot access the job.

## Tools

- **Starting**: `exec` and extension tools accept `wait` (seconds, max `600`; default `600` in sessions,
  `30` over MCP). `wait` includes approval/signature waits and never cancels the work on expiry — it
  returns a still-running or waiting note with the job id. `subagent` supports foreground wait and
  `background: true`, both returning the job id.
- **`job_wait(job_id, wait?, attention?)`**: waits up to `wait` seconds and returns the same model-facing
  result format as the starting tool (`attention`, default true, returns immediately when a subagent job
  waits for the parent agent's decision). Reading a settled job marks its notice `collected`.
- **`job_cancel(job_id, reason?)`**: cancels via the underlying record's cancel path; settled jobs return
  their current state.
- **`job_list(state?)`**: lists this session's (or token's) jobs, newest first.

## Background extension calls

A `call` job executes its MCP request in a `crhs`-owned background runner so the call survives tool-call
return, using the extension's configured `timeout_ms` (resetting on progress notifications up to the
total limit). Calls waiting for approval start as `waiting` jobs and dispatch once approved. Because
`external_calls` stores no payload, a settled `call` job stores its truncated model-facing result in
`jobs.result` while retained ([External calls](extensions.md#external-calls)). In-flight calls on a
`crhs` restart settle as `unknown` without retrying.

## Completion notices

When a job settles without an active waiter collecting it:
- **Busy owner**: attached to the next tool result in a tagged block alongside pending subagent requests.
- **Idle owner**: `crhs` wakes the session with a `crh.notice` entry (not `pi.user`, so search, titling,
  Auto Review user instructions, chat history, and message timestamps ignore it). Subagent request and
  quota wakes use the same entry kind.
- **Metadata only**: notices carry only id, kind, action (whitespace-collapsed, clipped to 200 chars),
  and outcome — never untrusted output; the model calls `job_wait` to read output as a tool result
  ([Prompt injection](agent-runtime.md#prompt-injection)).
- **Serialization & wake cap**: notice delivery is serialized per session so concurrent completions batch
  into one wake. Wakes are capped at `jobs.max_consecutive_wakes` since the last user-authored message
  (default 10) to prevent self-exciting loops; beyond the cap, notices wait for the next tool result or
  user turn. MCP clients receive no notices.
- **State machine**: `notice` transitions `none` → `pending` (uncollected settlement) → `delivered` →
  `collected` (`job_wait`); pending notices are delivered on startup.

WebUI and chat channel notice rendering are specified in [WebUI](webui.md#message-rendering) and
[Chat channels](channels.md#notifications).

## Approvals and jobs

Approvals remain on their underlying records. `ApprovalRequest` includes an optional `job` summary
(`id`, `kind`, `action`) when tool-initiated, and jobs reuse `TaskAction` (including a `subagent`
variant) and `RequestSource` so the background bar, notices, and approval cards describe the same work
consistently ([Approvals](access-control.md#approvals)).

## WebUI and API

- **API**: `GET /api/jobs?session=…` (cursor-paginated), `GET /api/jobs/:id`, `POST /api/jobs/:id/cancel`
  (owner only), plus `job.changed` on the session event stream.
- **WebUI**: active jobs appear in the [Background bar](webui.md#background-bar), root session tree
  counts drive the [Sidebar list](webui.md#sidebar-list) indicator, and unsettled tool rows poll
  `GET /api/jobs/:id` ([Message rendering](webui.md#message-rendering)). Extension calls (which have no
  resource page) get an owner-only Stop control in the background bar.

## Lifecycle and retention

- **Run end**: ending a turn leaves background jobs running and preserves their approval waits
  ([Session state](agent-runtime.md#session-state)).
- **Stop & deletion**: stopping a session (or schedule preemption) and deleting a session first mark all
  unsettled jobs in the tree `collected` durably so settling work cannot wake a stopped/deleted session,
  then cancel all underlying tasks, calls, subagents, and waits.
- **Scheduled runs**: finalize only when the root session is idle and owns no unsettled jobs
  ([Scheduled tasks](scheduling.md)).
- **Limits & retention**: unsettled jobs per session/token are capped by `jobs.max_running` (serialized
  check+insert, failing with `job_limit`). Settled jobs follow task retention while always kept at least
  1 day after `settled_at` for crash-replay idempotency ([Retention](data-model.md#retention)).
