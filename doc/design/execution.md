# Execution plane

The execution plane delivers tasks to nodes and returns their results. It knows only tasks: each
task names one node, one kind, and one specification. It does not know which agent, session, or
model created a task; crhs records that origin beside the task
([Layering principles](architecture.md#layering-principles)). The wire protocol is in
[Protocol](protocol.md).

## Task model

A task is one execution on one node and never moves to another node. A task group is one call across
several nodes, expanding into one ordinary task per node.

A tool call can derive its task ID from the call itself so that replaying the call after a crash
returns the existing task instead of running the command twice.

### Task types

| Kind | Behavior |
|---|---|
| `exec` | Runs an argv directly, or a shell command through the node's `sh`. |
| `file.read` | Reads a page of whole lines, bounded by line count and size, reporting range and EOF. |
| `file.write` | Writes a file atomically; create-only unless `overwrite` is set. |
| `file.edit` | Replaces text segments, each required to occur exactly once in the file (including overlapping starts). |
| `file.stat` | Returns file metadata. |
| `file.list` | Lists a directory up to a size limit. |
| `file.push` | Receives a whole file from crhs on a data connection and writes it atomically. |
| `file.pull` | Sends a whole regular file to crhs on a data connection. |
| `node.upgrade` | Receives a new crha binary on a data connection and hands off installation; always privileged and sent only to nodes advertising it in `hello` ([crha self-upgrade](distribution.md#crha-self-upgrade)). |

File results travel in the task's structured result, never in the output stream. `file.push`,
`file.pull`, and `node.upgrade` move bulk bytes over separate data connections
([File plane](library.md#file-plane)). An interactive shell is a separate [terminal](pty.md) object,
not an `exec` mode.

Only `exec` tasks support timeouts; file tasks end only by completion or cancellation. A task's
`attempt` increments only when a privileged task is retried after an authorization refusal.

### The exec environment

crha never inherits its service environment into tasks. Each `exec` task starts with a fixed minimal
environment (identity variables for the target account, a UTF-8 locale, and `PATH`) plus the task's
own `env`, keeping behavior independent of how crha was launched. Interactive terminals have their
own login-shell environment rules ([Terminals](pty.md#environment)).

- In unprivileged mode, task `env` may override any variable including `PATH`. Privileged mode fixes
  `PATH` and enforces `env_allow` on `forward` trust entries
  ([Guard rules](privilege.md#guard-rules)).
- Nodes discover `sh` and `bash` at startup; rules and authorizations canonically render shell
  commands as `/bin/sh -c '…'` regardless of the node's actual `sh` path
  ([Methods and targets](privilege.md#methods-and-targets)).
- Because crha builds without cgo, it resolves accounts from `/etc/passwd` only. `CRHA_TASK_*`
  overrides allow specifying identity and shell for LDAP/SSSD accounts; tasks cannot set these
  variables themselves.

### File tasks

Edits run entirely on the node: the file is read, matched, modified, and written back locally. The
matched snippet acts as the optimistic concurrency check — edits to unrelated parts succeed while
conflicting edits fail cleanly — and approvals bind the edit payload itself. Matching treats CRLF
and LF equally while preserving surrounding bytes and applying the file's detected line ending to the
replacement.

- **Safe defaults:** `file.write` refuses to overwrite existing files unless `overwrite` is set.
  Omitted owner or group on overwrite preserves the existing target's attribute.
- **Permission bits:** only the nine standard permission bits (`0777`) are allowed; special bits
  (setuid/setgid/sticky) are rejected and cleared on overwrite/edit
  ([Methods and targets](privilege.md#methods-and-targets)).
- **Atomic writes and symlinks:** writes stage to a temp file in the target directory and rename
  (world-writable directories without the sticky bit are unsupported). Unprivileged writes follow
  symlinks; privileged tasks refuse them.
- **Regular files and names:** reads and edits require regular files (no devices or FIFOs). Non-UTF-8
  filenames and symlink targets are replaced with `U+FFFD` on the wire so listings always encode.

### Process groups and cleanup

Every `exec` task runs in its own process group. On exit, timeout, or cancellation, crha signals the
entire group (SIGTERM followed by SIGKILL after a grace period) using PID-reuse-safe waiting where
the kernel supports it, so accidental background children cannot outlive the task. Services meant to
persist must be started via `systemctl` or `setsid`.

### State machine

```text
awaiting_approval ──▶ awaiting_authorization ──▶ dispatched ──▶ running ──▶ exited
        │                     │   ▲                  │             ├──▶ errored
        ├──▶ rejected         │   └── auth retry ────┘             ├──▶ cancelled
        └──▶ cancelled        └──▶ expired                         └──▶ unknown
denied (by a rule, at creation)
```

- **Pending:** `awaiting_approval` (rule/agent/Auto Review/user approval; never expires) and
  `awaiting_authorization` (signature wait; expires after 24 hours,
  [Waiting for signatures](privilege.md#waiting-for-signatures)). Tasks without a rule chain (such as
  direct WebUI actions) skip `awaiting_approval`.
- **In flight:** `dispatched` (released to the node, not yet started) and `running`.
- **Terminal:**
  - `exited`: the command ran and returned an exit code (including non-zero; success vs. failure is
    part of `outcome`, not `state`).
  - `errored`: platform failure preventing execution or completion (`node_offline`, `node_deleted`,
    `node_access_revoked`, `dispatch_interrupted` after a crhs restart, connection failure).
  - `rejected`: explicit rejection by a user or ancestor agent, or authorization planning exhausting
    all paths with no option left ([The planner](privilege.md#the-planner)) (`denied` is reserved for
    creation-time rule denial).
  - `cancelled`: cancelled before, while waiting, or while running (a running task keeps whatever exit
    code, signal, and output it reported).
  - `expired`: signature wait timed out.
  - `unknown`: contact with the node was lost and whether the command finished cannot be determined.

Approved tasks are never queued for offline nodes: on release, they wait only the short offline
grace and then end `errored` (`node_offline`). A task group interrupted by restart or internal error
ends `interrupted` (cancelling unstarted members and skipping missing nodes without retry).

### Task outcome

crhs classifies every terminal task once into a single `outcome` shared by model-facing text and all
WebUI/chat surfaces, using strict precedence: `cancelled`/`expired` > `unknown` > timed out >
signalled > `rejected`/`denied` > platform error > exit code. `cancelled` and `expired` are neutral;
`unknown`, timeouts, signals, rejections, denials, errors, and non-zero exits are failures. Task
groups follow the same rules (failing if any member failed). Every task view also exposes one
structured action object derived from its stored spec so all surfaces render commands and file
operations consistently.

`unknown` is the sole state for uncertain execution (unrecovered disconnect, node restart, or
unconfirmed dispatch). crhs never guesses; the user or agent decides whether to inspect and retry.

### Node offline

When a task is ready to dispatch to a disconnected crha node, crhs waits a 30-second grace period for
reconnection and otherwise fails it with `node_offline`. This absorbs brief network blips and crhs
restarts without letting tasks queue indefinitely. Tasks waiting on human approval are unaffected
until released.

### No duplicate execution and authorization retry

A task ID executes at most once:

- **Retry scope:** only a pre-acceptance authorization refusal retries, returning the task to
  `awaiting_authorization` with an incremented `attempt`.
- **Unconfirmed dispatch and reconnect race:** if a connection drops after sending `task.start` but
  before acceptance, crhs never resends. If the node reconnects, `hello` normally reconciles it —
  however, if the new connection's `hello` queried open tasks before this row was claimed, the ready
  connection disarms the reconnect grace and nothing else would settle the row. crhs therefore sends
  one follow-up `task.query` on the new ready connection so the task either continues running or
  settles as `unknown(dispatch_unconfirmed)` instead of remaining stuck in `dispatched`.
- **No persistence on crha:** crha keeps running tasks only in memory, so a crha restart turns its
  previous tasks `unknown(executor_restarted)`.

Failure recovery across interruption points:

| Interruption point | Recovery outcome |
|---|---|
| Still in `awaiting_approval` or `awaiting_authorization` | Resumes waiting from persisted state |
| Approved/claimed for dispatch, before `task.start` is sent (crhs restart) | `errored(dispatch_interrupted)` — no approval waiter remains and pending input was cleared on claim, so keeping it waiting would hang reattached tool calls forever |
| `task.start` sent, connection breaks before acceptance | Reconciled via reconnect `hello` / follow-up `task.query`, never resent |
| Reconnect grace expires before acceptance is confirmed | `unknown(dispatch_unconfirmed)` |
| Accepted/running task loses contact past reconnect grace (or SSH disconnect) | `unknown(connection_lost)` |
| crha restarts and no longer knows an accepted task | `unknown(executor_restarted)` |

### Task cancellation

Cancelling a waiting task ends it immediately as `cancelled`. Cancelling a claimed task marks the
row `cancelled` before notifying the node so restarts cannot lose the cancellation and unsent
dispatches abort cleanly (late `task.exit` events still record final metadata without changing the
state). Cancelling a running task signals its runner (crha or SSH process group). crha remembers
cancellations that arrive ahead of `task.start` so racing cancels are never lost.

### Task row concurrency

Multiple paths update task rows (dispatch, approvals, signatures, node events, disconnects,
authorization syncs, sweeps). Three invariants keep updates safe:

1. **Compare-and-set row versioning:** every update checks and increments `rev` through a single
   task-row write module; version conflicts re-read and re-evaluate.
2. **Short non-blocking per-task turns:** a per-task queue reduces write contention, with each turn
   strictly read-decide-write. Network waits happen outside turns, and lock/queue nesting follows one
   direction (task → trust) to prevent deadlocks. Turns and sync passes may request an authorization
   sync but never await one.
3. **Synchronous HTTP only for state capture:** submitting a signature or editing a rule persists
   state and returns immediately; background reconcilers handle dispatch and offline grace periods.

### Task purpose

Internal UI browsing (WebUI file-manager listings and stats) tags tasks with `purpose = "browse"`.
Only file-manager endpoints can set a purpose, never task APIs, agent tools, or MCP, so agents
cannot hide activity. Default task lists hide purposive tasks unless filtered; rules, approvals,
audit, and retention treat them identically to ordinary tasks.

## Task groups

A task group executes one specification across multiple nodes (node/group references or `_all`; a
single node creates an ordinary task).

- Expansion is capped at 512 nodes (larger requests fail explicitly rather than truncating).
- Members run with bounded parallelism (default 10, max 100).
- States are `awaiting_approval`, `awaiting_authorization`, `running`, `finished`, `interrupted`,
  `rejected`, and `cancelled`.
- Members are independent with no rollback. One approval covers the group, while each member is
  re-checked against current rules at start so newly added `deny` rules take effect. A member whose
  node was deleted before task creation is recorded as `skipped` and remaining nodes continue.
- Task groups have no separate signature deadline: each waiting member expires individually, and a
  group whose waiting members all expire ends `finished` with a neutral `expired` outcome. An
  interrupted group is never retried and already-executed members are not rolled back.
- `fail_fast` stops launching new members after a failure without cancelling already-started ones
  (retryable authorization refusals do not trigger it).

## Output

- **Merged stream:** stdout and stderr share one pipe (`2>&1`), matching what the model, output file,
  and WebUI consume.
- **Bounded server retention:** crhs keeps only bounded head and tail slices; the model sees the
  tail.
- **Complete output on the node:** crha spills full output to a node-local file readable only by
  crha's user (single tasks spill past threshold; batch tasks always spill), readable later via
  `file.read` and pruned by age and total size. SSH nodes do not create output files.
- **Resumable delivery:** output carries byte offsets; crha buffers unacknowledged output until
  `task.exit.ack` and resumes after disconnects or crhs restarts. If the node loses buffered bytes,
  `task.exit` stops at the last contiguous byte and sets `output_lost` so callers know output is
  incomplete.
- **Separate notices:** crhs-generated notices (such as ignored privilege flags on SSH nodes) are
  stored outside the output stream so file reads remain exact.

### Batch output

A task group fixes its output mode at creation:

| Mode | Default for | What crhs keeps |
|---|---|---|
| `status` | `exec` groups | Status, exit code, and node output file path (no streaming). |
| `text` | `exec` groups requesting output | Tail of each node's output. |
| `head` | All file-operation groups | Head of each node's output so `file.read` pages can continue independently. |

Output is bounded both per node and across the group (first-come budget) so crhs memory stays
bounded regardless of group size; full output remains in each node's output file.

## Client connection lifecycle

Each crha node maintains one persistent control connection to crhs, sending Noise-layer pings every
30 seconds (with jitter) and closing after 90 seconds of silence so proxies cannot spoof liveness.

### Reconnect

On disconnect, crha keeps running tasks and buffering output while reconnecting with exponential
backoff (1s to 60s). On reconnect, `hello` reports running tasks, `welcome` returns crhs's received
output offsets, and crha resumes streaming; tasks crha no longer knows become `unknown`.

- Disconnects exceeding the reconnect grace (default 2 minutes) report affected tasks as `unknown`
  to callers; late results are still recorded on the task row without changing the already-returned
  `unknown` status.
- Large inputs (up to 64 MiB) stream in chunks only after task acceptance, so authorization refusals
  avoid wasted transfers. Interrupted input transfers do not resume and fail the task.
- After a crhs restart, crha tasks get the reconnect grace while SSH tasks become `unknown`
  immediately.
- A re-enrolled node connects as `pending` and does not satisfy the reconnect grace of tasks from
  its old identity.

## SSH transport

SSH nodes require no agent installation and sit behind the same task interface as crha nodes:

| Capability | crha | SSH |
|---|---|---|
| Commands and file operations | Yes | Yes (SFTP for files) |
| Resume after disconnect | Yes | No (`unknown`) |
| Connection direction | Node connects to crhs | crhs dials node's SSH port |
| Privileged tasks | Per privilege mode | Runs as SSH user, with a notice |
| Complete output file | On the node | None |

The `privileged` flag still governs crhs rules and approvals on SSH nodes so workflows remain
portable across transports, while execution runs as the SSH user.

### SSH execution

- New connections discover `sh` and `bash` just like crha.
- Remote commands are wrapped to report a unique process-group marker on stderr before merging
  stderr into stdout (tolerating noisy login shells); cancellation and timeouts signal that process
  group over a second SSH channel, falling back to channel close if the marker was never received.
- Pre-start cancellations prevent execution entirely.
- Each node reuses one pooled SSH connection with keepalives, retrying once on a dead pooled
  connection before command start. Route edits or node deletion immediately close the pooled
  connection (in-flight route edits cause dialled connections for the old route to be discarded).
- Pre-start failures report `connect_failed` or `host_key_mismatch`; post-start disconnects become
  `unknown`.
- [Metrics](metrics.md#ssh-nodes) collection shares the pooled connection via a fixed read-only
  script outside the task model.

### Jump hosts

SSH routes support up to five jump hosts (like `ProxyJump`), each with its own credential and
separately pinned host key fingerprint. A failure on any hop ends the route.

### Adding an SSH node

Administrators manage organization-scoped SSH credentials (private keys encrypted with the master
key), probe each hop's host fingerprint without authenticating, and explicitly confirm/pin every hop
before saving — there is no trust-on-first-use. Editing a route re-probes changed or added hops,
keeps unchanged hops' pinned fingerprints, and closes the pooled connection on save while preserving
the node's ID, groups, grants, and history. SSH nodes have no standing online/offline status;
last-seen reflects the most recent task.

### Requirements on the node

- Login shell must support POSIX syntax (bash, zsh, dash, ash, ksh; not fish, nushell, or csh).
  Restricted shells and `ForceCommand` are unsupported.
- File tasks require SFTP.
- Commands run non-interactively without a PTY; SSH nodes do not support [terminals](pty.md#scope).

### SFTP file operations

SFTP file tasks mirror crha's semantics with four limitations: owners/groups cannot be set by name,
create-only writes are check-then-rename rather than atomic, writes are not fsynced, and mtimes have
one-second precision. Deep `file.read` pages use valid [read anchors](agent-runtime.md#read-anchors)
and rescan from the start otherwise. Reads and edits still require regular files.

## Reload and upgrade

- **Reload:** each crha process reloads its own config on `SIGHUP`, rejecting invalid files without
  dropping active config. Settings requiring restart (state directory, privilege mode) are logged.
- **Remote config changes** are ordinary privileged tasks; schedule restarts briefly after task
  completion (e.g. `systemd-run --on-active=2s`) so the task can report before crha restarts.
- **Self-upgrade** uses `node.upgrade` tasks ([crha self-upgrade](distribution.md#crha-self-upgrade));
  other nodes upgrade via packages or manual tasks. Any crha restart turns prior running tasks
  `unknown`.
