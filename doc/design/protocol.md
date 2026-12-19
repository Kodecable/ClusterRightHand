# Protocol

crhs and crha speak the CRH protocol; crha's unprivileged and privileged modes speak `crh-priv`.
Both share the same CBOR profile, frame model, and strict decoding, with `crh-priv` replacing the
encrypted WebSocket transport with a local Unix socket or stdio stream.

Authoritative wire layouts live in `packages/protocol/src/messages.ts` and
`client/internal/protocol/`, kept in lockstep by shared test fixtures in `test/interop/`
([Interop fixtures](testing/interop.md)). Because both codecs are hand-written, the deterministic
profile fixes every byte that is hashed, signed, or compared.

## Encoding rules

Messages use one deterministic CBOR profile (`CBOR-CORE-INT-v1`). Determinism is a security
property: authorization IDs are `SHA-256(payload)`, spec hashes are `SHA-256(CBOR(TaskSpec))`, and
verifiers re-encode decoded payloads to confirm canonical bytes before trusting signatures.

- **Core deterministic CBOR (RFC 8949 §4.2.1):** no floats, tags, indefinite lengths, `undefined`,
  or custom simple values. Map keys are text or integers; timestamps are Unix epoch milliseconds.
- **Tuples and unions:** structs are fixed-length arrays in declared field order (nullable fields
  use `null`, never omitted). Unions are `[tag, body]`; enums are text, and unknown tags or enum
  values are decode errors.
- **Open names:** text identifiers whose set may grow within a major (`^[a-z][a-z0-9._-]{0,63}$`).
  Well-formed unknown values decode and re-encode unchanged so older peers can relay, hash, and
  verify them while receivers decide semantics. Used for privilege methods, guard match types, trust
  roles/capabilities, and `self_upgrade` reasons.
- **Text and bytes:** text must be valid UTF-8 and is never normalized (paths and signatures are
  exact bytes); raw binary uses `bytes`.
- **Strict decoding:** duplicate map keys, non-shortest encodings, and trailing bytes are rejected,
  and decoded values are re-encoded and byte-compared against the input on both sides.
- **Frame size cap:** 60 KiB (`MAX_FRAME_BYTES`) so each frame fits inside one 64 KiB Noise
  transport message.

Any decode failure is a protocol error: the receiver closes the connection immediately with no error
response.

## Handshake payloads

The handshake travels as the payloads of the two Noise IK messages rather than framed messages. Each
payload begins with `protocol_major` so mismatched majors fail before further parsing. The client
sends its supported command/event names, version, clock, and optional enrollment record; the server
replies with its supported names, connection ID, clock, node ID, and `node_state` (`active` or
`pending`).

- Peers negotiate optional names by intersection; a missing required name or mismatched major
  refuses the handshake ([Version negotiation](#version-negotiation)).
- An enrollment record (token secret, hostname, facts) is the only way an unknown node key completes
  a handshake, yielding a restricted `pending` connection.

## Frames

Post-handshake messages are requests, responses, or one-way events. Requests carry a requester-scoped
ID; responses echo the ID and command name and may arrive out of order. Unknown IDs, mismatched
response commands, or unnegotiated/undecodable events are protocol errors. Closing the connection
fails every pending request on that connection with an error.

A success response confirms only that the command's protocol action succeeded — never that
asynchronous work finished (for `task.start`, it means acceptance; final results arrive in later
events). Known commands are decoded and validated before dispatch regardless of negotiation; unknown
command names skip decoding and answer `unsupported_command`. Unhandled handler errors answer generic
`internal_error`. Common error codes include `unsupported_command`, `node_pending`, `busy` (e.g.
concurrent transfer on a node), `too_large`, `input_mismatch`, and `internal_error`.

## Version negotiation

Current protocol version is **major 1, minor 3** ([Compatibility](compatibility.md)):

- **Minor 1** adds optional [terminal](pty.md) names (`pty.open`, `pty.resize`, `pty.close`,
  `pty.exited`, `pty.list`).
- **Minor 2** adds optional `metrics.collect` ([Metrics](metrics.md#crha-nodes)).
- **Minor 3** adds the [guest terminal profile](#guest-profile) (`/guest`, `/guest/pty`, and `guest.*`
  commands/events).

Rules for evolution:

- **Major bumps** change the Noise prologue (`"crh/<major>"` + challenge) so incompatible peers fail
  at the Noise handshake. Across majors, crhs maintains only the frozen
  [upgrade path](#compatibility-across-majors).
- **Minor bumps are strictly additive:** new optional command/event names (negotiated by
  intersection), new task kinds (advertised in `hello.taskKinds`), or new open names. Existing
  structures never mutate in place; replacements use new names (e.g. `task.start.v2`).
- Base task kinds (`exec`, `file.read`, `file.write`, `file.push`, `file.pull`, `file.edit`,
  `file.stat`, `file.list`) work on every node of the major; any newer kind is sent only if listed
  in `hello.taskKinds` (otherwise crhs ends the task `unsupported_kind` locally).

`crh-priv` versions independently; its major must match, and `forward`/`native` also require equal
`crha_version` because both modes ship in one binary.

### The major in the clear

crha advertises its major via the WebSocket subprotocol `crh.<major>` (e.g.
`Sec-WebSocket-Protocol: crh.1`) on control and data connections so crhs can pick the Noise prologue
and codec before the encrypted handshake. Missing or unserved majors fail with HTTP `426` and a
`CRH-Served-Majors` header.

### Compatibility across majors

crhs serves an upgrade path for older supported majors (listed in `crhs version` and the WebUI),
freezing for each served major:

- Its Noise handshake prologue and payloads.
- `hello`/`welcome`, `ping`, `facts` (`self_upgrade`, `upgrade_log_path`), and `node.status`.
- `task.start`/`task.cancel`/task events for `node.upgrade` (with its data connection) and
  `file.read` of the upgrade log, plus `hello.taskKinds` advertising `node.upgrade` and the upgrade
  hand-over log line ([On the node](distribution.md#on-the-node)).
- That major's privilege message formats (`trust.summary`, authorization object, cosign ticket).

Each served major keeps its own codec verified by interop fixtures and end-to-end tests against a
released crha binary of that major.

## Commands

| Command | Direction | Purpose |
|---|---|---|
| `hello` | crha → crhs | Reports running tasks, supported `taskKinds`, and privilege mode; crhs replies `welcome` with output resume offsets. |
| `ping` | crha → crhs | Noise-layer heartbeat echoing sequence number. |
| `task.start` | crhs → crha | Starts a task with spec, privilege flag, optional authorization/cosign ticket, timeouts, and output mode. |
| `task.input` | crhs → crha | Streams an ordered input chunk at a byte offset after task acceptance. |
| `task.cancel` | crhs → crha | Requests task cancellation (remembered if arriving ahead of `task.start`). |
| `task.query` | crhs → crha | Queries node state for a task after reconnect. |
| `pty.open` | crhs → crha | Opens a [terminal](pty.md) (carrying authorization/cosign ticket when privileged). Negotiated. |
| `pty.resize` | crhs → crha | Resizes a terminal. Negotiated. |
| `pty.close` | crhs → crha | Closes a terminal with a reason. Negotiated. |
| `metrics.collect` | crhs → crha | Samples raw host [metrics](metrics.md#crha-nodes). Negotiated. |

Bulk file transfers (`file.push`, `file.pull`, `node.upgrade`) and terminal I/O travel on dedicated
[data connections](#data-connections).

### task.start

- **Acceptance contract:** crha records the task ID in its accepted set before replying and starts
  execution afterwards so events always follow acceptance. Lost responses are reconciled via `hello`,
  never resent. The accepted set holds up to 16,384 task IDs for the crha process lifetime:
  `task.exit.ack` releases task output and state without clearing the ID, still-held tasks are never
  evicted for capacity, and the set is lost on crha restart. It is defense in depth only — the
  primary at-most-once guarantee is that crhs never resends a task whose execution state is uncertain
  ([No duplicate execution and authorization retry](execution.md#no-duplicate-execution-and-authorization-retry)).
- **Attempts and retries:** `attempt` starts at 1 and increments only on retryable authorization
  refusals (`authorization_required`, `authorization_invalid`, `authorization_expired`,
  `authorization_rejected`). crhs never resends a refused authorization
  ([The planner](privilege.md#the-planner)).
- **Terminal rejections:** `cancelled` (cancel arrived first) and `invalid_spec`,
  `unsupported_kind`, `privileged_unsupported`, `privileged_unavailable`, `already_accepted`
  (`local_policy_denied` is reserved).
- **Output modes:** `full` (stream and spill past threshold), `text` (stream and always spill),
  `status` (no streaming).
- **Input streaming:** arrives after acceptance in order, verified against declared size and SHA-256;
  mismatch or truncation kills the task.
- **Privilege payload:** non-privileged tasks and `native`/`ignore` nodes carry no authorization;
  `forward` privileged tasks carry at most one [authorization object](#authorization-object) and an
  optional [cosign ticket](#cosign-ticket).

## Events

| Event | Direction | Purpose |
|---|---|---|
| `task.output` | crha → crhs | Ordered merged output chunk at a byte offset. |
| `task.exit` | crha → crhs | Outcome, flags (`timeout`, `cancelled`, `output_lost`), `output_end`, output file path, line count, and optional structured result. |
| `facts` | crha → crhs | Node facts map (`hostname` required; unknown text keys ignored for forward compatibility). |
| `node.status` | crhs → crha | Registration state transition (`pending`, `active`, `rejected`). |
| `task.output.ack` | crhs → crha | Releases buffered output on crha (currently unused; crha retains until `task.exit.ack`). |
| `task.exit.ack` | crhs → crha | Releases retained task output and state on crha. |
| `pty.list` | crha → crhs | Held terminals and exit states sent after `hello` ([Reconnect](pty.md#reconnect)). Negotiated. |
| `pty.exited` | crha → crhs | Terminal exit notification with code and reason (`exited` or `helper_lost`). Negotiated. |

If crha loses buffered output, `task.exit` reports `output_end` at the last contiguous deliverable
byte, omits the output file, and sets `output_lost`. If `task.exit.output_end` still exceeds crhs's
received offset, crhs closes the connection so crha resends on reconnect.

`Facts` carries two human/model-only fields that code must never parse or branch on: `platform`
(`<os>, <arch>, <distribution>`, capped at 256 bytes) and `hints` (init system/PID 1, package
managers, privilege tools, kernel, and common CLI tools on `PATH`, capped at 16 lines / 1 KiB).

### The metrics map

Like `Facts`, `metrics.collect` returns a text-keyed map. Lists exceeding size limits or structurally
malformed entries fail decoding, while well-formed entries with invalid disk names, interface names
(1–15 UTF-8 bytes, no `/`, `:`, whitespace, control chars, `.`, or `..`), or core indices are dropped
individually so one unusual filesystem or device does not invalidate the whole sample
([Limits](metrics.md#limits)). Both codecs and crha's collector enforce the same rules.

### Task results

Structured results travel solely in `task.exit.result` on successful tasks, discriminated by task
kind (`null` if none), and must fit inside one frame (`file.list` caps entries at 32 KiB and sets
`truncated`).

## Privilege messages

crha pushes `trust.summary` after `hello` and on every trust or local-window change (crhs never
queries it; non-`forward` modes report `not_forward`). Local approval windows have no per-task
exchange: opening, closing, or expiring a window pushes a new `trust.summary`
([Local approval window](privilege.md#local-approval-window)).

### Trust summary

`TrustSummary` carries the node ID, node-configured `aliases` (UUIDs accepted as the node's own
address, distinct from crhs node groups), `clock_skew`, both modes' run identities, `local_window`
(`closed` or `open` with opening time, uid, and expiry), and trust entries (key, role, capabilities,
constraints, optional `max_ttl`, and guard rules; semantics in
[Trust configuration](privilege.md#trust-configuration)). Its digest `SHA-256(CBOR(TrustSummary))`
changes whenever trust entries or window state change, triggering crhs authorization syncs.

### Authorization object

`[payload, signatures]`, where `payload` is canonical CBOR bytes signed verbatim by all attached
signatures (id = `SHA-256(payload)`). Payload fields: version, target node/group UUIDs (or `["*"]`,
non-empty), optional command restriction, issue time, deadline, optional `[task_ids, attempt]`, and
note.

- **Command restriction:** `null` (any), `spec` (`spec_sha256 = SHA-256(CBOR(TaskSpec))`, omitting
  crhs transfer-endpoint routing IDs so group members hash identically; privileged terminals use
  `TaskSpec pty.create` containing only `argv`), or `prefix` (`method` + target prefix).
- **One-shot vs. reusable:** `task_ids` and `attempt` are either both `null` (reusable until
  deadline) or both set (one-shot: unique task IDs, `attempt ≥ 1`, node UUIDs only, matched position
  by position with `nodes`).
- **Deadline:** required in practice; missing deadline is rejected as `authorization_expired`.
- **Signatures:** **SSHSIG** in OpenSSH binary format under namespace `crh-auth-v1` (verifiable with
  `ssh-keygen -Y verify`), or **WebAuthn** over challenge `SHA-256("crh-auth-v1\0" || payload)` using
  ES384, ES256, EdDSA/Ed25519, RS256, or ML-DSA-44/65/87.
- **Size cap:** at most half of `MAX_FRAME_BYTES`.

### Cosign ticket

`[payload, signatures]` confirming specific uses of one authorization
([Cosigning](privilege.md#cosigning)):

- **Payload:** version (1), confirmed authorization ID (`SHA-256(auth_payload)`), non-empty list
  of `[node_uuid, task_id, attempt ≥ 1]` uses (unique task IDs, no `"*"`), issue time, and deadline.
- **Signature:** SSHSIG by crhs keys in separate namespace `crh-cosign-v1`, preventing cross-protocol
  substitution with authorization signatures.
- **Size cap:** authorization plus ticket together fit within half of `MAX_FRAME_BYTES` (crhs splits
  shared group tickets per node when needed).

### crh-priv

Used locally between crha modes over Unix socket (`forward`, `local`) or stdio (`native`). Reuses
the CBOR profile and strict decoding with length-prefixed frames and no Noise (peer identity comes
from `SO_PEERCRED` or process relationship).

- **Handshake:** verifies major, additive minor, role matching peer (`forward` = unprivileged uid,
  `local` = configured local approver, `native` = stdio), and equal `crha_version` for
  `forward`/`native`.
- **Roles:** `forward` negotiates `task.*`, `trust.query`/`trust.summary`, and optional terminal
  names; `native` negotiates `task.*` and optional terminal names (no authorizations or acks);
  `local` serves `window.status`, `window.open`, and `window.close`.
- **Terminals on `crh-priv`:** reuses CRH `pty.open`/`resize`/`close`/`exited` bodies plus local
  `pty.input`/`pty.output` frames. A `native` helper hosting a terminal handles only that terminal
  for its lifetime.
- **Timeouts and helper loss:** before returning an authorization error, unprivileged crha refreshes
  the trust summary. Neither `helper_lost` nor `unknown` proves that a task did not execute:

  | Failure | Outcome |
  |---|---|
  | Forwarded `task.start` or `pty.open` times out (30 s) | Treated as potentially accepted: unprivileged crha requests cancel/close on the privileged side and returns `helper_lost` (no retry). |
  | `forward` socket drops after task acceptance | Privileged daemon keeps running the task and writes its local log; unprivileged crha marks it `helper_lost`. |
  | Unprivileged crha restarts while privileged tasks run | Privileged tasks may still be running locally; crhs can only mark them `unknown`. |
  | `native` helper exits after accepting a task, before `task.exit` | Ends `helper_lost` without retry. |
  | Privileged terminal helper or `forward` socket is lost | Hosted terminals are closed and reported via `pty.exited` with code `-1`, reason `helper_lost`. |

## Restricted connections

A `pending` node receives a restricted connection permitting only `hello` (empty task list), `ping`,
and `facts`; all other commands return `node_pending`, and crhs pushes only `node.status`.

- **Approval:** crhs pushes `node.status{active}` and closes; crha reconnects immediately without
  backoff to obtain a full connection (permissions never upgrade in place).
- **Rejection:** crhs removes the key, pushes `node.status{rejected}`, and closes; crha exits
  non-zero without reconnecting.

## Upgrade-only connections

An active node running an older served major gets an upgrade-only connection restricted to the
[upgrade path](#compatibility-across-majors) (plus `file.read` of the upgrade log). Other API
actions return `upgrade_required` until the node upgrades and reconnects on the current major.
Pending nodes on older majors must be upgraded manually.

## Data connections

Separate WebSocket connections on the same listener isolate bulk transfers and terminal streams from
the control channel, sharing WSS + Noise IK with distinct prologues so handshakes cannot be
confused:

- **Transfers (`/agent/data`, prologue `"crh-data/1"`):** carries `file.push`, `file.pull`, and
  `node.upgrade`. Client payload names `[protocol_major, task_id, transfer_id]`; crhs accepts once
  per accepted task on an active connected node. Frames are `[data, bytes]`, `[end]`, and
  `[abort, code]`. Receiver verifies total size and SHA-256 before committing; 90 seconds of silence
  aborts. Backpressure follows WebSocket buffers and bounded disk write buffering. Privileged
  `forward` transfers relay over `crh-priv` (`task.input` for push, `transfer.data` for pull).
  Transfer endpoints are a union (`[crhs, transfer_id]` today, extensible to direct URLs).
- **Terminals (`/agent/pty`, prologue `"crh-pty/1"`):** bidirectional byte stream negotiated with
  the terminal minor. Handshake payloads exchange `[protocol_major, pty_id, input_received]` and
  `[protocol_major, output_received]` so reconnects resume without dropping or duplicating bytes
  ([crha](pty.md#crha)). One connection per terminal at a time; uses `[data, bytes]`, `[end]`, and
  `[abort, code]` (`stream_lost`). `[end]` is asymmetric: from crha it means the terminal process
  exited and all output has been sent; from crhs it closes only the data connection while the
  terminal keeps running, and crha waits for the control connection to change instead of immediately
  redialing (unlike an unexpected disconnect, which redials with backoff).

## Guest profile

`crhu pty` connects to `crhs` on separate WebSocket endpoints that reuse the same CBOR framing, Noise IK
handshake, and offset-resumed terminal data stream as `crha`, while remaining completely isolated from
managed nodes ([Guest terminals](pty.md#guest-terminals)):

- **Control (`/guest`, prologue `"crh-guest/1"`):** client handshake payload carries
  `[protocol_major, supported_names, crhu_version, client_clock, secret, hostname]`; server replies with
  `[protocol_major, supported_names, conn_id, server_clock, guest_id, targets]`, where each target is
  `[pty_id, rows | null, cols | null, scrollback_bytes]`. Required names: `ping`, `pty.resize`,
  `pty.close`, `pty.exited`, `guest.accept`, `guest.decline`. Optional names: `guest.resize`,
  `guest.activity`.
  - `guest.accept` (`crhu → crhs`, command): `[target_id, rows, cols, local_attached]`, answered with
    `Empty`; `crhu` waits for the response before dialing `/guest/pty`.
  - `guest.decline` (`crhu → crhs`, event): `[reason]` (`user_declined`, `spawn_failed`, or `no_tty`).
  - `guest.resize` (`crhu → crhs`, command): `[target_id, rows, cols]`, answered with `Empty` when the local
    TTY resizes.
  - `guest.activity` (`crhu → crhs`, event): `[target_id]` when local TTY input occurs.
- **Data (`/guest/pty`, prologue `"crh-guest-pty/1"`):** identical handshake offsets and `[data]`/`[end]`/`[abort]`
  framing as `/agent/pty`, authenticated by the guest's ephemeral X25519 key.

## Transport security

Every node connection layers Noise inside WSS: TLS 1.3 hides network metadata, while Noise prevents
any TLS terminator (reverse proxy, CDN, tunnel) from reading plaintext or injecting tasks.

### Threat model

| Attacker | Protection |
|---|---|
| Network MitM (eavesdrop, tamper, replay) | Prevented by WSS + Noise IK with server challenge |
| TLS terminator | Sees only Noise ciphertext; cannot inject messages |
| Stolen enrollment token | Single-use, 1-hour expiry, creates only a `pending` node awaiting admin approval |
| Compromised node | Sees only its own tasks; cannot impersonate other nodes |
| Compromised crhs | Can run ordinary tasks; privilege elevation bounded by node's `forward` trust config ([Privilege](privilege.md)) |

Unlike a new enrollment token, a re-enroll token replaces an existing node's key immediately and
returns it to `pending` pending approval.

### WSS and Noise

- **Outer:** WSS (TLS 1.3). `tls_verify = "none"` is safe with self-signed certificates because
  Noise authenticates both peers.
- **Inner:** `Noise_IK_25519_ChaChaPoly_BLAKE2s` using the server's pinned static key for 1-RTT
  mutual authentication and forward secrecy, with one Noise message (≤ 64 KiB) per WebSocket
  message.
- **Rekeying:** connections max out at 24 hours, after which crha reconnects for a fresh handshake.

### Handshake and replay protection

1. On WebSocket open, crhs immediately sends a 32-byte random challenge (arriving with HTTP 101, zero
   extra RTT; 20-second handshake timeout).
2. crha sends Noise IK message 1 carrying its static key and client payload, with
   `<prologue_prefix> || challenge` bound into the Noise handshake hash as associated data.
3. crhs looks up the key (active → normal, pending → restricted, unknown + valid enrollment record →
   consume token and create pending node, else close) and replies with Noise IK message 2.

Binding a per-connection server challenge prevents replaying IK message 1 to displace a live node
connection without relying on monotonic client clocks or persistent counters (avoiding lockouts
after NTP jumps or VM snapshots).

### Keys

| Holder | Key | Algorithm | Purpose | Compromise impact |
|---|---|---|---|---|
| crhs | Server identity key | X25519 | Noise channel | Impersonate crhs for ordinary tasks (no privilege elevation on `forward` nodes) |
| crhs | Authorization signing key | ssh-ed25519 | Sign authorizations and cosign tickets | Elevate on nodes trusting that crhs key, within its trust rules |
| crhs | Master key | 32-byte symmetric | Encrypt `secrets` table | Expose stored SSH keys, API keys, and crhs private keys |
| crha | Node identity key | X25519 | Noise channel | Impersonate that node |

Node keys live in `state_dir/identity.key` (`0600`) with the pinned server key in `server.pub`.
crhs reads the master key from `master_key_file` (never stored in the DB) and encrypts its private
keys in `secrets`.

### Key export

`crhs keys init` creates the master key file and records a non-secret identifier in the DB to detect
mismatched or overly permissive key files at startup. `crhs keys export` / `import` back up and
restore the master, server identity, and authorization signing keys in a standard passphrase-encrypted
[age](https://age-encryption.org/) file (CLI-only, never via WebUI/API, audited with fingerprints
only).

### Node registration

1. An administrator issues a single-use, 1-hour enrollment token
   (`crh1.<server_fingerprint>.<secret>`), optionally bound to an existing node for re-enrollment.
2. `crha enroll` / `crha register` fetches the server's identity key over HTTPS, verifies it against
   the token's embedded fingerprint, pins it, generates the node key, and sends the enrollment record
   inside Noise IK message 1 (hidden from TLS terminators).
3. crhs marks the node `pending` (for re-enrollment, immediately replacing the old key, closing the
   old connection, and clearing cached facts/trust). An administrator verifies the fingerprint and
   approves or rejects it.

### Rotation and revocation

- **Revoke a node:** deleting the node removes its key and closes live connections with
  `node.status{rejected}`.
- **Replace a node key:** re-enroll with a node-bound token (no online rotation); the node keeps its
  ID, groups, grants, and history after re-approval.
- **Rotate crhs identity key:** because nodes pin crhs's key, rotating it requires re-enrolling every
  node with a node-bound token.

## JSON storage forms

Database columns and the HTTP API represent `TaskSpec`, `Facts`, `TaskResult`, and `TrustSummary` in
JSON (rather than CBOR) using camelCase fields, `kind` as the union tag, omitted optional facts,
explicit `null` for nullable fields, and standard base64 for binary fields such as Passkey
credential IDs and COSE keys.

## Interop fixtures

Shared positive and negative CBOR test vectors in `test/interop/` keep the TypeScript and Go codecs
aligned; see [Interop fixtures](testing/interop.md).
