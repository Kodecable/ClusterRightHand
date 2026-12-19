# Architecture

ClusterRightHand runs agent sessions on a server, crhs, and executes the work they decide on across
managed nodes. This document describes the components, boundaries, key technology choices, deliberate
extension points, and known limitations.

## Components

```text
   WebUI                        external coding agent (Claude Code, Codex, …)
     │ HTTP, SSE                         │ MCP (Streamable HTTP)
┌────┴───────────────────────────────────┴─────────────────────┐
│ crhs                                                          │
│   WebUI API · MCP endpoint                                    │
│   agent runtime (sessions, subagents) · scheduler             │
│   ─────────── Cluster API: the only way to run anything ───── │
│   Cluster core: nodes, tasks, rules, approvals, signing, audit│
│   transports: crha (CRH protocol) · SSH                       │
│   storage: SQLite or PostgreSQL · libraries: local or WebDAV  │
└─────────┬────────────────────────────────────┬────────────────┘
          │ CRH protocol over WSS (crha dials) │ SSH
   crha unprivileged mode ── unix socket ── crha privileged mode (no network)
```

crhs is a single Node.js process that also serves the WebUI, so no second web server is needed. The
MCP endpoint offers the same tools to external coding agents, authenticated by API tokens. The agent
runtime runs sessions on pi-durable, and the scheduler starts sessions on a timetable. Both, along
with the WebUI and chat channels, act only through the Cluster API, which owns node registration,
tasks, rules, approvals, authorization signing, and audit. Below it, one transport talks to crha over
the CRH protocol and another runs tasks over SSH on nodes with nothing installed.

- **Libraries** are per-user and per-group file stores on crhs; whole files move between them and
  nodes through crhs on data connections separate from the control connection
  ([Libraries and file transfer](library.md)).
- **Chat channels** maintain outbound connections to chat platforms. A platform-independent core
  handles account linking, conversations, messages, notifications, and approvals through the agent
  runtime and Cluster API, so chat decisions pass the same checks and audit trail as the WebUI
  ([Chat channels](channels.md)).
- **On a node**, crha's unprivileged mode connects to crhs and runs ordinary tasks; its optional
  privileged mode has no network access and runs only authorized tasks ([Privilege](privilege.md)).

## Layering principles

- **The Cluster API is the only way to run anything.** WebUI actions, agent tools, MCP calls, chat
  channels, and scheduled runs all create tasks through it, so rules, approvals, signing, and audit
  cannot be bypassed.
- **The HTTP API is not a public interface.** It exists for the WebUI, and its API document exists
  only so agents can operate crhs through `api_request`
  ([Built-in extensions](extensions.md#built-in-extensions)). Routes and shapes change with the WebUI
  with no compatibility guarantee; external tools integrate through MCP.
- **The execution plane does not know the agent.** A node only knows task IDs; crhs records which
  session, user, or schedule a task came from.
- **The agent layer is replaceable.** pi is isolated behind the agent runtime facade; the Cluster
  core and HTTP API do not depend on pi types.
- **Dependencies point down.** Server modules follow a strict acyclic layer order from shared
  utilities and storage up through core domain modules to API/CLI entrypoints, enforced by static
  cycle checks.

## Concurrency

Most mutable state in crhs is keyed (a session, a task, a channel, or an authorization unit). Rather
than ad-hoc per-key promise maps, concurrent work follows three patterns:

- **Coalescing reconciler:** serializes passes per key and collapses requests that arrive during a
  pass into a single follow-up pass. Used for state-change notifications and authorization syncing
  ([Authorization path](privilege.md#authorization-path)), where each pass reads current state and
  compares it against prior work so missed hints are harmless and duplicate hints coalesce.
- **Ordered per-key queue:** runs every operation for a key strictly in order without stopping later
  items on failure. Used when every operation must execute (task row writes, channel admin actions).
- **Single-flight creation:** shares one in-flight idempotent creation across callers and forgets it
  once settled.

These primitives order work within one process and do not replace compare-and-set (`rev`-checked)
database writes for persisted state transitions. Code running inside a reconciler pass or queue turn
may request another pass, but must never await one for the same key.

## Technology choices

- **crhs in TypeScript on Node.js**, because the pi agent SDK runs there directly. **crha in Go**,
  because it cross-compiles to one static binary with no runtime to install on nodes.
- **SQLite or PostgreSQL through Kysely**, so single-machine deployments need no database server
  while team deployments get PostgreSQL, using one schema for both ([Data model](data-model.md)).
- **CBOR with hand-written codecs on both sides**, kept compatible by shared interop fixtures rather
  than code generation ([Protocol](protocol.md)).
- **RE2 for privilege guard rules** as a native module. crhs refuses to start if RE2 is unavailable
  rather than falling back to backtracking JavaScript regular expressions.
- **TOML** for every configuration file.

The TypeScript workspace shares HTTP wire types and locale definitions between `server` and `web`
via `@crh/api`; the Go client lives in a separate module under `client/`.

## Outbound requests

Every outbound HTTP request identifies itself as `ClusterRightHand/<version> (crhs)` or
`ClusterRightHand/<version> (crha)`. `crhu`'s signing subcommands make no network requests; `crhu pty`
connects outbound to `crhs`'s `/guest` and `/guest/pty` endpoints over WSS + Noise IK.

- **Model requests** carry crhs's User-Agent beneath any provider-required or custom-provider headers,
  so an explicit provider header wins.
- **Other crhs requests** (model catalogue, MCP extensions, channels, WebDAV, search, and crha
  release/verification downloads) carry crhs's default User-Agent unless an extension configures its
  own.
- **crha** sends its User-Agent on control/data connections and enrollment key fetches.

## End-to-end flow: a privileged command

1. A session's model calls `exec` on `web-1` with `systemctl restart nginx`, marked privileged.
2. The tool creates a task through the Cluster API, recording that it came from session S acting for
   user U.
3. crhs checks that U can access `web-1`, then evaluates the rule chain from the root session down.
   If approval is needed, the request goes up to the nearest allowing agent, Auto Review, or U
   ([Authorization rules](access-control.md#authorization-rules)).
4. The node's privilege mode decides what else is needed. For a `forward` node, crhs plans an
   authorization from the node's cached trust report: signing one itself if the node trusts crhs for
   this command or a local approval window is open, or using/waiting for U's signature or a window
   ([Authorization path](privilege.md#authorization-path)).
5. crha forwards the task to its privileged mode, which verifies the authorization, runs the command,
   and streams output back. crhs keeps the head and tail; complete output stays on the node.
6. crhs records audit events; the privileged mode writes its own local log on the node.

## Platform support

Linux is the supported platform. crha builds for `linux/amd64` and `linux/arm64`; crhs runs wherever
Node.js 24.7 or later runs. There is no Windows support.

Outbound HTTP follows `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` from the process environment for
both crhs (model SDKs, MCP, channels, model catalogue, WebDAV) and crha (connections to crhs)
([Outbound proxy](../guide/install.md#outbound-proxy)). Inbound and SSH traffic are unaffected.

## Extension points

Not implemented, but accounted for in the design:

- **Monitoring and alerting:** host [metrics](metrics.md) are collected and stored, and cluster
  events flow through one internal event bus that alerts, webhooks, or triggered sessions could
  subscribe to.
- **Server-initiated connections** to crha nodes, mirroring the handshake rules
  ([Handshake and replay protection](protocol.md#handshake-and-replay-protection)).
- **Audit export** to an external system for tamper evidence
  ([Tamper resistance](access-control.md#tamper-resistance)).
- **Direct transfers:** presigned S3 URLs and node-to-node copies
  ([Extension points](library.md#extension-points)).
- **Signed trust bundles** for managing node trust centrally
  ([Extension points](privilege.md#extension-points)).
- **OIDC login** ([Extension points: OIDC](access-control.md#extension-points-oidc)).
- **Local crha policy:** limits in `crha.toml` enforced even against a compromised crhs (crha already
  rejects unknown config keys).
- **Runbooks.**

## Known limitations

- **SSH nodes must be reachable from crhs**, and crha nodes must be able to reach crhs.
- **No crhs self-upgrade.** crhs upgrades eligible crha nodes
  ([crha self-upgrade](distribution.md#crha-self-upgrade)), but not itself or package/manual nodes
  ([Upgrades](../guide/operations.md#upgrades)).
- **No MCP stdio bridge:** MCP clients connect to crhs over HTTP.
- **No redaction** of command output or file contents sent to model providers
  ([Prompt injection](agent-runtime.md#prompt-injection)).
- **Message search requires PostgreSQL.**
- **Deep pages of `read_file` over SSH** rescan the file from the start when no read anchor matches.
- **A crash can charge a compaction twice**, and a crash right after the owner denies a root quota
  asks the owner again.
- **A privileged task request can block for ~30 seconds** when the node's privileged mode does not
  answer.
