# Using the WebUI

What you see depends on your account: administrators manage the cluster, members work with the nodes
and sessions available to them. The core objects are introduced in [Concepts](concepts.md).

## Signing in

Sign in with your username and password. By default the page runs an invisible proof-of-work check to
slow down password guessing. Administrators create accounts and reset forgotten passwords; there is no
self-service reset.

| Message | Meaning |
|---|---|
| Invalid username or password. | Wrong credentials, or the account is disabled. |
| Too many failed attempts. Try again later. | 10 failures in 15 minutes from your address. |
| Another sign-in from this address is already in progress. | Retry in a moment. |
| The server is busy. | Retry in a moment. |
| Security verification failed. | The security check failed twice; reload and retry. |

Sessions last seven days and extend automatically while you use the WebUI; choose **Log out** to end one
now, and links opened while signed out return to the same page after signing in. **Change password** is
in the user menu at the bottom of the sidebar and signs out other browsers (with an option to revoke API
tokens too). See [Security](security.md#authentication).

## Navigation

| Group | Items |
|---|---|
| **Work** | Sessions, Library, Terminals, Schedules, Tasks, Approvals |
| **Cluster** | Nodes, Node groups, SSH credentials (administrators), Signing credentials |
| **Admin** | Authorizations, API tokens, Audit, Extensions (administrators), Channels (administrators), Models (administrators), System settings (administrators), Users (administrators) |

The **Approvals** badge counts everything waiting for you. **Settings…** in the user menu sets your
language (English or Chinese, synced across browsers) and defaults for new sessions; the theme is stored
per browser. Lists update automatically, and editing happens on each object's own page.

## Extensions

Extensions give agent sessions tools beyond the cluster tools. Administrators manage them under
**Admin → Extensions**:

- **MCP extensions** connect to a Streamable HTTP MCP server using a name, URL, and optional encrypted
  request headers (changing the URL asks to re-enter or clear headers). crhs connects on demand, closes
  idle connections after 10 minutes, and refreshes the tool list daily; **Reconnect** refreshes immediately
  and **Tools** lists available tools.
- **Built-in extensions** ship with crhs and cannot be deleted (administrators can toggle them, edit
  availability/grants, and configure settings):
  - `crhs-docs`: documentation and running-version API reference search/reading.
  - `crhs-api`: lets a session call crhs API routes as its owner, under the same checks and approvals as
    the WebUI.
  - `crhs-ds-search`: web search and page fetch via DeepSeek APIs (disabled by default until an API key
    is configured).

**Availability** restricts an extension to **Everyone** or specific granted users/groups; **List directly**
exposes its tools directly in the model's tool list instead of requiring tool search. Changes apply from
the session's next request.

Inside a session, the plug control beside the composer turns individual extensions off (subagents inherit
the parent's disabled set). Extension approvals follow the session rule chain and appear in the session
decision panel and on **Approvals**.

## Sessions

The session list shows your sessions and sessions shared with you, grouped by last activity: a spinner
means running, an amber dot means waiting for a decision, and a blue dot means an unread reply.

### Starting a session

Choose **New session** and send your first message. The draft starts with your defaults from
**Settings → Sessions** (or the first available model); changing the model, thinking level, or rule
preset on the draft updates your default. Administrators must configure at least one provider first
([Models](#models)).

### The session page

- **Enter** sends and **Shift+Enter** adds a line. Messages sent while the agent works queue in the
  transcript until the next step, unless you choose **Send now**.
- **Stop** stops the session and all of its subagents.
- `/compact` summarizes older conversation history to free context.
- Tool calls appear as single-line rows that open their arguments, output, and result on click. When a
  turn finishes, intermediate steps collapse into one expandable summary line. Files delivered to you
  appear as download cards (images can be previewed).
- Click the title to rename a session; clearing it restores the default name and disables auto-titling.

The composer footer controls the **model**, **thinking level**, **rule preset** (Ask, Auto Review, or
Yolo; see [Rules and approvals](concepts.md#rules-and-approvals)), and **budget**; changes apply on the
next step. Below the composer, a status line shows turns, generation speed, token usage, cache hit rate,
and context fill.

### Attachments

Only the session owner can attach files via **+** beside the composer (**Upload files** saves into
`attachments/<year>-<month>/` in your library; **Choose from library** picks an existing file) or by
pasting/dropping onto the composer. Sending waits for uploads to finish, and failed uploads must be
removed first.

Short text attachments are included inline up to the limits in System settings; other files are passed by
metadata and library path, and agents inspect images on demand. Attachments render as chips linking to
the library file (remaining valid even if a user group is renamed), and deleting a session keeps its
attachments in the library.

### Waiting for a decision

When a session or its subagent needs you, a decision panel replaces the composer while keeping the
transcript visible above it. It shows one request at a time (rule approval, privileged signature, or
exhausted token budget), oldest first, and returns the composer once cleared. The same items appear on
[Approvals](#approvals).

### Subagents

The strip above the composer tracks active background jobs (including running/waiting subagents), to-dos,
and the session goal. Click the jobs summary to inspect active work and jump to each subagent session;
every subagent has a breadcrumb back to its parent.

### Sharing

Owners can share a session with users or user groups for **View** or **Chat**. A shared session always
acts with its owner's node access and rules. Administrators can view any session, but can chat only when
it is shared with them for chat.

## Session search

Press `Ctrl K` (`⌘K` on macOS) or click **Search sessions…** to match space-separated keywords across
sessions. PostgreSQL searches titles and message text; SQLite searches titles only.

## Libraries

Every user and user group has a library holding files under virtual paths (directories exist only while
files live under them). **Library** opens your own library; the top-right switcher opens your groups'
libraries (administrators can open any library).

- The usage bar beside **Upload** reflects the closest limit (file count or total size); hitting a limit
  refuses new writes until files are removed or an administrator raises the limit (`0` disables writes).
- **Upload** or drag-and-drop uploads files sequentially with progress and per-file error reporting.
- File rows offer **Download**, **Move or rename** (refuses to overwrite existing targets), **Delete**,
  and **Preview** for small images (PNG, JPEG, GIF, WebP).
- Administrators edit a library's limits on the user or user group page. A user group with files in its
  library cannot be deleted until the library is emptied.
- `AGENTS.md` at the root of your own library (up to 32 KiB) is added to the system prompt of new
  sessions; larger files are read on demand instead.

Library URLs are linkable, e.g. `/library/user:alice?path=docs`.

## Tasks

**Tasks** lists tasks you started or that ran on your behalf (administrators see all tasks), filterable
by state, actor, or node.

### The Run task dialog

**Run task** runs a command or file operation directly without an agent: pick target nodes or node groups
(or all accessible nodes), choose `exec` or a file operation, tick **Privileged** if needed, and
optionally configure concurrency, stop-on-failure, and output retention under **More options**. Single
targets create a task; multiple targets create a task group. User-initiated tasks skip the rule chain but
still require node access.

### The task page

The task page shows state and outcome, **Stop task** while running, parameters, any pending approval or
signature, the rule chain evaluation (each level, matched rule, level result, and cumulative decision),
and combined output preview. Full output stays on the node under **Output file** (SSH nodes keep none).

## Task groups

A task group page shows overall state, one shared approval or signature decision for the whole group, and
one row per node linking to each node's task.

## Nodes

### The node list

| Status | Meaning |
|---|---|
| **Pending approval** | Enrolled, waiting for an administrator |
| **Connected** / **Offline** | A crha node with or without an active connection |
| **Active** | An SSH node (no standing connection) |

Switch between **Cards** and **Table** in the header (saved per browser). Cards summarize status,
warnings (**clock** drift, **Metrics** collection failure, **Update available**), node groups, latest
CPU/memory/disk/traffic/uptime metrics (dimmed when stale), and an inline **User remark** editable by
administrators. Administrators can also assign a searchable emoji to any node or node group from its
detail page (works offline).

### Adding a crha node

Administrators choose **New node**, optionally enter a name, and copy the enrollment address and
one-time token for [Enroll a node](install.md#enroll-a-node).

### Approving a pending node

Before clicking **Approve**, compare the key fingerprint shown in the dialog with `crha status` on the
node. **Reject** deletes the pending node.

### Adding an SSH node

Create credentials on **SSH credentials**, then use **New SSH node** to define the route (jump hosts
first, target last), pin each hop's host key fingerprint, test the connection, and create the node
([Add an SSH node](install.md#add-an-ssh-node)).

### The node page

The node page has three tabs:

- **Overview**: node facts, latest metrics summary cards (uptime, CPU, memory, primary disk, live
  network rate), 1-hour CPU and memory charts (refreshing every 30 s while visible), access grants, and
  recent tasks.
- **Metrics**: selectable ranges (**1 hour** to **365 days**) across CPU, load, memory, swap, disks, and
  network traffic, plus a click-to-zoom dialog, a daily availability strip (30/90/365 days), and 30-day
  network traffic totals (administrators can **Reset now** or **Set next reset**).
- **Files**: read-only node filesystem browser running unprivileged under normal rules and approvals,
  with image previews and downloads capped by your library's single-file limit (file-browsing tasks are
  hidden from **Tasks** unless **Include file browsing** is checked).

**Technical details** lists the hostname, privileged mode, upgrade log link, reported facts, and trust
report. **Trust** (crha nodes) displays the reported trust entries and a copyable `aliases` line for
`privileged.toml`. Administrators can rename nodes, edit groups or SSH routes, re-enroll, upgrade, and
delete nodes.

#### Re-enrolling a node

Administrators can use **Re-enroll** on a crha node to generate a fresh token while keeping its id,
groups, and grants; after running `sudo crha enroll` on the node, approve its new fingerprint
([Rotating and revoking node keys](operations.md#rotating-and-revoking-node-keys)).

#### Upgrading crha

**Self-upgrade** indicates whether a crha node is eligible for remote upgrade and explains any blocker.
Administrators click **Upgrade crha** (on a node or node group page) to preview the plan and running-task
impact, then start one privileged task group per architecture; once signed/approved, nodes upgrade and
reconnect or roll back automatically ([Upgrades](operations.md#upgrades)).

#### Deleting a node

**Delete node** (administrators) disconnects a crha node, fails waiting tasks (running tasks become
unknown), and removes grants and group memberships without modifying the host
([Rotating and revoking node keys](operations.md#rotating-and-revoking-node-keys)).

## Node groups

**Node groups** lists groups and member counts; administrators create, rename, set emoji, manage members,
grant access, delete groups, and bulk-upgrade members. Deleted groups stay visibly marked in existing
rules and grants without colliding with future names.

## Users and user groups

**Users** (administrators) lists accounts and user groups. On a user page, administrators manage roles,
enable/disable accounts, reset passwords, manage group membership, grant node access, and edit library
limits; members can only open their own page. User groups follow the same naming rules and library
constraints ([Concepts](concepts.md#users-user-groups-and-administrators), [Libraries](#libraries)).

### Granting node access

Use **Add access** on any node, node group, user, or user group page. Removing a grant takes effect
immediately and cancels waiting tasks for that user.

## Terminals

**Terminals** lists interactive terminals you can access (your own, or all for administrators) on active
`crha` nodes as well as local **guest terminals** connected via `crhu`; SSH nodes do not support
terminals. **New terminal** has two tabs:
- **Node terminal**: picks a `crha` node, optional command (default: login shell), privileged mode, and
  grid size.
- **Guest terminal**: creates a one-time invite for `crhu pty` on your local machine (no node enrollment
  required; also available from a session's right-hand tools sidebar, which associates the terminal with
  that session automatically).

While a guest terminal is waiting for `crhu` to connect, the page (and session sidebar) shows the
one-time `crhu pty '<url>'` command, invite URL, expiry time, and a **Reissue** button to rotate the
secret. If another client attempts to claim an already-claimed invite, a conflict warning banner appears
on the terminal page.

On a terminal's page:
- The terminal has one shared grid size across all attached viewers; resizing the browser window scales
  display text without changing the remote grid. Use **Fit to window** or click the size in the meta line
  to explicitly resize the terminal for everyone. (Guest terminals with local TTY attach also follow local
  window resizes.)
- Multiple viewers can attach and type simultaneously. The program-supplied title is untrusted text and
  never replaces the node or guest host name.
- Mouse clicks and movement are not forwarded to the shared shell, while scroll-wheel scrolling works
  (hold Shift to select text when a program captures the mouse).
- The **Extra keys** bar (automatic on touch devices, toggleable on desktop) offers Esc, Tab, sticky
  Ctrl/Alt, arrows, navigation keys, and common symbols.
- Exited terminals keep their last screen for five minutes or until the last viewer detaches. Background
  processes started in a terminal end with the shell; use `exec` tasks for long-lived work.
- Terminal rule approvals (`pty.create`, `pty.io`, `guest.pty.create`, `guest.pty.io`) and agent-opened
  privileged signature waits appear both on the terminal page and in the session decision panel;
  person-opened privileged terminals are signed on the terminal page (or inside the session tools dock
  while opening).

## Settings

**Settings…** at the bottom of the sidebar has three tabs: **General** (account language for WebUI and
chat), **Sessions** (default model, thinking level, and rule preset), and **Chat** (link chat accounts
and configure notifications; see [Chat channels](channels.md)).

## Approvals

**Approvals** lists every pending decision for you:

| Type | Your options |
|---|---|
| **Approval** | Approve, Always allow (adds a prefilled allow rule), or Reject |
| **Signature** / **Local window** | Sign with Passkey, `crhu`, or OpenSSH; sign a 5-minute reusable authorization; open a local window; or Reject ([Signing](#signing-with-an-ssh-key-or-a-passkey)) |
| **Quota** | Add tokens or stop the run (opens the session's decision panel) |

Rule approvals do not expire; signature requests expire after 24 hours.

## Channels page

**Admin → Channels** (administrators) lists the Telegram and Satori chat channels crhs runs, their state,
the bot account, and the last error. **New channel** configures a Telegram bot or a Satori gateway;
disabling stops it, and deleting also removes its linked accounts and threads. See
[Chat channels](channels.md) for linking accounts, commands, and notifications.

## Authorizations

**Authorizations** lists stored signed authorizations (administrators see all; members see their own).
Authorizations cannot be revoked here; withdraw a signer by updating the node's trust configuration.

**Issue authorization** signs a reusable authorization for selected nodes/groups, method, optional target
prefix, and lifetime using a Passkey or `crhu grant`. Prefixes match character by character (end a
command prefix with a space and a directory with `/`). Matching waiting tasks run immediately.

### Signing with an SSH key or a Passkey

A waiting privileged task presents the signing options crhs planned from the node's trust report:

- **Passkey** / **Passkey 5min**: sign directly in the browser (single task or 5-minute reusable for the
  same method and nodes). Requires HTTPS with a hostname.
- **crhu** / **crhu 5min**: run the copied `crhu sign` command on your workstation and paste the output
  into **Submit authorization**.
- **OpenSSH**: sign manually with `ssh-keygen` and submit the base64 Authorization payload.
- **Local**: run the shown `crha approve --for` command on the node (single-node tasks only; prefer a
  signature when only one task is needed — see [Security](security.md#local-approval-window)).
- **Reject**: decline the authorization with an optional reason.

Register SSH keys (via `crhu register` or `ssh-keygen`) and Passkeys on **Signing credentials**, where
you can also rename credentials and use **Generate trust config** to produce `[[trust]]` snippets for
`privileged.toml`.

## Schedules

A schedule sends a fixed prompt to a new session on a five-field cron timetable (with timezone and
optional catch-up), using its own model, thinking level, rule preset, and optional token budget. Only one
run is active at a time (**Run now** or the next trigger stops an overlapping run). Privileged tasks in
scheduled runs require a matching reusable authorization from [Authorizations](#authorizations).

## Models

**Models** (administrators) configures built-in and custom model providers (keys are write-only and must
be re-entered if a custom base URL changes; extra headers are plain text and must not contain secrets)
and the three presets: **Session** (default system prompt for new sessions), **Auto review**, and
**Title generation**.

## System settings

**System settings** (administrators) edits crhs's runtime settings in place without restarting; every
save is audited. See the [crhs configuration reference](reference/crhs-config.md#system-settings) for
every group, option, validation rule, and default.

This page also manages **Authorization signing keys** (used by crhs to sign/cosign authorizations): add
a new key to get its public key line for `privileged.toml`, inspect how many nodes still trust each key,
and delete retired keys ([Rotating and revoking node keys](operations.md#rotating-and-revoking-node-keys)).

**Server logs** links to an in-memory 1024-line buffer of `crhs` application and HTTP access logs for
deployment debugging only. It is cleared on restart and does not replace external logging infrastructure
or reverse-proxy request logs such as nginx ([Logs](operations.md#logs)).

## API tokens

**API tokens** manages tokens for external MCP clients ([Create an API token](mcp.md#create-an-api-token)):
edit **Rules**, **Revoke** immediately, or **Delete** revoked/expired tokens.

## Audit

**Audit** displays recorded events (all for administrators; own-behalf events for members), filterable by
action prefix (ending in `.`, e.g. `task.`) or target. CLI actions appear as `system:cli` with OS user
and host metadata, and key actions never log key material. Retention is controlled by
[Retention and cleanup](operations.md#retention-and-cleanup).

## SSH credentials

**SSH credentials** (administrators) stores private keys used to connect to SSH nodes; keys never leave
crhs and cannot be deleted while referenced by any hop (update the hop via **Edit route** first).
