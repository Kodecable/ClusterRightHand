# Extensions

Agent sessions access tools beyond the built-in cluster tools through **extensions**. Every
extension exposes a name, tools, availability, and state, and passes through the same discovery,
approval, job, and audit pipeline:

- **MCP extensions:** remote Streamable HTTP MCP servers configured by administrators (no untrusted
  in-process plugins, no local stdio processes outside the Cluster API, static request headers rather
  than per-user OAuth).
- **Built-in extensions:** shipped inside crhs — `crhs-docs`, `crhs-api`, and `crhs-ds-search`
  ([Built-in extensions](#built-in-extensions)).

Extensions are available to agent sessions only; crhs's own MCP server does not re-export extension
tools to external MCP clients.

## Extensions

| Field | Kind | Meaning |
|---|---|---|
| Name | Both | Unique lowercase identifier (`crhs-*` reserved for built-ins); used in tool names and rules |
| Description | Both | Constant in code for built-ins; for MCP, admin override or cached server `instructions` / `serverInfo.description` |
| Enabled | Both | Disabled extensions are invisible to sessions |
| List directly | Both | Exposes tools directly in the model's tool list (`ext__<ext>__<tool>`); on by default for built-ins |
| Availability | Both | Every user (built-in default) or granted users/user groups (MCP default) |
| URL, Headers | MCP | Streamable HTTP endpoint and encrypted static headers (never returned; changing URL requires re-entering/clearing headers) |
| Identity headers | MCP | Optional headers carrying CRH username and session ID (informational for server logs, not authentication) |
| Trust annotations | MCP | Honor server tool annotations for `ext.read` vs. `ext.write` (on by default) |
| Timeout | MCP | Per-call timeout (default 5 minutes) |

Built-in extensions are seeded at startup and cannot be deleted, though administrators can disable
them or restrict availability. New sessions enable all extensions available to their owner (unless
turned off in the session draft or settings); subagents inherit their parent's enabled set and can
only disable more.

### MCP connections

crhs connects on demand and caches each server's tool list, `instructions` (≤ 8 KiB), and
`serverInfo.description` (≤ 1 KiB) in the database so search, prompts, and the UI work across
restarts without live connections:

- **On demand and refresh:** calls connect (or reuse an open connection) and refresh tools unless
  the server advertises `tools/list_changed`. Idle connections close after 10 minutes; dropped
  connections reconnect on next use. Enabled servers also refresh daily (jittered), and new/edited
  servers refresh promptly. Failed attempts back off for 10 seconds (single-flight) while keeping
  the last cached tool list.
- **Schema and rev tracking:** each tool carries the `tools_rev` at which its definition, schema, or
  annotations last changed. Calls evaluate rules against the latest tool definition, reject stale
  arguments with `tool_changed` plus the updated schema, and reject post-approval calls if that
  tool's `tools_rev` moved while waiting (changes to unrelated tools do not invalidate an approval).
- **In-flight disconnects:** a lost connection during a call ends it `unknown` without retrying.

## Tools for the model

Keeping the tool list stable preserves provider prompt caches, so extension tools default to two
fixed discovery/invocation tools:

- **`search_tools`:** lexical BM25 search over available extensions' tools (or paged listing of one
  extension), returning full input schemas and annotations. Deterministic, with no embeddings or
  model calls.
- **`call_tool`:** invokes `<extension>/<tool>` with arguments.

Extensions marked **List directly** also expose tools directly as `ext__<extension>__<tool>` when
the combined name fits model provider identifier limits (64 chars of `[A-Za-z0-9_-]`); toggling
direct listing affects new requests. The session system prompt lists every available extension's
description, tool count, and availability so the model knows when to search.

## Rules and approvals

Extension calls evaluate through the same rule chain, presets, ancestor escalation, Auto Review, and
chat/WebUI approval surfaces as tasks ([Authorization rules](access-control.md#authorization-rules),
[Approvals](access-control.md#approvals)):

- **MCP methods:** `ext.read` when `readOnlyHint: true` and **Trust annotations** is on, otherwise
  `ext.write`, targeting `<extension>/<tool>` (`allow ext.write` implies `ext.read`; rules with
  `nodes` never match; external calls are never privileged).
- **Built-in methods:** `crhs-docs` and `crhs-ds-search` use `ext.read`; `crhs-api` maps directly to
  `api.read`/`api.write` on the target route with no duplicate approval ([API requests](#api-requests)).
- **Data exfiltration note:** outbound read tools (`crhs-ds-search` or read-only MCP search servers)
  are allowed by `Ask`; administrators who want approval on outbound queries can restrict
  availability or add explicit rules.

### External calls

Because tasks are node-bound, extension calls track approval and in-flight state on `external_calls`
rows keyed by the durable tool call ID for crash-replay deduplication:

- **Background runner:** `call_tool`, direct extension tools, and `api_request` accept `wait`
  (default 600 s in sessions, 30 s in MCP; max 600 s). Calls run in crhs's background runner backed
  by a [job](jobs.md#background-extension-calls); returning when `wait` expires stops only waiting,
  never the call. Cancelling the job, stopping the session, or timing out sends an MCP cancellation
  and ends the call `unknown`.
- **Pre-run re-checks:** after approval, crhs re-checks user grants, enabled state, and `tools_rev`
  before executing.
- **Timeouts:** MCP calls apply the extension's timeout as a hard cap while letting server progress
  notifications reset idle timers; timeouts end the call `unknown` without marking the server
  unavailable.
- **Replay and retention:** terminal rows clear arguments and keep only state and `finished_at` for
  one day ([Retention](data-model.md#retention)) as an "already ran" marker; in-flight calls across a
  restart end `unknown` and are never re-executed. Replays read the rendered result from `jobs`
  while retained.
- **Audit:** calls, Auto Review verdicts, approvals, and extension config edits are audited with
  truncated arguments, no secret headers, and URLs stripped to scheme/host/path.

## Results

Extension outputs normalize to the cluster tool format ([Tool output](agent-runtime.md#tool-output)):

- Text content applies standard truncation limits with a trailing metadata note; all MCP output is
  treated as untrusted data ([Prompt injection](agent-runtime.md#prompt-injection)).
- Images enter the [image cache](library.md#image-cache); structured content without text formats as
  compact JSON; resource links list URIs; binary/audio payloads report type and size only.
- `isError` sets the tool error flag. Rendered results stay on the `jobs` row (never on
  `external_calls`) while retained so `job_wait` and crash replays can retrieve them.

## Built-in extensions

| Extension | Tools | Purpose |
|---|---|---|
| `crhs-docs` | `search_docs`, `read_doc` | Search and read the running version's documentation and generated API reference |
| `crhs-api` | `api_request` | Execute an in-process crhs HTTP API request as the session owner |
| `crhs-ds-search` | `search`, `fetch` | Web search and Markdown page fetch via DeepSeek's Search/Fetch APIs |

Splitting `crhs-docs` and `crhs-api` lets administrators keep documentation enabled even if API
requests are disabled. Built-in extensions can declare plain and encrypted settings (e.g.
`crhs-ds-search`'s base URL and API key, shipped disabled because requests are billed); changing a
`url` setting requires re-entering or clearing its secrets, and unreadable encrypted secrets fail
saves explicitly rather than dropping silently. `crhs-ds-search` does not cache fetched pages (long
pages continue via offset) and retries transient upstream errors (`408`/`429`/`5xx`).

### Documentation

- `crhs-docs` serves the running version's `doc/` Markdown and text files (excluding binaries,
  images, and unimplemented drafts under `doc/proposals/`) plus an API reference generated at
  startup from non-`deny` route schemas (available even if `crhs-api` is disabled).
- `read_doc` lists directories, prints Markdown outlines with line counts when no section is given,
  reads whole sections including subsections when `section` is specified, and pages long text with
  `offset`/`limit`.
- `search_docs` uses the same lexical BM25 engine as `search_tools`, indexing each Markdown section
  (headings, ancestor headings, path/anchor, and body text) and returning matched snippets.

### API requests

Because crhs's HTTP API is internal with no external versioning guarantee
([Layering principles](architecture.md#layering-principles)), `api_request` pairs with the
runtime-generated `crhs-docs` API reference so models always see the exact running schema.

- **In-process execution:** dispatches directly through crhs's router (no loopback network hop),
  authenticated internally as the session owner and attributed to the session (shared users never
  lend their identity).
- **Route access:** routes declared `deny` (including SSE event streams), unknown routes, and paths
  outside `/api` are rejected outright. `allow` routes map to `api.read` and `ask` routes to
  `api.write` targeting `<METHOD> <path template>` ([Route definitions](webui.md#route-definitions)).
- **Canonical paths:** paths must be literal normalized paths (no traversal segments, backslashes,
  or encoded dots; query parameters go in `query`) so the matched rule template and routed handler
  cannot diverge.
- **Limits:** request bodies cap at 1 MiB; binary/streamed responses report type and size (use
  `copy_file` for file transfers).

## Extension points

- Exposing extension tools to MCP API-token clients under token rules.
- Per-user OAuth credentials for MCP servers.
- Adaptive direct-listing budgets once real-world tool counts are measured.
