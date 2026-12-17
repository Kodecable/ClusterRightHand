# Privileged mode configuration reference

`privileged.toml` configures the privileged mode (`crha privileged run --config <path>`) of a `forward`
node: its identity, its paths, and who may authorize privileged tasks. How authorizations are checked is
described in [Privilege and authorization](../../design/privilege.md).

## Configuration file

The file must be owned by the user the privileged mode runs as and must not be writable by group or
others; otherwise the privileged mode refuses it. Unknown keys and duplicate entry names are errors.

`SIGHUP` reloads the file. A file that fails to load leaves the current configuration in place. Changes
to `socket`, `socket_group`, `state_dir` and `log` need a restart.

Run `crha privileged check --config <file>` before sending `SIGHUP`: it applies the same owner, mode
and parse checks and prints the trust digest the reload will report. After the reload, compare that
digest with the node's trust digest in crhs (the node page's trust panel, or
`GET /api/nodes/{id}/trust`) to confirm the new configuration took effect.

Editing this file through CRH is itself a privileged task, which an existing trusted signer must
authorize. Deny crhs writes under `/etc/crha/` so that crhs cannot change whom the node trusts. While a
local approval window is open, that deny rule does not apply: crhs can change the trust configuration
during the window ([Local approval window](../../design/privilege.md#local-approval-window)).

Durations use `h`/`m`/`s` units (`"60s"`, `"5m"`, `"24h"`); there is no day unit.

## Top-level keys

| Key | Type | Default | Meaning |
|---|---|---|---|
| `node_id` | UUID | required | The node's id, as printed by `crha enroll`; enrolling as a new node updates it. |
| `aliases` | array of UUIDs | empty | Other ids the node answers to, usually the UUIDs of its node groups, so that authorizations for those groups apply here. Keep it to the groups the node actually belongs to. |
| `unprivileged_uid` | integer | required | The uid of `crha run`. Only this uid may submit tasks. |
| `socket` | path | required | The socket to listen on; must match `[privileged].socket` in `crha.toml`. |
| `socket_group` | group name | `"crha"` | Group of the socket, so that `crha run` can connect. |
| `state_dir` | path | required | Directory for the record of executed tasks, which prevents replays. It must be a real directory owned by the user the privileged mode runs as and not writable by group or others; its parents must not be writable by the unprivileged account either. `/var/lib/crha-privileged` is the usual path. |
| `log` | path | required | Log of every accepted and refused task (JSON lines, also written to standard error). It is not rotated automatically. |
| `clock_skew` | duration | `"60s"` | Tolerance when checking an authorization's issue time and deadline. Shown in the WebUI as **Authorization clock tolerance**. |

## Trust entries

Each `[[trust]]` table names one signer:

| `role` | `format` | `kinds` | Signer |
|---|---|---|---|
| `crhs` | `sshsig` | `execute`, `cosign` | crhs's signing key |
| `user` | `sshsig` or `webauthn` | `execute`, `require-cosign` | A user's SSH key, FIDO key or Passkey |
| `local` | none | none | Local users who open the approval window with `crha approve --for` |

- `execute`: may authorize a task alone.
- `cosign`: crhs may confirm user authorizations that require it.
- `require-cosign`: this user's authorizations also need crhs's confirmation.

Without a `crhs` entry, crhs cannot authorize anything on this node, and a local approval window
cannot be opened either (there is no key with which to verify crhs's signature). Without a `local`
entry, nobody can open a window, not even root. The **Generate trust config** dialog on the WebUI's
**Signing credentials** page produces basic entries.

## Trust entry fields

| Field | Applies to | Meaning |
|---|---|---|
| `name` | all | A unique local name. |
| `role` | all | `crhs`, `user` or `local`. |
| `format` | `crhs`, `user` | `sshsig` or `webauthn`. |
| `key` | `sshsig`, `webauthn` | For `sshsig`, one `authorized_keys` line without options (Ed25519, ECDSA P-256, their `sk-` FIDO forms, or `ssh-mldsa44-ed25519`). For `webauthn`, `cose:` and the base64url COSE public key (ES384/P-384, ES256/P-256, EdDSA/Ed25519, RS256, or ML-DSA-44/65/87). |
| `credential_id`, `rp_id`, `origins` | `webauthn` | The Passkey's credential id, relying-party id and allowed origins. |
| `uids` | `local` | The uids that may open and close the window. Required. Listing `unprivileged_uid` lets crhs open the window itself. |
| `max_window` | `local` | Longest window those uids may open; default `"1h"`. |
| `kinds` | `crhs`, `user` | See above. A `local` entry has none. |
| `max_ttl` | `crhs`, `user` | Longest accepted lifetime of an authorization; at least `5m`. |
| `require_spec` | `crhs`, `user` | Accept only `spec` command authorizations (the complete task spec by hash), not prefixes. Recommended for crhs. |
| `require_task` | `user` | Accept only one-shot authorizations for specific tasks. (crhs authorizations are always one-shot.) |
| `require_uv` | `user` | Require user verification (PIN or biometric). Needs a Passkey or an `sk-` key. |
| `allow`, `deny` | `crhs`, `user` | [Guard rules](#guard-rules). |
| `env_allow` | `crhs`, `user` | Environment variables a task may set, by exact name (no wildcards). Empty or absent allows any variable; `PATH` is always fixed. |

A `local` entry only has `uids` and `max_window`. Setting `kinds`, `max_ttl`, `require_spec`,
`require_task`, `require_uv`, `allow`, `deny` or `env_allow` on it is a configuration error: an open
window waives all of those limits ([Local approval window](../../design/privilege.md#local-approval-window)).

`max_ttl`, `require_spec`, `allow` and `deny` limit what an entry may authorize; they do not apply
when crhs only cosigns a user's authorization. A cosignature confirms one use (one task at one attempt
on this node), so a `require-cosign` entry works with reusable authorizations too: crhs confirms each
use separately.

An upgrade from crhs may edit this file when a release changes its format: it keeps comments, order and
everything else it does not change, lists each edit in the upgrade log, and keeps the previous file in
the upgrade's backup ([Configuration migrations](../../design/distribution.md#configuration-migrations)).

## Guard rules

```toml
allow = [
  { method = "exec",       prefix = "systemctl restart " },
  { method = "exec",       regex  = "apt-get (update|upgrade -y)" },
  { method = "file.write", prefix = "/etc/nginx/" },
]
deny = [{ method = "file.write", prefix = "/etc/crha/" }]
```

- `method` is `exec`, `file.read`, `file.write` or `upgrade`. An allowed `file.write` also allows
  reading. `upgrade` is a crha self-upgrade, whose target is `<version> sha256:<hex>`
  ([crha self-upgrade](../../design/distribution.md#crha-self-upgrade)). It replaces crha's binary,
  which is root on the node, including the binary that enforces these rules. A crhs entry with only
  `deny` rules must deny `upgrade` as well, or crhs can upgrade the node on its own; an entry with
  `allow` rules refuses it unless one names it. An entry without rules already lets crhs do anything,
  and one with only `cosign` never authorizes alone, so for those denying `upgrade` changes nothing
  ([Methods and targets](../../design/privilege.md#methods-and-targets)).
- `prefix` matches targets starting with the string; `regex` (RE2, at most 1000 bytes) must match the
  whole target; with neither, the rule matches every target of its method.
- For `exec`, the target is the command line, and shell commands appear as `/bin/sh -c '…'`, so a
  prefix rule for a command does not match a shell script.
- `deny` is checked first. If `allow` is not empty, one of its rules must match.
- Empty lists place no limit: without `allow` and `deny` an entry accepts any target, and without
  `env_allow` any environment variable. Set `env_allow` on an entry with guard rules: otherwise a
  variable such as `LD_PRELOAD` or `BASH_ENV` can make an allowed command do something else.
- Rules see only the command or path, not input or file content.
- Use only RE2-compatible regular expression features: no lookaround or backreferences.

## Examples

**crhs may run a few commands on its own:**

```toml
node_id          = "0192f000-0000-7000-8000-000000000001"
unprivileged_uid = 998
socket           = "/run/crha/privileged.sock"
state_dir        = "/var/lib/crha-privileged"
log              = "/var/log/crha/privileged.jsonl"

[[trust]]
name          = "crhs"
role          = "crhs"
format        = "sshsig"
key           = "ssh-ed25519 AAAA… crhs-signing"
kinds         = ["execute"]
require_spec  = true
max_ttl       = "5m"
allow = [
  { method = "exec",       prefix = "systemctl restart " },
  { method = "file.write", prefix = "/etc/nginx/" },
]
deny = [
  { method = "file.write", prefix = "/etc/crha/" },
  # The allow list already refuses an upgrade; this keeps it refused if the list is emptied.
  { method = "upgrade" },
]
```

**Only a user may authorize**, for `apt-get` commands, for at most a day:

```toml
[[trust]]
name    = "alice"
role    = "user"
format  = "sshsig"
key     = "ssh-ed25519 AAAA… alice@laptop"
kinds   = ["execute"]
max_ttl = "24h"
allow   = [{ method = "exec", prefix = "apt-get " }]
```

**A user's Passkey, confirmed by crhs every time:**

```toml
[[trust]]
name          = "alice-passkey"
role          = "user"
format        = "webauthn"
rp_id         = "crh.example.com"
origins       = ["https://crh.example.com"]
credential_id = "pQ7…"
key           = "cose:o2NrdH…"
kinds         = ["execute", "require-cosign"]
require_uv    = true

[[trust]]
name   = "crhs-cosign"
role   = "crhs"
format = "sshsig"
key    = "ssh-ed25519 AAAA… crhs-signing"
kinds  = ["cosign"]
```

**A local approval window of up to two hours, opened by root or uid 1000:**

```toml
[[trust]]
name       = "local-admins"
role       = "local"
uids       = [0, 1000]
max_window = "2h"
```
