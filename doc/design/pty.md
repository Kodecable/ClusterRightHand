# Terminals

A terminal is an interactive shell held open by `crha` on a node and reached through `crhs`. Multiple
WebUI viewers can attach and type simultaneously, and an agent can read, watch, resize, and write to it.

A terminal is distinct from a task: tasks are bounded, recorded operations (`exec` has no PTY mode),
whereas a terminal is a long-lived interactive process. Only session-level lifecycle events are audited
([Audit](#audit)); keystrokes and output are never persisted beyond in-memory scrollback.

## Scope

- **crha nodes only (Linux)**: SSH nodes do not support terminals (`unsupported_node`).
- **Privileged terminals**: supported in `forward` and `native` modes, authorized once at open
  ([Privilege](#privilege)).
- **Memory only**: no database table stores terminals; crhs and crha hold matching in-memory copies.

## The terminal object

A terminal holds `id` (UUIDv7), `node_id`, `user_id`, `privileged`, `argv` (default login shell `-l`),
`size` (rows/cols, changed only by explicit resize), sanitized `title` (from OSC 0/2, untrusted plain
text, ≤ 256 chars, control chars stripped), `created_by_session_id`, `session_ids`, optional
`idle_timeout` (required for agent-opened terminals), `state` (`opening`, `running`, `exited`),
`exit_code`, and timestamps.

- **Ownership & associations**: the creating session may read, write, and close; associated sessions
  (attached by the user via WebUI/API, never by an agent) may read and write. Deleting the creating
  session closes the terminal; deleting an associated session only removes the association.
- **Restart & continuity**: `crhs` never adopts terminals across restarts; a `crhs` restart closes all
  terminals (`crhs_restarted`) and a `crha` restart ends all terminals on its node (`crha_restarted`).

## Environment

Terminals inherit the exec identity environment (`HOME`, `USER`, `LOGNAME`, `PATH` — fixed `PATH` when
privileged; see [The exec environment](execution.md#the-exec-environment)), with three interactive
differences:
- **Login shell**: with empty `argv`, `crha` runs the account's `/etc/passwd` shell (when listed in
  `/etc/shells` and executable), falling back to `bash`, then `sh`, with `-l` (`CRHA_TASK_SHELL` is
  ignored). `SHELL` is always set to this resolved shell.
- **Locale**: reads `LANG`/`LANGUAGE`/`LC_*` (excluding `LC_ALL`) from `/etc/locale.conf` or
  `/etc/default/locale`, defaulting to `LANG=C.UTF-8` so login profiles remain free to customize locale.
- **Terminal vars**: sets `COLORTERM=truecolor`, defaults `TERM` to `xterm-256color`, and omits
  `LINES`/`COLUMNS` so programs read the PTY size directly.

## Lifecycle

1. **Opening**: validates subsystem enabled, limits, node access, agent `pty.create` rule approval (if
   applicable), and privileged authorization before sending `pty.open`. While `pty.create` rule approval
   is pending, privileged authorization planning has not started (`authorizationPhase: null`).
2. **Running**: `crha` starts the process on a PTY and opens the bidirectional data connection.
3. **Exited**: `crha` emits `pty.exited`. The read-only terminal stays visible for 5 minutes or until
   the last viewer detaches, whichever is later.
4. **Closed**: `crha` terminates the process group (`SIGHUP`, then `SIGKILL` after grace) and `crhs`
   records `pty.closed` with reason: `manual`, `idle`, `exited`, `session_deleted`, `crha_restarted`,
   `crhs_restarted`, `stream_lost`, `disabled`, `node_access_revoked`, `node_removed`, `user_removed`,
   or `helper_lost`.

### Idle

Person-opened terminals have no idle timeout. Agent-opened terminals require one (up to the configured
max). A terminal is idle only when **no WebUI viewer is attached**, **no `pty_watch` is active**, and
**the creating and all associated sessions are `idle`** (output alone does not reset idle).

## Privilege

A privileged terminal is authorized **once at open** via the standard privilege paths (crhs trust entry,
owner signature, or local approval window; see [Privilege](privilege.md)):
- Method `pty.create` uses TaskSpec kind `pty.create` containing only `argv` (empty `argv` renders as
  `""`; size/scrollback are excluded so resizing never invalidates an authorization). Guard rules treat
  `pty.create` like `upgrade`: allow-lists refuse it unless explicitly permitted, and deny-only entries
  warn if it is not denied. `pty.io` is never sent to or checked by the node.
- In `forward` mode, the privileged daemon hosts the PTY and relays `pty.output`/`pty.input`/`pty.resize`
  over `crh-priv` with bounded backpressure; losing the privileged connection ends relayed terminals as
  `helper_lost` (`-1`) and closes their process groups.
- In `native` mode, `crha` spawns one privileged helper per terminal (no authorization, audited only via
  relayed stderr lines); premature helper exit ends the terminal as `helper_lost`.
- Modes without a privileged channel (`reject`, `ignore`) refuse privileged `pty.open` with
  `privileged_unsupported`.

## crha

- Holds an in-memory terminal map (hard safety cap: 64 terminals) with a per-terminal raw output ring
  buffer clamped to 64 KiB–16 MiB (exited terminals stay up to 10 min if unclosed by `crhs`).
- Opens one bidirectional data WebSocket per terminal (`/agent/pty`, prologue `crh-pty/1`; see
  [Protocol](protocol.md#data-connections)) carrying `[data, bytes]`, `[end]`, and `[abort, code]`.
- **Two continuous byte streams**: output and input are each numbered from byte 0. Handshakes exchange
  offsets so reconnects resume seamlessly from `crha`'s output ring and `crhs`'s 64 KiB input buffer;
  any unrecoverable gap closes the terminal with `stream_lost`. Unconnected output fills the ring without
  blocking the shell.
- Data connections are accepted only from the node holding that terminal.

### Reconnect

After `hello`, `crha` sends `pty.list` (ids and exit codes). Terminals held by both sides resume their
data connections from handshake offsets; terminals unknown to `crhs` are closed with `crhs_restarted`;
terminals missing from `crha` are closed with `crha_restarted`.

## crhs

- Maintains a headless terminal emulator per terminal (`@xterm/headless`) to supply immediate screen
  snapshots to joining viewers, rendered text snapshots to agent tools, and to act as the **single
  responder** to terminal queries (e.g. cursor position, device attributes). Browsers never reply to
  terminal queries — they forward only user input (keyboard, paste, IME, scroll wheel; mouse clicks and
  motion are dropped so shared shells are not corrupted).
- **Viewers** attach over `GET /api/ptys/:id/attach` (session-cookie WebSocket: initial serialized screen
  snapshot with terminal modes, binary output/input frames, JSON state/resize/exit/close frames). Slow
  viewers past a 4 MiB socket buffer disconnect cleanly (`slow`). Session logout, password change, expiry,
  or loss of visibility closes the viewer attachment without killing the terminal.
- **Access**: owners must retain node access while opening or running (grant revocation closes terminals
  promptly, backed by periodic revalidation). Persons need only node access (no agent rules).
  Administrators can view, attach, resize, and close any terminal (audited). Session share viewers never
  see terminals.

## Agent tools

Offered to all agent sessions while `pty.enabled` is true (never to MCP clients):

| Tool | Behavior |
|---|---|
| `pty_open(node, argv?, privileged?, size?, idle_timeout)` | Opens a terminal owned by the session (`idle_timeout` required); replayed calls in the same `crhs` process deduplicate by tool call key. |
| `pty_list()` | Lists terminals created by or associated with the session (with `title_untrusted`). |
| `pty_read(id)` | Non-blocking: rendered normal-buffer output since last read (≤ 40 KiB newest kept, oldest dropped) plus current screen with cursor (≤ 8 KiB) and `title_untrusted`. On alternate screen, returns screen only. |
| `pty_scan_style(id, lines)` | Non-blocking: scans 1–4 visible screen rows (left-to-right) or columns (top-to-bottom), returning merged style spans with 1-based positions (`inverse` resolved; standard 16 colors named, 256/RGB as `#rrggbb`; blank cells drop fg and text styles except `underline`/`strikethrough`, keeping bg). |
| `pty_watch(id, timeout, keywords?, bell?)` | Blocking wait (not a job) until timeout, plain-text keyword match (across chunks, including output dropped from reads, or live alternate-screen match), standalone BEL (ignoring OSC terminators), exit/close, or session stop; returns reason, match, and a `pty_read` snapshot. |
| `pty_write(id, text?, keys?)` | Writes text and named keys (cursor keys adapt to application cursor mode). |
| `pty_resize(id, rows, cols)` | Resizes the terminal for all viewers. |
| `pty_close(id)` | Closes a terminal created by this session. |

Output reads come from the emulator's rendered normal buffer (bounded 256 KiB line archive joined on soft
wraps), so redraws like progress bars collapse to their final state and separate per-session `read`/`scan`
cursors prevent missed keywords when reads drop older output.

## Rules

Agent terminal calls pass through session rules ([Rules](access-control.md#rules)) under two methods:
- **`pty.create`** (`pty_open`): target is canonical `argv`, with `privileged` matcher.
- **`pty.io`** (`pty_write`, `pty_resize`): no target (`exact`/`prefix` never match; keystrokes are not a
  command boundary), with `privileged` matcher. `pty_read`, `pty_scan_style`, `pty_watch`, and `pty_list` require no rule
  decision.

Ask and Auto Review default both methods to `require-approval` (Auto Review receives the current screen
as server-only context); Yolo allows both. **Always allow** proposes an exact `argv` rule for
`pty.create` or `allow pty.io` scoped to node and `privileged` flag.

### Approvals

Terminal approvals use the standard `ApprovalRequest` model (`kind: "pty"`, action `pty.create` or
`pty.io`; screen is never sent to WebUI/chat) and appear on the Approvals API/page, chat cards, terminal
page, and session decision dock ([Approvals](access-control.md#approvals)):
- The session tools dock's terminal tab renders **only** waits blocking that terminal itself from opening
  (`pty.create` approval or opening signature wait) and never renders a second panel for `pty.io`
  approvals on a running terminal.
- Waiting rule approvals put the acting session in `awaiting/approval`; privileged opening signature
  waits put it in `awaiting/authorization`. Auto Review `reviewing` waits stay hidden until escalated.
- Stopping the session or ending its run rejects pending terminal approvals; restarts clear them (memory
  only). Decisions go through `POST /api/ptys/:id/approval` (owner only); signature waits use
  `GET /api/ptys/:id/authorization`, `POST /api/authorizations`, and `POST /api/ptys/:id/authorization/reject`
  (returning `409` once `pty.open` has been sent).

## Settings and limits

Configured under **System settings → Terminals**
([crhs configuration reference](../guide/reference/crhs-config.md#system-settings)). Turning
`pty.enabled` off closes all active terminals (`disabled`), hides the Terminals page, and removes the
agent tools.

## WebUI

Page behavior and controls are documented in [Using the WebUI](../guide/webui.md#terminals); viewer
sizing modes (`page` vs `panel`) and session tools dock integration are in
[WebUI design](webui.md#terminals-page) and [Session tools](webui.md#session-tools).

*(Browser input-filtering details — xterm.js `onUserInput` hook and mouse event-source gating — are
documented alongside the implementation in `web/src/features/terminals/user-input.ts`.)*

## Audit

Session-level metadata only (no keystrokes or output):

| Event | Detail |
|---|---|
| `pty.opened` | Node, privileged, argv, size, creating session, authorization method |
| `pty.attached`, `pty.detached` | Viewer, client address |
| `pty.associated`, `pty.unassociated` | Session |
| `pty.review` | Auto Review verdict: decision, risk, reason, model |
| `pty.approval` | Decision and reason (user or Auto Review) |
| `pty.closed` | Reason, exit code, duration, bytes in/out |
