# Security

## What crhs can do on a node

A task runs under the identity the node assigns it; that identity is the real security boundary.

| Node / mode | Ordinary task | Privileged task | Choose it when |
|---|---|---|---|
| crha, `reject` (default) | `crha` user | Refused | Node never needs privilege. |
| crha, `forward` | `crha` user | Allowed only with an authorization matching `privileged.toml` | A compromised crhs must not obtain the privileged identity (only real isolation boundary). |
| crha, `native` | `crha` user | Target user via `sudo`/`doas`; only crhs rules apply | You trust crhs with the privileged identity and want non-interactive escalation. |
| crha, `ignore` | `crha` user | `crha` user | crha already runs as the desired identity (e.g. root). |
| SSH | SSH user | SSH user | Managing hosts without installing crha; crhs holds the SSH private key. |

A failed escalation always fails the task and never falls back to unprivileged execution. On `forward`
nodes, crhs cannot change `privileged.toml` without a trusted signer, read the privileged local log, or
revoke an authorization.

## Threat model

| Threat | Protection |
|---|---|
| Network attacker between crhs and nodes | End-to-end Noise encryption and authentication inside TLS |
| TLS-terminating proxy on the node channel | Sees only ciphertext and cannot inject tasks |
| Stolen enrollment token | Single use, 1-hour expiry, and requires administrator approval |
| Compromised node | Sees only its own tasks; cannot impersonate other nodes |
| Compromised crhs | Limited to ordinary tasks; privileged work on `forward` nodes is bounded by node trust |
| Prompt injection, overreaching agent, stolen API token | crhs rules/approvals plus node trust for privileged tasks |

Not protected against:
- **Local users/processes on a node** attacking `crha`.
- **TLS-terminating proxies in front of the WebUI and MCP** (plain HTTPS; must be trusted).
- **Model providers** (receive unredacted session content).
- **Untrusted content read by agents** (models are not a security boundary; rules and node trust are).
- **Malicious administrators** and **denial of service** (mitigated by rate limits/timeouts, not prevented).

## Authentication

- **Passwords** (Argon2id with bounded concurrency) are the only sign-in method. Failed logins are
  rate-limited per address and per address+username (10 failures in 15 minutes), protected by an
  invisible proof-of-work check by default ([System settings](reference/crhs-config.md#system-settings)).
- **WebUI sessions** use an `HttpOnly`, `SameSite=Strict` cookie (`Secure` outside localhost, unless
  `listen.insecure_cookies = true` is explicitly set in `crhs.toml` for a trusted LAN; see
  [LAN deployment without a public domain](install.md#lan-deployment-without-a-public-domain)) lasting
  seven days and auto-renewing when ≤ 3 days remain. Changing your password signs out other sessions and
  closes their terminal attachments (with an option to revoke API tokens).
- **API tokens** authenticate MCP clients under the owner's node access and the token's own rules (Ask or
  Yolo). Set expiries, prefer Ask, and revoke retired tokens.
- **Passkeys and SSH keys** sign privileged authorizations only; they are not login methods.

## Transport security

`crha` connects to `crhs` via WebSocket over TLS with an inner Noise channel authenticating both ends.
Because Noise authenticates `crhs` against the key pinned at enrollment, `tls_verify = "none"` remains
safe with self-signed certificates. Always verify the hostname and key fingerprint with `crha status`
before approving a pending node. For revoking nodes or rotating keys, see
[Rotating and revoking node keys](operations.md#rotating-and-revoking-node-keys).

## Privilege

### Choosing a privilege mode

See the mode comparison in [What crhs can do on a node](#what-crhs-can-do-on-a-node), setup steps in
[Install](install.md#privileged-tasks), and full options in the
[`privileged.toml` reference](reference/privileged-config.md).

### Trust configuration

On a `forward` node, `/etc/crha/privileged.toml` (root-owned) lists trusted crhs signing keys, user SSH
keys/Passkeys, and local users allowed to open approval windows. Editing it via CRH requires an existing
trusted signer.

- Give each entry the narrowest scope: guard rules, `require_spec` for fixed commands, short `max_ttl`,
  and `require_task` for one-shot use.
- Deny crhs writes under `/etc/crha/` so crhs cannot rewrite node configuration.
- Use `require-cosign` on user entries when crhs rules must also confirm every use.
- Guard rules inspect only commands/paths, not stdin or file contents — allowing `bash` allows any
  script; use a `spec` authorization when content matters.
- Keep `aliases` aligned with the node's actual groups (extra aliases widen accepted authorizations).
- **Passkeys**: because crhs serves the signing page, a compromised crhs could misrepresent what you are
  signing; `crhu sign` on your workstation verifies and displays the exact payload locally.

### Local approval window

A local user whose UID is listed in a `local` entry can open a time-limited window by running
`crha approve --for 30m` as that user — using `sudo` when UID `0` (the `crha enroll` default) is listed,
or directly without `sudo` when a non-root UID is authorized (the daemon checks the caller's UID via
`SO_PEERCRED`). The window is capped by `max_window` and closed early by `crha lock` or a
`crha-privileged` restart. While open, crhs's own signature bypasses `crhs` trust limits (including guard
rules, `/etc/crha/` denies, and `max_ttl`), effectively granting crhs full privileged identity on that
node. Use it only for deliberate reconfiguration; prefer a user-signed `spec` authorization for single
tasks.

## Clocks

Authorization deadlines are written by the signer's clock and enforced by the node's clock, so run time
synchronization everywhere. A slow node clock can extend expired authorizations; a fast clock causes
refusals. See [Clock synchronization](operations.md#clock-synchronization) for warning vs tolerance
settings.

## Rules and approvals

crhs rules govern agents, schedules, and API tokens (direct WebUI tasks need only node access). Rules are
not a sandbox: they match commands/paths, not environment variables (e.g. `LD_PRELOAD`), so set
`env_allow` on `forward` trust entries where isolation matters and use **Approve and always allow**
sparingly with narrow rules.

## Audit

crhs records auth, management, task, approval, authorization, session, tool, and config events.
- The crhs audit log is append-only in normal operation but has no tamper-evident chain; export or copy
  it off-host if you require evidence surviving a crhs compromise.
- Each `forward` node keeps a separate local JSON-lines log of every accepted/refused privileged task
  (and local approval windows) that crhs cannot alter; tasks are refused if the log cannot be written.

## Key management

| Key | Location | Impact if compromised |
|---|---|---|
| Master key | `master_key_file` (mode `0600`) | Decrypts all stored secrets |
| crhs identity key | Encrypted in DB | Impersonates crhs to nodes (ordinary tasks) |
| crhs signing key | Encrypted in DB | Authorizes privileged tasks within nodes' trust limits |
| SSH credential keys | Encrypted in DB | Logs in to SSH nodes |
| Node key | `identity.key` in `state_dir` | Impersonates that node |

Keep `master_key_file` mode `0600` and store `crhs keys export` offline separately from database backups
([Backups and restore](operations.md#backups-and-restore)).

## Hardening checklist

- [ ] Bind crhs to loopback behind a trusted TLS reverse proxy that overwrites **Real client IP header**.
- [ ] One account per person; prefer Ask preset; set expiries on API tokens and revoke unused ones.
- [ ] Keep `master_key_file` at mode `0600`, store `crhs keys export` offline, and test restores.
- [ ] Leave `reject` on nodes without privilege needs; use `forward` with narrow rules, `/etc/crha/`
      denies, `env_allow`, and accurate `aliases`.
- [ ] Run NTP/chrony everywhere, ship audit logs off-host if tamper resistance is needed, and upgrade
      crhs and crha together.
