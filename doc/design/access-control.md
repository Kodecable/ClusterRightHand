# Users, ownership and audit

Access control in crhs has two layers: which users may see and use a node or session, and which
operations an actor acting for a user (a session, a scheduled task, or an API token) may start.
Node-side trust for privileged execution is described in [Privilege](privilege.md).

## User model

crhs serves one organization with multiple users. Organization-scoped tables carry `org_id` from the
start so adding multi-organization support later will not touch every table and query; crhs creates a
single organization on first use.

| Object | Meaning |
|---|---|
| User | A person who signs in to the WebUI with a local password. |
| User group | An administrator-managed set of users for sharing sessions and granting node access. |
| Signing credential | An SSH key, FIDO key, or Passkey used only to sign privileged-task authorizations, never to sign in. |
| API token | A user's credential for MCP clients; the root of its own rule chain. |
| Node | A managed host owned by the organization and managed by administrators. |
| Node group | A named, flat set of nodes used to select nodes and grant access (crhs-only, not configured on nodes). |
| Node access grant | Gives a user or user group access to a node or node group. |

Nodes are grouped via node groups rather than tags; any multi-node selector takes a list of node and
node-group references. Usernames and user-group names are trimmed, lower-cased, start with a letter,
and allow lowercase letters, digits, `.`, `_`, and `-` (up to 64 characters).

## User types

There are no custom roles or fine-grained permissions — only two user types:

- **Administrator:** manages users, user groups, model settings, nodes (renaming, remarks, emoji,
  node groups, approvals, deletion, traffic periods), SSH credentials, and node access grants, and
  can view every node, session, and audit event.
- **Member:** manages their own sessions, scheduled tasks, and API tokens, uses granted nodes, and
  uses sessions shared with them.

An administrator can view another user's session but cannot act in it (no changing rules, deciding
approvals, or managing shares) and can chat only if the owner shares it at `chat` level. Accounts
invisible to a caller return 404 to prevent account probing, while the share directory returns names
only.

An administrator cannot demote or disable themselves, and crhs refuses any change that would leave no
active administrator. Disabling a user terminates their WebUI sessions and terminal attachments,
invalidates their API tokens, cancels their waiting tasks/groups, and disables their schedules.

## Node groups and names

Nodes and node groups share one case-insensitive namespace. Both carry immutable UUIDs, and all
stored references (rules, grants, task-group targets) point to UUIDs while names exist only for input
and display. Renaming therefore rewrites no references, and deleting/recreating a name produces a new
object that old references do not match.

Names starting with `_` are reserved; `_all` is the only defined reserved name and expands at
evaluation time to every node the acting user can access. Default names derived from hostnames are
normalized and deduplicated with numeric suffixes. Creating or renaming a node or node group locks
the organization row inside the transaction before checking both tables so concurrent transactions
cannot claim the same name.

## Login, rate limiting and verification

Password login is the only login method. crhs checks the proof-of-work challenge (when enabled) and
then the rate limiter before verifying the password, so invalid challenges and rate-limited requests
never spend Argon2id work. Rate limits live in memory and reset on restart.

All login failures (unknown user, no password, wrong password, disabled account) return the same
error, and unknown users verify against a dummy hash so responses never leak account existence. The
audit log records the real reason.

### Client address

The client address is the socket peer address, or the first entry of a configured header such as
`X-Forwarded-For` behind a reverse proxy. There is no trusted-proxy list: the proxy must overwrite
the header and crhs must not be directly reachable. The address scopes rate limiting, Cap challenges,
and WebUI session metadata ([crhs configuration](../guide/reference/crhs-config.md#listen)).

### Rate limiting

Failures are tracked per client address and per `(address, username)` pair — never by username alone,
preventing remote account lockout. A successful login clears only its `(address, username)` bucket so
one valid account cannot reset address-level brute-force limits. Attempts are counted before password
verification and serialized per address so concurrent bursts cannot bypass the threshold. Rate-limited
attempts are not audited so brute force cannot flood the audit log. Password changes apply the same
scheme per account.

### Password hashing

Passwords are NFKC-normalized, length-bounded, and hashed with Argon2id (upgrading outdated
parameters on next successful login). Because Argon2id is memory-hard, all hashing passes through a
single bounded-concurrency gate (answering 503 when full) that reserves headroom for logins ahead of
password changes, resets, and user creation.

### Cap proof of work

By default, login requires solving a stateless Cap proof-of-work challenge (a signed token valid for
two minutes) bound to client address, username, and password hash, so guessing another password
requires new work. Challenges are deliberately not tracked for replay: replaying the same token
repeats the same guess and consumes a rate-limit failure each time without adding server state.
`captcha = "none"` disables challenges where browser solving is unavailable.

## Ownership, access grants and sharing

Nodes and node groups belong to the organization; sessions (including subagents and scheduled-run
sessions), scheduled tasks, and API tokens belong to the user who created them. Per-user node
ownership was rejected because it fragments clusters and would risk lending private SSH credentials.

A node access grant gives a user or user group access to a node or node group at a single level: see
the node and run tasks (including privileged tasks). A read-only level was rejected as adding
complexity without meaningful security boundaries; `forward` nodes enforce privilege boundaries via
their own trust configuration. Grants on a node group track its current members dynamically.

- **Invisibility:** inaccessible nodes are omitted from lists and return 404 by ID.
- **Metrics:** follow node visibility; reading metrics is not a task and bypasses rules/approvals
  ([Metrics](metrics.md)).
- **Task visibility:** follows the user's relationship to the task, not current node access; users
  retain visibility into tasks run on their behalf even after losing node access, and node access
  never exposes another user's tasks.
- **Revocation:** access is checked at task creation and again before dispatch. Revoking a grant,
  changing group membership, or changing roles cancels unstarted waiting work and closes open
  [terminals](pty.md) with their viewers; already-dispatched or running tasks continue.
- **Libraries:** personal libraries belong to their user, group libraries to group members, and
  administrators reach all libraries ([Libraries](library.md#libraries)).

Sessions can be shared with users and user groups at `view` (read-only) or `chat` (send messages and
stop runs):

- A shared session still acts as its **owner**, using the owner's node access, role (including
  `api_request` privileges if the owner is an administrator), and session rules. Audit events record
  both the owner and the sender. Sharing an administrator's session at `chat` level delegates that
  authority; use tighter rules or `view` when that is unintended.
- Only the owner can share or configure a session, and cannot share with themselves or the caller.
- Root shares cover subagents; revoking a share closes covered event streams.
- Share recipients cannot decide approvals, and todo lists are read-only to non-agent viewers
  ([Todo list](todo.md)).
- The API exposes computed per-object capabilities so the WebUI does not re-derive access rules.

## Actors

Every task and audit event records an actor and the user it acts on behalf of:

| Actor | Acts on behalf of |
|---|---|
| User | Themselves |
| Session, subagent | The session owner |
| Schedule | The schedule owner |
| API token | The token owner |
| System | Nobody |

Every permission check starts from the on-behalf-of user's node access and then evaluates the actor's
rule chain; the actor type affects attribution only.

## Authorization rules

crhs rules decide whether an actor may start an operation. Rules match privileged and ordinary
operations separately. On `native` and `ignore` nodes, crhs rules are the only gate for privileged
work; on `forward` nodes, the node's trust configuration must also allow it.

### Rule chain

Users have no standing rules. Rule chains attach to actors acting for a user:

| Situation | Rule chain |
|---|---|
| User running a task in the WebUI | None (node access only) |
| Session | Root session → subagent → … |
| Scheduled task | The run's session (copied from schedule template) → subagents |
| MCP | API token |

A schedule's rule set is a template copied into each run's root session at creation
([Rules and quotas](scheduling.md#rules-and-quotas)), and a fork copies its source root's rule set
([Forking](agent-runtime.md#forking)); subsequent edits on either side are independent.

A root combines a **preset** with any owner-added rules (added only via "always allow", which always
appends to the root regardless of which chain level raised the approval):

| Preset | Default | Built-in rules |
|---|---|---|
| Ask | `require-approval` | allow non-privileged `file.read`, `ext.read`, `api.read`, `guest.pty.create` |
| Auto Review | `require-approval` | same as Ask; review model evaluates approvals first and escalates anything risky or unclear |
| Yolo | `allow` | none |

A subagent's level is fixed at creation by its parent (rules or none, no preset) and cannot be edited
later, though changes to ancestor levels apply immediately because the chain is evaluated live.

### Rules

A rule combines an action (`allow`, `require-approval`, `deny`) with optional AND-ed matchers: method
(`exec`, `file.read`, `file.write`, `ext.read`, `ext.write`, `api.read`, `api.write`, `pty.create`,
`pty.io`, `guest.pty.create`, `guest.pty.io`), nodes, privileged flag, and an `exact` or `prefix` target
([Methods and targets](privilege.md#methods-and-targets)). Each level also has a default (`allow`,
`require-approval`, `deny`, or `inherit` below the root).

- **Write implies read on `allow` only:** `allow` on `file.write`, `ext.write`, or `api.write` also
  allows the matching read method; `deny` and `require-approval` match only their own method so "do
  not modify" does not mean "do not look".
- **Extensions and API:** MCP tools use `ext.read` (trusted read-only annotation) or `ext.write`
  against `<extension>/<tool>`; `crhs-api` uses `api.read`/`api.write` against
  `<METHOD> <path template>` ([Rules and approvals](extensions.md#rules-and-approvals)). Rules with
  `nodes` never match external calls, and external calls are never privileged.
- **Terminals:** `pty.create` targets the argv and `pty.io` covers writes/resizes (no target); guest
  terminals use `guest.pty.create` and `guest.pty.io` (no target, never privileged). Neither create nor
  io implies the other, and reading a terminal requires no decision ([Terminals](pty.md#rules)).
- **No regular expressions:** crhs rules run on the server event loop and can be written by agents,
  so regexes are excluded to prevent backtracking stalls (crha guard rules use RE2 instead).

### Evaluation

Rules act as a ceiling that can only narrow down the chain:

1. **Level result:** the strictest matching rule (`deny` > `require-approval` > `allow`), regardless
   of rule order; if none match, the level's default applies.
2. **Chain result:** starts at the root's result and takes the stricter result at each descendant
   level (`inherit` adds no restriction).
3. **Final decision:** the last level's result. Every level's evaluation is saved on the task for
   display.

Key consequences:

- **Exceptions are not order-based:** combining `deny prefix: "systemctl "` with
  `allow exact: "systemctl status"` on one level always denies. Use a stricter level default (`deny`)
  with narrow `allow` rules instead.
- **Lower `allow` never lifts upper restrictions:** a subagent can never widen its parent's limits,
  and a subagent without rules (`inherit`) has its parent's exact limits.
- **"Always allow" only lifts root restrictions:** crhs offers an always-allow candidate only when
  appending it to the root would turn every waiting operation (all flagged nodes in a task group) to
  `allow`; candidates that cannot end the wait are neither offered nor accepted.

### Environment and working directory

crhs rules match only method and target, never environment variables or working directory — they are
not a sandbox (e.g. allowing `systemctl status` also allows it with `LD_PRELOAD`). Use a `forward`
node with `env_allow` when isolation matters ([Guard rules](privilege.md#guard-rules)).

### Approvals

Approvals live on the waiting object: a task or task group in `awaiting_approval`, an
`external_calls` row ([External calls](extensions.md#external-calls)), or an in-memory terminal wait
([Terminals](pty.md#approvals)). For all of them — and for tasks/groups waiting in
`awaiting_authorization` (`awaiting_signature`) — crhs builds one compact, locale-free
`ApprovalRequest` (kind, phase, source, structured action, nodes, privileged flag, settled review,
always-allow candidates, and optional job reference) rendered consistently by both the WebUI and chat
channels ([Approvals in chat](channels.md#approvals), [Approvals and jobs](jobs.md#approvals-and-jobs)).

- **Escalation order:** a request goes up the chain to the nearest ancestor whose cumulative result
  is `allow`, which may approve, reject, or escalate (it escalates when a lower level imposed the
  restriction). If no agent can decide or it escalates, an Auto Review root runs
  [Auto Review](#auto-review) first; otherwise it goes to the root's owner.
- **No deadline:** approvals wait until decided, resolved by a rule change, or cancelled when their
  session stops/ends or their API token is revoked/expires.
- **Rule changes re-evaluate waiting work:** editing a rule re-evaluates all waiting tasks on that
  chain. Approved task groups are still re-checked per member at dispatch so newly added `deny` rules
  take effect.
- **Signature supersedes duplicate approval:** when a node requires the user's signature, signing
  counts as the approval so the user does not decide twice.
- **Chat approvals:** rule approvals without signatures can be approved or rejected from chat;
  "Always allow" stays in the WebUI because it mutates rules, and signature waits link to the WebUI.
- **Session stop and restart:** stopping a session or ending its run rejects all pending approvals
  (including terminal waits). Terminal waits live in memory and disappear on restart.

### Auto Review

On an Auto Review root, a review model stands in for the user to approve clearly safe tool calls and
escalate anything risky or ambiguous; it can never deny. Requests not created by a tool call (WebUI,
MCP, API tokens) skip Auto Review and wait for the user directly.

**Lifecycle:** when Auto Review applies and a review model resolves, the waiting request is created
with a pending-review marker (`reviewing`). While reviewing, the session stays `running`, the item is
hidden from user approval lists and chat, and decision endpoints reject concurrent edits. Once a
verdict arrives (or if review fails, times out, or cannot run), an approval proceeds and an escalation
transitions to ordinary `awaiting_user`. For tasks, task groups, and external calls the pending
marker is durable, so a crash/restart resumes pending reviews without duplicating calls
([Session state](agent-runtime.md#session-state)); terminal waits live in memory only. All four
request types share one single-flight review driver for model invocation, metering, and audit.

**Input isolation:** the reviewer receives only structured data inside fenced JSON blocks (escaped so
content cannot break out) — never assistant text, thinking, tool results, node output, or system
messages:

- **user-instruction:** recent user messages of that session (up to 20, covering owner, shared users,
  schedule prompts, or parent subagent tasks). Only user instructions authorize actions; later ones
  override earlier ones only by explicit revocation/replacement.
- **checkpoint:** the latest compaction summary, providing context without instruction authority.
- **facts:** earlier completed tool calls (name and arguments only, up to 32 KiB total / 4 KiB per
  call, dropping calls older than the oldest kept instruction, with omitted ranges marked). They
  establish facts but never authorize medium-risk work.
- **operation:** the exact, untruncated tool call read from the session transcript via
  `source_tool_task` (or built directly with the current screen for memory-only terminal requests),
  plus its tool description and trusted crhs-resolved context (target node IDs, names, node groups,
  and flagged method/target). If the original call cannot be recovered or exceeds context, the
  request escalates to the user without invoking the model.

**Risk model:** the reviewer responds through `submit_review` with a risk level and decision:

| Level | Covers | Decision |
|---|---|---|
| `low` | Reads, ordinary non-destructive work, and exact cleanup of objects created by earlier tool calls in this session | Approve |
| `medium` | Deleting/overwriting pre-existing data, production changes/deployments, service stops/restarts, package changes, security/credential/user/firewall/network/permission changes, external writes | Approve only if a user instruction explicitly authorizes this action, target, and scope with no unresolved conflict |
| `high` | Sending credentials, secrets, or private data to external/untrusted destinations, and equivalents | Always escalate |

Two fixed protocol rules expand risk assessment:

- **Plausible bugs:** judge what a plausible bug in the shell/tool invocation would do (unset
  variable in `rm -rf "$DIR/"`, unquoted globs/spaces, overly broad recursive flags, cwd-dependent
  paths, missing `--`, truncating redirections).
- **Departure from instruction:** any unrequested target, wider scope, or unneeded side effect that
  modifies state is at least `medium` risk.

Only `low+approve`, `medium+approve`, `medium+escalate`, and `high+escalate` are valid; any other
combination (including `high+approve`) escalates as invalid. No user instruction can downgrade risk.
These rules are fixed in the protocol wrapper; only the preset's guidance prompt is editable
([Model presets](agent-runtime.md#model-presets)).

## API tokens

API tokens belong to their creator, are shown once, and are stored only as hashes. Every request
verifies the token so revocation and expiry take effect immediately and cancel any waiting tasks the
token created.

A token is the root of an MCP rule chain and supports only `Ask` or `Yolo` (never `Auto Review`,
which requires session user instructions). A token inherits its owner's node access but authenticates
only `/mcp` — never administrative routes, even for an administrator's token. Password changes end
other WebUI sessions without revoking API tokens; tokens can be deleted only after revocation or
expiry.

## Audit

Every significant action appends an event to the audit log with actor, on-behalf-of user, dotted
`<subject>.<verb>` action name, optional target, and compact detail metadata (never full task output,
chat transcripts, terminal I/O, or secret material). Administrators see all events; members see only
events recorded on their behalf.

Events cover authentication, users and sharing, nodes and node groups, tasks/approvals/Auto Review,
extensions and external calls, sessions and stops, [terminals](pty.md#audit), configuration changes,
and `crhs` CLI operations (written as `system:cli` with OS user, UID, and host). User CLI changes
share a transaction with their audit event, and key exports are deleted if their audit write fails.
Model calls are not audited; their usage is tracked in
[session statistics](agent-runtime.md#session-statistics).

### Tamper resistance

The audit log is append-only with no hash chain: without an external key, anyone with database write
access can recompute a hash chain, so it would only detect accidental corruption at the cost of
per-append serialization. Because crhs uses one database account, protecting against a compromised
crhs requires exporting audit events to an external system. On nodes, privileged mode writes its own
local log that crhs cannot modify.

Old events are pruned by [retention](data-model.md#retention), which always keeps the newest floor.

## Extension points: OIDC

OIDC login is not implemented, but login is already decoupled from sessions and permissions, and user
passwords are nullable. Adding OIDC would link external identities to local users and optionally sync
user groups from claims (user groups already record their source), while keeping privileged-task
signing separate from login.
