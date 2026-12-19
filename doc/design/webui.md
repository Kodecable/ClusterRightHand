# WebUI

The WebUI is a single-page React application in `web/`. `crhs` serves the built assets and answers every
path outside `/api`, `/agent`, and `/mcp` with `index.html`, except `/robots.txt`
([Architecture](architecture.md#components)). The shell ships with a strict same-origin CSP (refusing
framing; permitting only inline styles, hashed theme bootstrap, and the captcha worker/WASM) and
`X-Robots-Tag: noindex, nofollow` on every response.

Three requirements shape the design:
- **Scale**: users may have tens of thousands of sessions and messages; lists use keyset cursors and
  virtualization, and streamed text bypasses React state.
- **Untrusted content**: model output and terminal titles are untrusted; Markdown renders through one
  sanitized path that cannot execute code or trigger remote requests.
- **Server authority**: UI hiding is convenience only; every access and permission check happens in
  `crhs`. Inaccessible objects return `404` like missing ones.

User-facing page descriptions live in [Using the WebUI](../guide/webui.md). This document covers
frontend architecture, cross-page invariants, the session runtime interface, Markdown safety, and the
internal WebUI API contract.

## Frontend architecture

Features live under `web/src/features/` and own their hooks, pages, and components. Shared layers
(`components/`, `lib/`, `hooks/`, `markdown/`) never import from `features/` or `app/`, and features
never import from `app/` (enforced by `pnpm check`). Dates and numbers use platform `Intl` APIs.

### Routing

Routes are path-based, typed, and lazy-loaded (session pages prefetch at startup). Every route except
`/login` requires authentication; administrator-only routes redirect non-admins as convenience while the
API enforces authorization.

### Data layer

Server state uses a single TanStack Query client:
- Window-focus refetching is disabled; freshness relies on polling, SSE streams, and mutation
  invalidations.
- `4xx` responses are not retried; transient/network read errors retry twice; mutations never retry.
- Any `401` clears the cache and redirects to `/login` preserving the return URL.
- Custom SSE clients probe HTTP status on error (`401` ends auth, `403`/`404` terminate, others reconnect
  with exponential backoff and refetch affected pages). Because half-open sockets fail silently, the
  server sends 15 s heartbeats and clients reopen after 45 s of silence or immediately on visibility /
  network recovery.

### Login captcha

When enabled, the login form requests and solves the proof-of-work challenge only at submit time (bound
to credentials and client address). Hashing runs in JavaScript rather than `crypto.subtle` so plain-HTTP
LAN access remains supported; all captcha assets are served locally by `crhs`.

### Shell, theme and language

The shell owns the collapsible navigation sidebar (drawer on narrow screens), page header, and routed
content; the document itself never scrolls so mobile soft keyboards resize only the app viewport.
Themes use semantic tokens applied before first paint (stored in `localStorage`). Locale is an account
setting synced from the server (with local cache for pre-login paint and RFC 4647 fallback via
`@crh/api`); unknown server enums render raw, and server errors/model output are never translated.

### Cross-page UI invariants

- **Navigation vs actions**: clickable table rows contain one real link (preserving middle-click,
  keyboard focus, and text selection). Links look like links; buttons never look like links. No manual
  refresh buttons exist.
- **Status and time**: task outcomes are classified once by the server (`outcome.failed` governs error
  tone; cancelled/expired stay muted, non-zero exits never appear green). Lists show relative times with
  absolute tooltips; security/detail views show absolute times with seconds.
- **Shared patterns**: one virtualized cursor-paged table, one `react-hook-form` + `zod` form validation
  pattern, confirmation dialogs for destructive actions, server-backed entity pickers
  ([Entity search](#entity-search)), and unified decision panels (approval, signature, quota) that adapt
  between full-page and inline dock variants while hiding Auto Review `reviewing` waits from users.

## Page-specific design decisions

### Node pages

- Node list views (cards/table) persist per browser. Metrics cards and overview charts share cached data
  and refresh every 30 s while visible; stale samples dim after three intervals.
- Node **Files** browsing runs unprivileged `file.list`/`file.stat`/`file.pull` tasks hidden from the
  default task list unless explicitly included ([Metrics](metrics.md#reading),
  [Libraries](library.md#libraries)).
- Emoji selection bundles its data locally so the console works without internet access.

### Download page

`/files/download` is the landing target for links from chat channels. It runs inside the normal auth
guard, requests the file with the user's cookie, triggers a browser download, and surfaces access or
missing-file errors cleanly ([Deliveries](library.md#deliveries)).

### Terminals page

Interactive terminals have two distinct viewer sizing modes:
- **Page mode** (`/terminals/:id`): fixed remote grid; browser resizing scales font size within viewport
  limits without mutating the shared grid. Explicit resizes (**Fit to window** or size dialog) update the
  remote grid for all viewers.
- **Panel mode** (session tools dock): the viewer fills the column height at default font size;
  **Fit to the panel** resizes the remote grid to the column's dimensions (run once automatically for
  terminals created from the dock).

Program titles are untrusted plain text and never replace the node or guest host name. The **New
terminal** dialog switches between **Node terminal** and **Guest terminal** tabs; while a guest terminal
is in `awaiting_guest`, both the terminal page and the session tools dock render an invite panel (command,
URL, expiry, reissue) and keep the terminal view unmounted until the guest connects. Any claim conflict
warning renders in the guest info banner regardless of terminal state. Full terminal lifecycle, input
filtering, and approval semantics live in [Terminals](pty.md#webui).

## Session interface

### Sidebar list

The session sidebar lists root sessions only (virtualized, cursor-paged, grouped by last activity) and
updates via SSE. Each root item aggregates its entire tree's state (`awaiting` > `running` > `idle`) and
unsettled background job counts (`jobs.active`, `jobs.awaitingUser`). The single indicator prioritizes
user waits (including background job approvals after a turn ended), then running work, then unread
replies.

### Message view

- The transcript is virtualized; loading older history prepends pages while anchoring scroll position.
- Jump-to-message (from search or the turn rail) fetches older pages up to a bounded budget and
  highlights the target entry.
- A wide-viewport turn rail maps turns from the session outline endpoint so users can preview and jump to
  unloaded history.
- Intermediate steps collapse once a turn finishes; delivered files render as on-demand download cards
  checked at click time ([Deliveries](library.md#deliveries)).

### Session header

The header carries the editable title, parent breadcrumb (for subagents), share controls, owner-only
extension toggles (inheriting disabled state down to subagents), and the session tools dock toggle.

### Session tools

An optional collapsible right-hand column shown on concrete session pages (hidden on the new-session draft)
hosts per-session Files and Terminal tabs in browser-tab memory (never persisted or shared). Up to 16
session dock instances are retained in LRU order while the chosen column width is shared across sessions;
leaving a session unmounts its dock and closes its terminal WebSocket, and returning restores its tabs and
open state. Only the active tab is mounted; collapsing hides without unmounting so an open terminal keeps
its live connection, and open/close slides content without animating column width (avoiding mid-animation
terminal refits).

A terminal tab in this dock decides only waits blocking that terminal itself from opening (its own
`pty.create` rule approval or opening signature wait, keeping the screen unmounted until open). Approvals
on a running terminal (such as `pty.io`) stay in the session's decision dock instead of rendering a
second panel over the screen. Opening or creating a terminal from the owner's dock associates it with the
session (retrying transient failures up to 5 times every 5 seconds before showing an error toast).

### Composer

The composer is keyed by session id so drafts and pending sends never leak across sessions; sends carry
client-generated request ids for server deduplication. While a decision waits for the user, the decision
dock replaces the composer (oldest waiting request first) while keeping the transcript visible. Only the
session owner may attach files ([Chat attachments](library.md#chat-attachments)).

### Background bar

An always-shown fixed-height strip above the composer displays up to three aligned controls in one row:
1. **Background jobs** (left): active/waiting job counts opening the nested job tree popover (bottom sheet
   on mobile); shows `0 background jobs` and opens nothing when empty.
2. **To-dos** (center, root sessions): progress summary (`done/total · current`, `+N` for additional
   in-progress items, or `To-dos complete`) opening the full list ([Todo list](todo.md)).
3. **Goal** (right, root sessions when applicable): current goal state opening objective, round count, and
   pause controls.

Subagent sessions show only the background jobs side.

### Message rendering

- **Streaming**: live assistant deltas and thinking write to a mutable store outside React state so only
  the active streaming row re-renders per frame.
- **Tool rows**: render compact one-line summaries opening a detail dialog; job-backed rows poll
  `GET /api/jobs/:id` while unsettled rather than per-kind endpoints.
- **Completion notices**: `crh.notice` entries render as muted centered status lines linking to each job's
  resource page rather than message bubbles.
- **New session draft**: stays local (no session created until first send, carrying `disabledExtensions`
  in `POST /api/sessions`), applies account defaults with fallback, and immediately persists model /
  thinking / preset changes as new defaults.

## Markdown rendering

### SafeMarkdown

Assistant text and thinking render through `SafeMarkdown`, which splits messages into top-level blocks so
finished blocks are cached and streaming re-parses only the trailing block (closing incomplete constructs
to prevent flicker).

Security invariants:
- Raw HTML is never rendered.
- Links allow only `http:`, `https:`, and `mailto:` (after stripping whitespace/control characters);
  external links open with `noopener`/`noreferrer`.
- Images are never fetched; Markdown image syntax renders as a text link so message content cannot emit
  network requests.
- Footnotes resolve across cached blocks using per-message scoped IDs without leaking cross-message ID
  collisions.
- Math (`$…$`, `$$…$$`, `\(…\)`, `\[…\]` display blocks) renders to browser-native MathML via a lazily
  loaded Temml chunk (`trust: false`), falling back to raw TeX on invalid input without throwing.
- Code blocks highlight incrementally via Shiki's JS regex engine (no WASM), copying raw source text.

*(Implementation details of footnote placeholder rewriting and delimiter preprocessing live alongside the
code in `web/src/markdown/`.)*

## Backend API

The WebUI uses the same JSON API as `crhs-api`; shared types live in `packages/api`.

### API conventions

All routes are same-origin and require authentication except login, health, and `/robots.txt`. Request
bodies are size-bounded (login bodies before parsing; larger limits for task/file uploads).

### Route definitions

The API is internal to the WebUI and `api_request` and carries no external versioning promise
([Compatibility](compatibility.md)). Every route is registered through `defineRoute`
(`@hono/zod-openapi`) with zod schemas in `@crh/api/schemas` and a mandatory `agent` access policy
(`allow`, `ask`, or `deny`), producing both runtime validation and the OpenAPI document consumed by
`crhs-docs`. Wire types in `@crh/api` use `z.infer` so the WebUI does not bundle zod. A test enforces
that every `/api` route is documented with an explicit agent policy.

### Cursor pagination

Lists use server-validated opaque keyset cursors rather than offsets so concurrent inserts never skip or
duplicate rows.

### Session list API

Returns root sessions ordered by last activity (marking read does not reorder). Each item includes tree
aggregate state and `jobs` (`active`, `awaitingUser`). The list stream pushes updates on any tree session
or job change; clients insert into loaded pages in sort order and ignore updates beyond loaded pages.
Draft sessions read available extensions via `GET /api/sessions/extensions` and submit
`disabledExtensions` on `POST /api/sessions`.

### Session content search

Matches all space-separated keywords across root titles and (on PostgreSQL) user/assistant message text
in the tree; SQLite searches titles only and reports that limitation
([Conversation content search](data-model.md#conversation-content-search)).

### Session event stream and history

Streams begin with a snapshot of recent entries plus a cursor for older history pages prepended without
disrupting live deltas.

### Entity search

User, user group, node, node group, and session list endpoints support search terms, limits, and `ids`
batch resolution within the caller's visibility scope (`nodes` also filters by `transport=client|ssh`).
Small collections (terminals, SSH credentials, signing credentials) filter client-side from their
scoped list endpoints.

### Links

Server-generated UI links use same-origin paths (`/tasks/:id`, etc.); the client renders a link only if
the path cannot escape the app origin.

## Performance targets

- Entry JavaScript bundle ≤ 250 kB gzip (excluding lazy page chunks).
- 100,000 sessions: first sidebar paint ~500 ms under 4× CPU throttling with smooth scrolling.
- 20,000 loaded messages: constant transcript DOM size; loading older history shifts scroll position by
  ≤ 2 px.
- 100,000-character message streaming at 1,500 chars/s under 4× throttling: Stop button p95 ≤ 100 ms.
- Zero external image requests, zero executable HTML, and full keyboard operability.

Measured results live in [WebUI performance](testing/web.md#webui-performance).

## Known limitations

- Caching finished Markdown blocks outside JSX relies on `react-markdown` remaining hook-free (re-verify
  on major upgrades).
- On narrow screens, data tables scroll horizontally rather than reflowing into cards.
- Full-text message search requires PostgreSQL.
