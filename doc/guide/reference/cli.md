# Command-line reference

Run `crhs --help`, `crha --help`, `crhu --help`, or `<command> --help` for full flag lists.

## crhs

`crhs` runs on the server host ([Install](../install.md)). Every command except `init` reads `--config`
(default `/etc/crhs/crhs.toml`) and runs pending database migrations before executing.

| Command | Purpose |
|---|---|
| `serve` | Run the server (default command). |
| `init [--answers <file>] [--save-answers <file>]` | Set up this host: user, directories, config, key, database, admin, and systemd unit. |
| `user add <username>` | Create a user (`--admin` for administrator, `--display-name` for display name). |
| `user passwd <username>` | Set a user's password and sign out their WebUI sessions. |
| `keys init` | Create the master key file for a new database. |
| `keys export --out <file>` | Write a passphrase-protected [age](https://age-encryption.org/) backup of crhs's keys. |
| `keys import <file>` | Restore the master key file from an export after verifying it against the database. |

```sh
crhs init
crhs init --answers /root/crhs-init.json --save-answers /root/crhs-init.without-secrets.json
crhs user add alice --admin --display-name "Alice Example"
printf '%s\n' "$PASSWORD" | crhs user add bob          # non-interactive
crhs keys export --out /root/crhs-keys.age
crhs keys import /root/crhs-keys.age
```

- Passwords and passphrases are never passed as flags; on a terminal they are prompted twice, otherwise
  one line is read from stdin.
- `crhs init` options and answer-file rules are detailed in [Install](../install.md#crhs-init); key
  backup/restore procedures are in [Backups and restore](../operations.md#backups-and-restore).
- Exit codes: `0` success, `1` refused (e.g. duplicate user or mismatched key), `2` invalid CLI or config.

## crha

`crha` runs on managed nodes. `crha enroll` defaults `--config` to `/etc/crha/crha.toml`; `register`,
`run`, `status`, `privileged run`, and `privileged check` require `--config`, while `version`,
`upgrade status`, `upgrade rollback`, `approve`, and `lock` do not.

| Command | Purpose |
|---|---|
| `enroll [--config <path>] [--answers <file>] [--save-answers <file>]` | Set up and enroll this node; run as root ([Install](../install.md#enroll-a-node)). |
| `register --config <path> [--replace]` | Perform enrollment only using an existing `crha.toml`; token is read from stdin. |
| `run` | Run the unprivileged node daemon. |
| `status` | Print server URL, node key fingerprint, and privilege mode. |
| `version` | Print the version. |
| `upgrade status` | Print last upgrade outcome, rollback preview, and upgrade log (`/var/lib/crha-upgrade/upgrade.jsonl`). |
| `upgrade rollback [--force]` | As root: roll back the last (or interrupted) upgrade to the previous release and restart crha; refuses modified files unless `--force`. |

```sh
sudo crha enroll
sudo crha enroll --answers /root/crha-enroll.json --save-answers /root/crha-enroll.without-token.json
printf '%s\n' "$TOKEN" | crha register --config /etc/crha/crha.toml
crha run --config /etc/crha/crha.toml
crha status --config /etc/crha/crha.toml
```

- Re-enrolling moves `identity.key`, `server.pub`, and `node_id` aside as `.old` files and restores them
  if registration fails.
- `crha register` creates no system user, config files, or systemd units (it only writes `identity.key`,
  `server.pub`, and `node_id` into `state_dir` for manual host layouts); `--replace` replaces an existing
  key.
- Errors print as `crha: <message>` with exit code `1`.

## crha privileged

| Command | Purpose |
|---|---|
| `privileged run --config <file>` | Run the privileged daemon of a `forward` node (usually as root). |
| `privileged check --config <file>` | Validate `privileged.toml` and print the resulting trust digest. |
| `privileged stdio` | Internal helper started by `native` mode via sudo/doas/run0 (not for direct use). |

`privileged run --no-persist-used` keeps executed one-shot task records in memory only (for low-endurance
flash); after a restart, a one-shot authorization remains usable until its deadline.

## crhu

`crhu` is the workstation utility for signing authorizations and sharing local guest terminals
([Install](../install.md#install-crhu)). For signing, it delegates to `ssh-keygen` and `ssh-agent`
without reading private keys directly, and verifies each signature before printing it.

| Command | Purpose |
|---|---|
| `pty (<url> \| -) [-y] [--no-attach] [-e <char>] [-E] [--tls-verify full\|none] [--] [command [args…]]` | Share a local interactive terminal with `crhs` using a one-time guest invite URL (`-` reads the URL from stdin). |
| `sign --payload <base64> [--spec <base64> \| --spec -] [--content <file>]… [--hint <SHA256:…>]… [--key <path>] [--key-dir <dir>]… [--yes]` | Sign a WebUI authorization request payload. |
| `grant --nodes <ids> --deadline <time> [--spec <base64> \| --spec - \| --method … --prefix … \| --any-command] [--task …] [--note …] [--hint …] [--key …]` | Build and sign an offline reusable or one-shot authorization. |
| `register <challenge> [--hint …] [--key …] [--key-dir …]` | Sign a Signing credentials registration challenge. |
| `version` | Print the version. |

`crhu pty` behavior:
- Displays the server address, pinned key fingerprint, terminal ID, command, user, and working directory,
  and prompts for confirmation before starting the local shell (`-y`/`--yes` skips confirmation).
- Attaches to the local TTY by default so you can type locally alongside WebUI viewers and the agent;
  press the escape character (default `^]`, changed with `-e`/`--escape`) to immediately detach and close
  the guest terminal. Pass `-E`/`--no-escape` if you need to send the escape character literally to the
  shell, or `--no-attach` to run headless without attaching `/dev/tty`.
- `--tls-verify` defaults to `full`; `none` skips TLS certificate checks (Noise still authenticates the
  pinned server key from the invite URL).

Signing key rules:
- `--nodes` takes node/group UUIDs or `*` (never names); `--deadline` takes a duration (`24h`) or RFC 3339
  timestamp.
- Provide exactly one command limit: `--spec` (complete task spec hash; `--spec -` reads stdin),
  `--method` + `--prefix` (`--prefix ''` matches every target and warns; omitting trailing `/` on files
  or trailing space on `exec` warns), or `--any-command`. `--task` restricts to one-shot use.
- `crhu sign` requires `--spec` whenever the payload binds a spec hash, recomputes and verifies the hash,
  and displays every field; `--content <file>` hashes local input/file content against the spec.
- Without `--key`, `crhu` searches `ssh-agent`, `~/.ssh/*.pub`, `~/.crhu/keys/*.pub`, `CRHU_KEY_DIRS`
  (`:`-separated), and `--key-dir` (only Ed25519, ECDSA P-256, their FIDO `sk-` forms, and `ssh-mldsa44-ed25519` are eligible).
  `--hint` picks the first matching fingerprint; `--yes` skips interactive confirmation.

```sh
# Share a local shell as a guest terminal (or pipe the invite URL via stdin)
crhu pty '<invite-url>'
printf '%s\n' "$INVITE_URL" | crhu pty - -e '^a'

# Sign a WebUI request (or pass --spec - via stdin for large specs)
crhu sign --payload '<payload>' --spec '<spec>' --hint SHA256:…

# Issue a reusable authorization for a scheduled task
crhu grant --nodes 0192f000-0000-7000-8000-000000000001 \
  --method exec --prefix "systemctl restart " --deadline 720h --key ~/.ssh/id_ed25519

# Sign a registration challenge
crhu register '<challenge>'
```

## crha approve and lock

Controls the node's local approval window for uids listed in a `local` trust entry (communicates directly
with the privileged daemon; crhs is not involved). See [Local approval window](../security.md#local-approval-window).

```sh
sudo crha approve                  # print current window state
sudo crha approve --for 30m        # open or replace window (duration up to max_window)
sudo crha lock                     # close window early
```

Connects to `/run/crha/privileged.sock` unless `--socket` or `CRHA_PRIVILEGED_SOCKET` overrides it.

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `CRHA_TASK_HOME`, `CRHA_TASK_USER`, `CRHA_TASK_LOGNAME`, `CRHA_TASK_SHELL` | crha | Override task account and shell ([crha configuration](crha-config.md#environment-overrides)). |
| `CRHA_PRIVILEGED_SOCKET` | `crha approve`, `crha lock` | Override privileged daemon socket path. |
| `CRHU_KEY_DIRS` | `crhu` | Additional `:`-separated public key directories to search. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | crhs, crha | Outbound HTTP/WebSocket proxy configuration ([Outbound proxy](../install.md#outbound-proxy)). |
| `RE2_DOWNLOAD_MIRROR` | `npm ci` (tar without Node) | Mirror URL for prebuilt RE2 binaries. |
