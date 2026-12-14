# Chat channels

Chat channels let users operate their CRH sessions from a chat app — sending messages, receiving
answers and delivered-file links, and deciding rule approvals — without opening the WebUI. Sessions
started from chat are ordinary sessions visible in the WebUI.

Scope:

- **Private chats only:** group messages are ignored because identity and rules are ambiguous.
- **Outbound connections only:** crhs long-polls Telegram and dials Satori gateways; no public
  webhook endpoint is required.
- **Two kinds:** `telegram` (Telegram Bot API) and `satori` (a Satori gateway such as Koishi or
  OneBots bridging other platforms).
- **Signatures stay in the WebUI:** signature waits link to the WebUI rather than signing in chat.

## Channels

Administrators configure one or more channels (unique lowercase name, `telegram` or `satori`,
enabled toggle, encrypted credentials, and for Satori the gateway URL, platform, bot ID, and
plain-text link instructions). Dropped connections reconnect with exponential backoff, and
administrator edits/deletes serialize per channel so overlapping changes cannot leak a second
adapter.

## Accounts

Each platform account links to at most one CRH user via a single-use, 10-minute link code generated
in **Settings → Chat** and sent with `/link <code>` (wrong codes are rate-limited; unlinked senders
receive instructions once and are otherwise ignored). Users can unlink from the WebUI or `/unlink`;
disabling a CRH user stops all linked accounts. Linked accounts carry the user's authority for
chat-supported actions including non-signature approvals.

User chat preferences (default notification channel, **Show progress**, and bot locale) live in
`user_settings`, while each linked account caches its latest reported platform language tag for
pushed notifications when no explicit locale is set. Link/unlink and settings changes are audited.

## Conversations

Each private chat binds to one active session or `/new` draft (`channel_threads`). Telegram
private-chat topics share the same binding, replying in the main private chat.

- **Session creation and `/new` drafts:** the first message in an unbound chat creates a session
  using the user's defaults (default model/thinking → session preset → first offered model; default
  rule preset → Ask). `/new` creates a draft whose `/model`, `/think`, and `/rules` edits update
  both the draft and user defaults (while `/extensions` applies to the draft only); the next
  ordinary message materializes the session. New or re-bound sessions announce their WebUI link
  before submitting the message.
- **Slash commands:** built-in commands (`/help`, `/new`, `/sessions`, `/model`, `/think`, `/rules`,
  `/extensions`, `/stop`, `/quota`, `/approve`, `/reject`, `/link`, `/unlink`) take precedence over
  matching [library skills](library.md#skills) (also recognized in file captions). Unknown commands
  return a hint without downloading attachments.
- **List/choice commands:** `/sessions`, `/model`, `/think`, `/rules`, and `/extensions` work both
  via inline buttons (where supported) and pure text arguments (`/<cmd> <n|id>`, `/<cmd> page <n>`).
  Buttons carry short target/list digests so pressing a stale button after switching sessions or list
  changes re-renders rather than mutating the wrong target. All changes go through the same runtime
  checks and audit trail as the WebUI.
- **History on switch:** switching to or attaching a session replays its last 10 user/final-assistant
  messages in full (omitting intermediate text, tool calls, thinking, and attachments), split using
  the adapter's normal message limit.

## Messages

- **Locale resolution:** fixed bot strings ship in English and Chinese (model output is never
  translated). Resolution checks the user's saved locale, then the inbound update's (or cached
  account's) language tag via BCP 47/RFC 4647 lookup shared with the WebUI, falling back to English.
- **Inbound:** text submits to the bound session (stamped with the server time zone,
  [Message time](agent-runtime.md#message-time)). Supported files/photos save as library chat
  attachments subject to `libraries.max_file_bytes`; unsupported media types (voice, stickers)
  return a hint.
- **Formatting and injection defense:** user/admin/model-supplied metadata is escaped so it renders
  literally, while assistant text passes through as Markdown on Markdown-capable adapters (falling
  back to plain text on platform rejection) and as plain text on non-Markdown adapters. On Telegram,
  raw `<tg-button>`/`<tg-button-row>` tags in model output are neutralized with zero-width spaces so
  prompt-injected replies cannot forge approval or navigation buttons; real buttons travel strictly
  in `reply_markup`. Errors are sent in fenced code blocks (unwrapped on plain-text surfaces).
- **Read tracking:** delivering a turn's final answer, turn error, or scheduled-run report to the
  owner's chat marks the session tree read (`owner_read_at`) once idle; approval/signature/quota
  cards and failed sends never mark a session read.
- **Progress and drafts:** optional per-user progress (on by default for capable adapters) shows
  only for the thread's currently bound session. On Telegram it uses live drafts refreshed while
  running, cleared during user-facing approval/signature waits (continuing during Auto Review), and
  bound to a draft ID so stale Stop controls cannot abort a later turn. Backpressure drops transient
  streaming updates while preserving lifecycle events.
- **Delivered files:** `copy_file` deliveries to `user_interface` send authenticated WebUI download
  links (or escaped paths when `public_url` is unset), never chat attachments
  ([Deliveries](library.md#deliveries)).

## Notifications

Each session records where its latest user message originated (`web`, a `channel_threads` ID while
that chat remains linked to the owner, or none for scheduled runs; shared users record `web` so
notifications always follow the owner):

| Latest message source | Text and requests routed to |
|---|---|
| Chat thread | That thread |
| WebUI | WebUI while owner is online there (request within 10 min or active SSE stream), else owner's default notification channel |
| Schedule run | Approval, signature, and quota requests only (by the WebUI/default rule); assistant text, deliveries, and errors are not pushed (scheduled runs have their own [Reports](scheduling.md#reports)) |

When a `crh.notice` job-completion entry lands in a session, one summary line per finished job
([JobNotice](jobs.md#completion-notices)) follows the ordinary text route without marking the
session read (omitted for scheduled runs). Request-wake notices are not duplicated as text because
approval/quota cards already notify the owner.

## Approvals

Chat channels render the server's shared, locale-free `ApprovalRequest` model
([Approvals](access-control.md#approvals)) natively for each adapter (Markdown on Telegram, plain
text on Satori), including task, task group, external call, and agent terminal approvals (terminal
screens stay server-side for Auto Review) plus signature and quota waits:

| Wait type | Chat actions |
|---|---|
| Rule approval (no signature) | Approve/Reject buttons (if supported) plus `/approve [id]` and `/reject [id] [reason]` ("Always allow" stays in the WebUI) |
| Signature wait | **Signature needed** card with WebUI link, local-window command if planned, offline-node status if signed, and Reject control (`/approve` never decides signatures) |
| Token quota exhausted | Usage summary with `/quota add <tokens>` and `/quota stop` |

- Requests under [Auto Review](access-control.md#auto-review) are not sent to chat until escalated.
  Signature cards post once options are planned and update in place if a sync pass revises them.
- Non-session requests (API tokens, direct user tasks) follow the WebUI-presence / default-channel
  routing rule.
- `/approve` and `/reject` may omit the ID when exactly one tracked wait is open in that chat (for
  `/reject`, non-ID text becomes the rejection reason). Decisions run the same permission checks and
  audit logging as the WebUI.
- **Single-path settlement:** once decided, cancelled, or expired, crhs claims the card before
  settling so concurrent decisions and sweeps never duplicate outcome messages. Settlement deletes
  the card if supported, otherwise edits the hints to the final outcome, falling back to a follow-up
  message if editing fails.

## Channel kinds

Adapters implement one internal interface (`send`, `edit`, `delete`, files, inbound updates) with
optional capability flags (`markdown`, `buttons`, `drafts`, `progress`); the core automatically
falls back to plain text and slash commands when a capability is absent:

- **Telegram:** long polling via grammY's API client (no middleware) with persisted `update_id`
  cursor (reset on token change) and bilingual command menu registration. Supports `markdown` (rich
  messages split at ~32k chars, plain fallback at 4,096), `buttons`, `drafts`, and `progress`.
- **Satori:** lightweight client built directly on `@satorijs/protocol` and `@satorijs/element`
  (avoiding cordis). Supports plain text only (XML-escaped, split at 4,000 chars); no `markdown`,
  `buttons`, `drafts`, or `progress`.

## Satori

A Satori channel connects outbound to a gateway (`<base>/v1/events` WebSocket for events,
`<base>/v1/<resource>.<method>` HTTP for actions) for one configured `(platform, bot_id)` login:

- **Cursors and deduplication:** persists the gateway's event sequence number (`sn`, reset on
  gateway/bot/token change) for resume, handles gateway sequence resets gracefully, and deduplicates
  submissions by platform message ID rather than `sn`.
- **Direct-only filtering:** processes only direct-message `message-created` events matching the
  configured login, dropping guild messages and other logins before fetching attachments.
- **Attachment SSRF protection:** decodes `data:` URLs locally, fetches HTTP(S) URLs on the
  gateway's own origin directly, and routes all other URLs through the gateway's proxy endpoint so
  inbound messages cannot make crhs fetch arbitrary internal addresses.

## Extension points

- Group chats linked to a CRH user or user group.
- Outbound-only alert/report channels for groups.
- Shared rate/size limits across entry points and webhook mode for webhook-only platforms.
- Rich Satori elements, buttons, and progress once target gateways standardize them.
