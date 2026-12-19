# Terminals

A terminal is an interactive shell held open by `crha` on a managed node—or by `crhu` on a user's local
workstation as a **guest terminal**—and reached through `crhs`. Multiple WebUI viewers can attach and
type simultaneously, and an agent can read, watch, resize, and write to it.

A terminal is distinct from a task: tasks are bounded, recorded operations (`exec` has no PTY mode),
whereas a terminal is a long-lived interactive process. Only session-level lifecycle events are audited
([Audit](#audit)); keystrokes and output are never persisted beyond in-memory scrollback.

## Scope

- **Managed nodes (`crha`, Linux)**: SSH nodes do not support terminals (`unsupported_node`).
- **Guest terminals (`crhu`, Unix)**: a user runs `crhu pty` locally with a one-time invite URL to share
  a local interactive shell with `crhs` without enrolling the workstation as a node ([Guest terminals](#guest-terminals)).
- **Privileged terminals**: supported on `crha` nodes in `forward` and `native` modes, authorized once at
  open ([Privilege](#privilege)). Guest terminals are never privileged.
- **Memory only**: no database table stores terminals; `crhs` and `crha`/`crhu` hold matching in-memory copies.

## The terminal object

A terminal holds `id` (UUIDv7), `host` (`{ kind: "node", node_id }` or `{ kind: "guest", guest_id, hostname }`),
`user_id`, `privileged`, `argv` (default login shell `-l` on `crha`; local shell on `crhu`), `size`
(nullable `rows`/`cols` while awaiting a guest, changed only by explicit resize or local TTY resize),
sanitized `title` (from OSC 0/2, untrusted plain text, ≤ 256 chars, control chars stripped),
`created_by_session_id`, `session_ids`, optional `idle_timeout` (required for agent-opened terminals),
`state` (`opening`, `awaiting_guest`, `running`, `exited`), `exit_code`, and timestamps.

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
4. **Closed**: `crha`/`crhu` terminates the process group (`SIGHUP`, then `SIGKILL` after grace) and `crhs`
   records `pty.closed` with reason: `manual`, `idle`, `exited`, `session_deleted`, `crha_restarted`,
   `crhs_restarted`, `stream_lost`, `disabled`, `node_access_revoked`, `node_removed`, `user_removed`,
   `helper_lost`, `invite_expired`, `claim_timeout`, `guest_declined`, `guest_disconnected`, or
   `guest_disabled`.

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

## Guest terminals

A guest terminal lets a user share a local interactive shell from `crhu` without enrolling the machine
as a managed node. Guest connections are isolated from managed nodes: they never touch the `nodes`
table, `ClusterCore`, or node access grants.

### Isolation and invite flow

1. **Invite**: a user (from the WebUI or session tools dock) or an agent (`pty_open(guest: true)`,
   requiring `public_url` to be configured) creates a terminal in `awaiting_guest` (`guest.phase = "invited"`).
   `crhs` generates a 32-byte random secret, stores only its SHA-256 hash, and returns a one-time URL
   `crh+guest[+insecure]://<host><prefix>?key=<server_x25519_pub_b64url>#<secret_b64url>` (using
   `crh+guest` for `https://` and `crh+guest+insecure` for `http://`; the secret stays in the fragment).
2. **Claim**: `crhu pty '<url>'` generates an ephemeral in-memory X25519 key pair (discarded on exit) and
   connects to `/guest` over Noise IK using the pinned server key from `key` and the secret from the
   fragment in the client handshake payload ([Guest profile](protocol.md#guest-profile)). `crhs` verifies
   the secret, binds the ephemeral key, transitions to `claimed`, and replies with `targets`
   (`[pty_id, rows, cols, scrollback_bytes]`).
   - Reconnecting with the **same** ephemeral key and secret is idempotent.
   - A **different** key presenting a claimed secret is rejected, increments `claim_conflict_count`, and
     records `pty.guest_claim_conflict` (surfaced as a warning in the WebUI).
   - While still `invited` (before claim), the owner can **reissue** the invite (replacing the secret hash
     and resetting the invite timer).
3. **Local confirmation and accept**: `crhu` displays the server address, key fingerprint, terminal ID,
   command, user, and working directory, and asks the user to confirm (`-y` skips confirmation).
   - If the creator did not specify a size (`rows`/`cols` are `null`), `crhu` uses its local TTY size
     (falling back to `24×80`) and starts the local PTY. `crhs` initializes the headless `TerminalScreen`
     lazily on `guest.accept` using the accepted dimensions.
   - `crhu` sends `guest.accept` (`[pty_id, rows, cols, local_attached]`), waits for the response, and
     then dials `/guest/pty` (reusing the same shared `ptyhost.Host` offset-resumed byte-stream worker as
     `crha`). Declining or failing to spawn sends `guest.decline` and closes the terminal (`guest_declined`).

### Local TTY attach

By default, `crhu pty` attaches the local terminal (`/dev/tty` in raw mode, unless `--no-attach` is set
or no TTY is present) so the user can interact directly—for example, entering SSH passwords or 2FA
prompts—while sharing the session with the WebUI and agent:
- Local keystrokes write directly to the PTY (`WriteLocal`) and notify `crhs` via `guest.activity`
  (resetting agent idle timers). Local SIGWINCH resizes the local PTY and sends `guest.resize` to sync
  `crhs` and viewers.
- Because the user's real terminal already answers terminal queries (CPR, DA, OSC color queries),
  `guest.accept` reports `local_attached: true` and `crhs` suppresses its headless emulator's automatic
  query responses to avoid duplicate answers.
- An escape character (default `^]`, configurable with `-e`/`--escape`) immediately detaches and closes
  the guest terminal; pass `-E`/`--no-escape` when you need to send that byte literally to the local shell.
- Local and remote readers share the PTY output ring buffer via a broadcast wake signal so neither side
  stalls the other.

### Guest timers and limits

- **Fixed lifecycle timeouts**: invite expiry `10m` (`invite_expired`), claim-to-accept confirmation `5m`
  (`claim_timeout`), disconnect grace `5m` (`guest_disconnected`), and control heartbeat idle `90s`
  (with `25s` client `ping`).
- **Quotas and toggle**: `pty.guest_enabled`, `pty.max_guests`, and `pty.max_guests_per_user` under
  **System settings → Terminals** (guest terminals also count toward `pty.max_per_session`). Turning
  `pty.guest_enabled` off closes all guest terminals with `guest_disabled`.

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
| `pty_open(node?, guest?, argv?, privileged?, size?, idle_timeout)` | Opens a node terminal or a guest terminal (`guest: true`, returning the one-time invite URL; requires `public_url`). `idle_timeout` is required; replayed or concurrent calls in the same `crhs` process deduplicate by `(session, callKey)` (replayed guest calls reuse the terminal without repeating the plaintext invite URL; after a `crhs` restart, in-memory terminals are gone and a replay starts fresh). |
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

Agent terminal calls pass through session rules ([Rules](access-control.md#rules)) under four methods:
- **`pty.create`** (`pty_open` on a node): target is canonical `argv`, with `privileged` matcher.
- **`pty.io`** (`pty_write`, `pty_resize` on a node): no target (`exact`/`prefix` never match; keystrokes
  are not a command boundary), with `privileged` matcher.
- **`guest.pty.create`** (`pty_open(guest: true)`): no target, never privileged. Allowed by default in
  Ask, Auto Review, and Yolo because nothing runs until the user runs `crhu pty` and confirms locally.
- **`guest.pty.io`** (`pty_write`, `pty_resize` on a guest terminal): no target, never privileged.
  Defaults to `require-approval` in Ask and Auto Review (Auto Review receives the current screen as
  server-only context) and `allow` in Yolo.

`pty_read`, `pty_scan_style`, `pty_watch`, and `pty_list` require no rule decision.

Ask and Auto Review default `pty.create`, `pty.io`, and `guest.pty.io` to `require-approval`; Yolo allows
all four. **Always allow** proposes an exact `argv` rule for `pty.create`, `allow pty.io` scoped to node
and `privileged` flag, or `allow guest.pty.io`.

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
| `pty.opened` | Host (node or guest), privileged, argv, size, creating session, authorization method |
| `pty.guest_invited` | Guest terminal invite created or reissued |
| `pty.guest_joined` | Guest client accepted and joined (hostname, size, `local_attached`) |
| `pty.guest_claim_conflict` | Second ephemeral key attempted to claim an already-claimed invite |
| `pty.attached`, `pty.detached` | Viewer, client address |
| `pty.associated`, `pty.unassociated` | Session |
| `pty.review` | Auto Review verdict: decision, risk, reason, model |
| `pty.approval` | Decision and reason (user or Auto Review) |
| `pty.closed` | Reason, exit code, duration, bytes in/out |
