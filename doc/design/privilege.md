# Privilege and authorization

A privileged task runs on a node only after the node verifies an authorization — from crhs, from the
task's owner, or via a time-limited local approval window on the node. The node is always the final
authority. This document covers privilege modes, trust configuration, node-side validation, and
server-side authorization planning; wire formats live in
[Privilege messages](protocol.md#privilege-messages).

"Privileged" means "requires authorization", not necessarily "runs as root". crha runs as an
unprivileged network-connected process and an optional privileged process with no network access
(same binary, separate identities). Running the privileged process as e.g. `deploy` gates execution
as `deploy` behind authorization.

## Threat model and scope

| Concern | Handling |
|---|---|
| Compromised crhs | A `forward` node trusting only users cannot be made to run privileged tasks by crhs alone (except while an explicit local approval window is open). |
| Network attacker | End-to-end Noise channel ([Transport security](protocol.md#transport-security)). |
| Prompt injection, agent overreach, stolen API token | crhs rules plus the node's trust configuration. |

Local host threats (other local users or a compromised unprivileged crha forging socket frames) are
out of scope: the local Unix socket is unencrypted and trust reports are unsigned. Even a forged
request cannot execute without a valid authorization, and an attacker who already owns the host
controls more than the socket.

## Privilege modes

Configured per node in `crha.toml` and reported to crhs:

| Mode | Behavior | Who can authorize privileged work |
|---|---|---|
| `forward` | Forwards to the privileged daemon over Unix socket | Signers trusted by `privileged.toml` |
| `native` | Spawns a short-lived helper via `sudo -n`, `doas -n`, or `run0` | crhs, gated only by crhs rules |
| `ignore` | Runs like an ordinary task | crhs, gated only by crhs rules |
| `reject` | Refuses all privileged tasks (default) | Nobody |

Only `forward` is a cryptographic security boundary. `native` obtains another identity
non-interactively (allowing passwordless helper execution already grants crhs that identity).
`ignore` fits nodes where crha itself runs as root; SSH nodes behave like `ignore` with a notice.

### Native mode

`native` invokes `crha privileged stdio` under the target identity rather than running commands
directly through `sudo`:

- Unprivileged processes cannot signal privileged children (killing `sudo`/`doas` leaves them
  running); cancellation and timeouts must travel over `crh-priv` to a helper with the target
  identity (including when a privileged file transfer never opens its data connection).
- File tasks also require the target identity.

Because sudoers sees only `crha privileged stdio`, per-command restrictions require `forward` mode.
Instead, the helper writes JSON audit records (full task spec or terminal open/exit/close) to
stderr, which the unprivileged parent relays into crha's log/journal as the sole privileged audit
trail in `native` mode. Escalation failures never fall back to unprivileged execution. A privileged
[terminal](pty.md#privilege) gets its own dedicated helper process for its entire lifetime (refusing
other tasks or terminals on that helper). `run0` support is experimental.

## The privileged mode

In `forward` mode, the privileged daemon listens on a local Unix socket, authenticates peers via
`SO_PEERCRED` (unprivileged crha uid for tasks; `local` trust uids for approval windows), maintains
the replay-preventing used list, and writes a durable JSON audit log of every accepted/refused task
and terminal lifecycle event (mirrored concisely to process logs/journald).

Editing `privileged.toml` is itself a privileged `file.write` + reload (`SIGHUP`), requiring an
existing trusted authorization or local access; recommended crhs trust entries deny writes under
`/etc/crha/` (temporarily lifted while a local approval window is open). Invalid reloads keep the
active configuration in place; verify changes with `crha privileged check` and compare the trust
digest reported in crhs.

## Methods and targets

Every privileged operation maps to a method and canonical target matched by authorizations and guard
rules:

| Method | Operations | Canonical target |
|---|---|---|
| `exec` | `exec` | POSIX-shell-quoted argv (shell tasks render as `/bin/sh -c <script>`) |
| `file.read` | `file.read`, `file.stat`, `file.list` | Normalized absolute path |
| `file.write` | `file.write`, `file.edit`, plus `file.read` | Normalized absolute path |
| `upgrade` | `node.upgrade` | `<version> sha256:<hex>` |
| `pty.create` | Opening a privileged [terminal](pty.md#privilege) | POSIX-shell-quoted argv (empty string for login shell) |

Key invariants:

- **Canonical quoting** prevents later arguments or shell metacharacters from masquerading under a
  narrow command prefix (e.g. `prefix = "systemctl restart "` never matches `/bin/sh -c …`).
- **No symlinks on privileged files:** paths are resolved with `openat2(RESOLVE_NO_SYMLINKS)` and
  operated on via the opened fd (refused if `openat2` is unavailable, with no weaker fallback).
  Hard links and bind mounts are not blocked, so allowed directories must be writable only by the
  target identity. Reads/edits require regular files; only the 9 permission bits (`0777`) are
  permitted (setuid/setgid/sticky are refused and stripped on overwrite/edit).
- **High-privilege methods (`upgrade`, `pty.create`):** replacing crha or opening an interactive
  privileged shell grants full control of the privileged identity. Both are standalone methods:
  entries with `allow` rules deny them unless explicitly allowed, while deny-only entries must
  explicitly deny them (crhs warns on deny-only crhs entries that omit either). For `upgrade`, end
  version prefixes with a trailing space (`1.2.3 `) to avoid matching `1.2.30`.
- **Terminals:** authorized once at open via a `pty.create` spec containing only `argv`, reusing the
  exact same one-shot, used-list, local-window, and cosign machinery (terminal ID = task ID). Size
  and metadata stay outside the spec so resizes never invalidate an authorization.

## Authorizations

An authorization is a signed CBOR payload addressing nodes, optional command limit, validity window,
and optional one-shot task bindings ([Authorization object](protocol.md#authorization-object)). All
signatures on an authorization cover identical canonical bytes; crhs cosignatures travel separately
as [cosign tickets](protocol.md#cosign-ticket).

- **Mandatory deadline:** required everywhere (node, crhs, `crhu`) because there is no revocation;
  trust entries may further cap lifetimes via `max_ttl`.
- **Target nodes:** node UUIDs, node-group UUIDs (matched via node [trust aliases](#trust-aliases)),
  or `*`. Names resolve to UUIDs before signing so renames do not break authorizations.
- **Command limits:** `spec` binds `SHA-256(CBOR(TaskSpec))` (method, target, env, cwd, input hash,
  mode, owner — excluding crhs transfer routing IDs so group members share one hash). `prefix` binds
  only method and target prefix (not input/mode/owner). Unset means any command.
- **One-shot vs. reusable:** one-shot authorizations bind `(node_uuid, task_id)` pairs position by
  position with an `attempt` number; reusable authorizations apply until deadline (for schedules and
  `crhu grant`). crhs authorizations and per-task approvals are always one-shot.
- **Task groups:** expand to node UUIDs at signing so one user signature covers the whole group;
  each node accepts only its paired task ID, preventing cross-node replay.

### Used list

The privileged daemon persists every executed task to a used list before execution, preventing
replay of one-shot authorizations or task IDs across crashes. Entries expire shortly after their
authorization's deadline.

Replay protection has explicit bounds:

- **Eviction watermark:** if the list hits capacity while unexpired records exist, oldest records
  evict and an in-memory watermark rejects any authorization issued at or before the evicted record.
  Because the watermark is not persisted separately, if an evicted record has also been compacted
  from disk and the privileged daemon restarts, an unexpired authorization it previously covered can
  be replayed until its deadline.
- **`--no-persist-used` and moving `state_dir`:** keeping the used list in memory only (for
  low-endurance flash) or moving `state_dir` resets the used list on restart, exposing unexpired
  one-shot authorizations to replay until their deadlines.
- **Long clock rollback:** a rollback past the compaction/eviction window can likewise allow an
  evicted one-shot authorization to pass before its deadline ([Clock](#clock)).

The privileged `state_dir` (default `/var/lib/crha-privileged`) must be owned by the privileged
user, non-writable by group/others, with no ancestor writable by the unprivileged account.

### Signing methods

| Signer | Format | Signing location |
|---|---|---|
| crhs | SSHSIG (Ed25519) | Inside crhs |
| User SSH / FIDO key | SSHSIG (`ssh-keygen -Y sign`) | User workstation via `crhu sign` |
| User Passkey | WebAuthn assertion | WebUI |

SSHSIG reuses existing SSH keys, agents, and FIDO touch without `crhu` touching private keys. With
`crhu sign --spec`, `crhu` decodes the canonical spec, verifies `spec_sha256`, and displays every
field before signing (`--content` additionally checks a local file's hash against the spec input,
such as an unpacked crha release binary).

- **Credential registration:** SSH keys prove possession by signing a single-use, 10-minute server
  challenge in the separate `crh-register-v1` namespace (preventing cross-use with authorizations);
  Passkeys prove possession via WebAuthn attestation. Owners can rename or delete only their own
  credentials; renaming changes only the display label.
- **Passkey trust boundary:** because the WebUI signing page is served by crhs, a compromised crhs
  could display one spec while presenting another challenge. Passkeys are therefore not treated as
  stronger than offline SSH keys verified through `crhu`.
- **Replay and UV:** WebAuthn signature counters are ignored (synced Passkeys report 0) because the
  used list handles replay; trust entries can require user verification (`require_uv`).

## Trust configuration

Nodes declare trusted signers in `privileged.toml`
([Privileged configuration](../guide/reference/privileged-config.md)):

| Role | Signer | Capabilities |
|---|---|---|
| `crhs` | crhs signing keys | `execute`, `cosign` |
| `user` | User SSH/FIDO key or Passkey | `execute`, `require-cosign` |
| `local` | Local Unix UIDs (`crha approve --for`) | Opens local window (no task limits) |

`execute` allows authorizing alone; `cosign` allows crhs to confirm `require-cosign` user
authorizations (only crhs can cosign). A `crhs` entry with only `cosign` can never authorize alone.
Entries can constrain tasks via guard rules, `env_allow`, `max_ttl`, `require_spec`, `require_task`,
and `require_uv`; `local` entries allow only `uids` and `max_window`. `privileged.toml` must be
owned by the privileged user and not writable by others; unknown keys, duplicate names, or duplicate
keys across entries are errors. crhs provides a trust-config generator (used by both the WebUI
dialog and API) that emits a `crhs` `execute` entry by default or switches `crhs` to `cosign` when
user credentials are selected.

### Guard rules

Guard rules are a simple filter per trust entry: each rule names a method and optional `prefix` or
whole-target RE2 `regex` (neither matches all targets of that method). `deny` runs first (any match
refuses); then, if `allow` is non-empty, at least one allow rule must match. Empty lists impose no
limit.

- `allow file.write` implies `file.read` on the same paths; `deny file.write` blocks writes only.
- Rules match targets, not content or stdin; use `spec` authorizations when content matters.
- `PATH` is always fixed. Without `env_allow`, other environment variables (e.g. `LD_PRELOAD`,
  `BASH_ENV`) are permitted and can bypass command rules — entries relying on guard rules should
  explicitly list allowed variable names in `env_allow` (exact names, no wildcards).
- The node is the authority on RE2 compilation; crhs plans conservatively if a pattern fails to
  compile (allow misses, deny matches).

### Cosigning

With `require-cosign`, every execution of a user's authorization (one-shot or reusable) also needs a
short-lived (5-minute) crhs [cosign ticket](protocol.md#cosign-ticket) confirming `(node, task,
attempt)` in the separate `crh-cosign-v1` namespace. Neither crhs alone nor a user bypassing crhs
rules can run privileged work.

- crhs signs one shared ticket per dispatched group batch (splitting per node if size requires) and
  re-signs for retry attempts.
- Guard rules, `require_spec`, and `max_ttl` on the `crhs` entry do not restrict cosigning.
- Tickets are audited (`authorization.cosigned`) and not stored; the user's authorization stays
  unmodified.

### Trust aliases

`aliases` lists node-configured UUIDs (typically node group UUIDs) accepted as the node's own
address, letting reusable group authorizations work while the node — not crhs — controls group
membership. crhs warns when a node's aliases drift from its crhs group memberships (an extra alias
is dangerous because group authorizations still work on the node). If a stored group authorization is
blocked solely by a missing alias on a `forward` node, crhs fails the task with `alias_missing`.

## Validation flow

The privileged daemon checks every `task.start` (and synthetically constructed `pty.open`) in nine
steps before acknowledging:

1. **Peer:** `SO_PEERCRED` uid matches unprivileged crha (or a `local` entry for window commands).
2. **Task:** file paths satisfy [Methods and targets](#methods-and-targets).
3. **Signatures:** match each signature to a trust entry and verify; unknown keys are ignored, while
   a bad signature for a trusted key invalidates the whole authorization. First passing candidate in
   steps 4–8 wins.
4. **Body:** addresses this node (or alias), within clock tolerance, not expired, and satisfies
   `max_ttl` and `require_spec`.
5. **One-shot & replay:** task ID unused, issued after eviction watermark, one-shot bindings match
   `(node, task, attempt)` (mandatory for crhs and `require_task` entries).
6. **Command limit:** `spec` matches `spec_sha256` or `prefix` matches method and target prefix.
7. **Entry policy:** entry has `execute`, passes guard rules and `env_allow`, and satisfies
   `require_uv`.
8. **Cosignature:** if `require-cosign`, verifies a valid, unexpired cosign ticket from a `crhs`
   `cosign` entry matching this authorization, node, task, and attempt.
9. **Record and run:** writes the used list and local audit log before starting (refusing the task
   if logging fails). For `pty.open`, terminal size is validated before writing the used record so
   bad dimensions cannot burn a one-shot authorization.

While a [local approval window](#local-approval-window) is open, crhs signatures waive `max_ttl`,
`require_spec`, and step 7 (never user signatures); signature verification, node/expiry, one-shot,
and signed command limits still apply. All checks run before acceptance, so refusals have no side
effects and remain retryable. Privileged task input is staged to a private file and hash-verified
before process start.

### Clock

Signers stamp issue time and deadline; nodes check them within `clock_skew`. This is the only
mechanism depending on synchronized clocks (handshakes use server challenges). Clock rollbacks stay
protected for un-evicted one-shot records in the used list. Monotonic last-seen-time tracking was
rejected because a forward clock jump followed by NTP correction would lock out all authorizations.
crha's measured clock offset from crhs is diagnostic only and unrelated to `clock_skew`.

## Local approval window

A local administrator on the node opens a time-limited window via `sudo crha approve --for <dur>`
(inspected with `crha approve`, closed early with `sudo crha lock`), speaking directly to the
privileged socket with no crhs involvement.

- **Node-wide trust state:** opening a window releases all privileged tasks waiting on that node
  (across users and groups) using crhs's own signature. For single tasks on eligible nodes, crhs
  offers the window command as an option; task groups are never offered a window option.
- **What is waived vs. retained:** while open, crhs-signed authorizations bypass `execute`, guard
  rules, `env_allow`, `max_ttl`, and `require_spec` — deliberately allowing repairs including
  editing `/etc/crha/`. Signature validity, target node, expiry, one-shot/used-list checks, and the
  signed command limit remain enforced.
- **Lifecycle:** in-memory only (cleared on expiry, `crha lock`, privileged daemon restart, or a
  reload removing the `crhs` entry or opening uid). Duration is bounded by the caller's `local`
  entry `max_window` (default 1 hour). Requires at least one `crhs` trust entry so crhs signatures
  can verify.
- **Propagation:** every open, close, and expiry is logged locally and pushes a fresh
  `trust.summary`, triggering crhs to sync waiting tasks. crhs treats the window as open solely
  based on the node's reported state (never comparing the node's window timestamps against crhs's own
  clock).

Use a user-signed `spec` authorization instead when gating a single specific command.

## Waiting for signatures

A privileged task that passed crhs rules but needs authorization enters `awaiting_authorization`
(expiring after 24 hours with `expired`, distinct from non-expiring `awaiting_approval`). Owners can
sign from the approvals page, task page, or session tool card (Passkey, `crhu sign`, or `ssh-keygen`,
plus 5-minute reusable variants when accepted), or reject from the WebUI or chat (ending `rejected`
with `authorization_declined`, distinct from node-side `authorization_rejected`). Stopping a session
cancels its waiting tasks.

A wait transitions through `preparing` (options not yet planned; no chat card sent yet), `waiting`
(planned options ready), and `ended` (settled). A task group counts as one signature wait while any
member remains `awaiting_authorization`; rejecting it ends waiting members while already-dispatched
members continue (and refuse further retries if rejected by crha).

## Revoking trust

Individual authorizations have no revocation list: crhs is the untrusted party when revocation
matters and cannot reach offline nodes. Instead, revoke a signer by removing its entry from
`privileged.toml` and reloading (closing any active local window if its `crhs` or `local` entry was
removed). Rely on one-shot authorizations and short deadlines/guard rules for reusable grants.

## Server-side authorization

crhs plans authorization paths from cached node trust reports as a pure preview: the node always
re-verifies against live configuration, so server planning bugs can only delay or fail a task, never
grant extra privilege. Planning considers only the task owner's credentials, never shared users'.

### Trust cache

crha pushes trust reports after `hello`, on configuration/window changes, and before forwarding an
authorization refusal. Changes are audited.

- crhs plans from the latest stored report without tracking whether that report is still current (the
  node always makes the final decision). Nodes that have never reported leave tasks waiting;
  `privileged_unavailable` reports fail waiting tasks. Both digest changes and initial reports on a
  new connection sync waiting tasks.
- Submitted user authorizations are validated, stored by payload hash (merging additional signatures
  onto the same user's row; refusing collisions with other users or crhs), and trigger an async
  sync. A Passkey submission carries the exact payload bytes the browser signed so verification
  succeeds even if a concurrent sync pass refreshed the task's `sign` option in the meantime; after
  storage, the planner decides whether the authorization still applies to waiting tasks. Users can
  also draft reusable authorizations in the WebUI to sign via Passkey without `crhu`.
- **Forward-compatible open names:** unknown methods, guard match types, roles, or capabilities from
  a newer node decode intact; crhs plans conservatively (unknown allow misses, unknown deny matches,
  unknown role/capability entries skipped) and flags a warning.

### The planner

Planning is a pure, I/O-free state machine mirroring the node's validation logic. Given a task or
task group, cached trust reports, crhs signing keys, and the owner's stored authorizations, it
outputs one of:

- **usable:** ready to claim and dispatch on connected nodes (crhs signature, open local window, or
  matching stored user authorization plus cosign ticket if needed).
- **options:** ways the owner can authorize — `sign` (with exact canonical payload bytes, complete
  bound `TaskSpec` for `crhu sign --spec`, and matching SSH key hints; user entries with
  `max_ttl` < 1 minute are ignored) and/or `local_window` (single task only, when the node has a
  `local` entry and trusts a crhs key). Stored `sign` payload bytes and spec are reused across
  restarts and sync passes as long as the waiting task set, attempts, and accepting trust entries are
  unchanged and the payload is not due for refresh — a no-op pass writes nothing so an owner signing
  at that moment is not invalidated.
- **failure:** no usable path and no remaining option (preserving the last node rejection message
  when one exists):

  | Condition | Final state | Error code |
  |---|---|---|
  | No usable path or option, never refused by the node | `rejected` | `authorization_required` |
  | Refused by the node and all retry paths exhausted | `rejected` | Last node refusal code |
  | Blocked solely by a missing node-group alias | `errored` | `alias_missing` |
  | Node offline with no stored authorization or remaining `sign` option | `errored` | `node_offline` |

Bounds preventing retry loops:

- **At most two owner signatures per unit** (task or group): counts only owner authorizations stored
  after the unit was created that cover all currently waiting tasks/nodes and command (regardless of
  whether crha accepted them; multiple signatures on the same payload count as one authorization).
  Once two exist, `sign` is no longer offered.
- **Refusal memory:** a refused crhs signature rules out crhs signing until the node reports a new
  local window; a refused user authorization rules out all stored user authorizations created at or
  before it (newest authorizations are tried first).
- **Offline nodes:** if a stored user authorization already covers the task, it waits for the node
  to reconnect; if the owner can still sign, it offers `sign`; otherwise it fails immediately with
  `node_offline` rather than hanging behind a disconnected node.

### Authorization path

For a privileged task, crhs evaluates rules (skipped for direct WebUI actions), checks node mode
(`native`/`ignore` proceed, `reject` fails, `forward` continues), enters `awaiting_authorization`,
and requests a sync for the unit (the standalone task or its task group).

Each sync pass runs through a per-unit coalescing reconciler ([Concurrency](architecture.md#concurrency)):

- Reads all waiting tasks in the unit, runs the planner once, and applies the outcome with
  compare-and-set row checks (requesting another pass on conflict):
  - **usable:** claims tasks, signs one-shot crhs authorizations (5-minute default) or cosign tickets
    for the claimed attempts, and dispatches asynchronously.
  - **options:** persists options (arming a refresh timer for expiring `sign` payloads).
  - **failure:** ends waiting tasks `rejected` (or `errored` with `alias_missing`).
- Triggered uniformly by task entry, trust digest changes / reconnects, submitted authorizations,
  node refusals (which record what was ruled out and increment `attempt`), payload refresh timers,
  and startup/periodic sweeps.
- Task groups sync as a single unit: waiting members share one payload at the highest waiting
  attempt; nodes trusting Passkeys for different origins release incrementally across passes.
  Already-executed tasks are never rolled back.

### Authorization signing key

crhs stores one or more encrypted Ed25519 signing keys (creating one on first start) and always
picks the newest key trusted by a node's cached report for the needed capability. To rotate: add a
new key, distribute its public key to nodes and reload them gradually, then delete the old key once
unused (if compromised, also remove it from nodes). Deleting the last key disables crhs signing.

## Extension points

Signed trust bundles are not yet implemented, but trust entries already track their source and the
`role` field is an open name so an offline administrator key could sign versioned trust bundles
distributed through crhs without trusting crhs.
