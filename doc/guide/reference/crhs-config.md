# crhs configuration reference

## Configuration file

crhs reads one TOML file, by default `/etc/crhs/crhs.toml`; pass `-c` or `--config` to use another.
Every crhs command reads it. crhs reads the file only at startup; restart crhs to apply changes.

Durations are strings such as `"60s"`, `"5m"`, `"1h30m"` or `"1d12h"`, using the units `ms`, `s`, `m`,
`h` and `d`.

Every key, with its default (commented keys are unset by default):

```toml
master_key_file = "/etc/crhs/master.key"
# web_root = "/srv/crh/web"

[listen]
host = "127.0.0.1"
port = 8080
# insecure_cookies = false

[database]
driver = "sqlite"
path = "/var/lib/crhs/crhs.db"
# url = "postgres://crh:secret@db.example.com/crh"

# [library]
# backend = "local"
# For the webdav backend:
# url = "https://dav.example.com/crhs/"
# username = "crhs"
# password = "secret"

# [models]
# catalog_download = true

# [crha_release]
# url = "https://github.com/Kodecable/ClusterRightHand"
# download = true
# verify = true
```

## Top-level keys

| Key | Type | Default | Meaning |
|---|---|---|---|
| `master_key_file` | path | `/etc/crhs/master.key` | The master key, created by `crhs init` or `crhs keys init`. Must be readable only by its owner (mode 0600) and belong to this database. |
| `web_root` | path | bundled `web/` directory | Override path for the built WebUI assets. |

## [listen]

| Key | Type | Default | Meaning |
|---|---|---|---|
| `host` | string | `"127.0.0.1"` | Address to listen on. |
| `port` | integer 0–65535 | `8080` | Port to listen on. `0` picks a free port. |
| `insecure_cookies` | boolean | `false` | Omit the `Secure` attribute on WebUI session cookies for non-loopback hosts. Use only on a trusted LAN or private tunnel ([LAN deployment without a public domain](../install.md#lan-deployment-without-a-public-domain)). |

The client address header is configured in **System settings → General → Real client IP header** below.

## [database]

| Key | Type | Default | Meaning |
|---|---|---|---|
| `driver` | `"sqlite"` or `"postgres"` | `"sqlite"` | Database backend. |
| `path` | path | `/var/lib/crhs/crhs.db` | SQLite database file. Its directory must exist. |
| `url` | string | none | PostgreSQL connection string; required with `driver = "postgres"`. |

## [library]

The library object store, shared by every user and user group library
([Libraries](../webui.md#libraries)). The whole table is optional; without it, `backend` is `"local"`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `backend` | `"local"` or `"webdav"` | `"local"` | Where file objects are stored. |
| `url` | absolute http(s) URL | none | The WebDAV collection; required with `backend = "webdav"`. A trailing `/` is optional. |
| `username` | string | none | The WebDAV user; required with `backend = "webdav"`. |
| `password` | string | none | The WebDAV password; required with `backend = "webdav"`. |

With `local`, objects live in `library/` under crhs's data directory (alongside the SQLite database, or
alongside `master_key_file` with PostgreSQL). crhs owns this directory exclusively. Changing the backend
does not migrate existing objects, so keep the previous store available until its files are removed.

## [models]

The model catalogue used to populate discovered models for custom providers
([Model discovery](../../design/agent-runtime.md#model-discovery)). The whole table is optional.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `catalog_download` | boolean | `true` | Whether crhs may refresh the model catalogue daily from `https://models.dev/api.json`. With `false`, a previously cached copy or the bundled catalogue is used. |

## [crha_release]

Where crhs fetches the `crha` release matching its own version (`v<version>`) for remote node upgrades
([crha self-upgrade](../../design/distribution.md#crha-self-upgrade)) and checks for newer `crhs`
releases ([crhs self-upgrade](../../design/distribution.md#crhs-self-upgrade)). The whole table is
optional.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `url` | URL | `https://github.com/Kodecable/ClusterRightHand` | Repository hosting release assets at `<url>/releases/download/v<version>/` (trailing `/` or `.git` stripped). When pointing to `github.com`, also queried for newer `crhs` releases. |
| `download` | boolean | `true` | Whether crhs may download missing release assets into `crha-releases/<version>/` under its data directory and check GitHub Releases for newer `crhs` versions. With `false`, outbound update checks are disabled, and you must place `crha-<version>-linux-<arch>.tar.gz` (and optionally `SHA256SUMS`) in `crha-releases/<version>/` manually; crhs will not delete local files. |
| `verify` | boolean | `true` | Whether to verify the Sigstore signature of `SHA256SUMS` against the release workflow of `url` at the tag (requires GitHub and Sigstore access; no offline fallback). With `false`, `SHA256SUMS` is still checked when present. Non-release builds cannot upgrade nodes. |

## System settings

The runtime settings below are **not** in `crhs.toml`. Administrators edit them on the WebUI's
[**System settings**](../webui.md#system-settings) page; changes apply without restarting crhs.

| Group → item | Type | Default | Meaning |
|---|---|---|---|
| **General → Public URL** | absolute http(s) URL | unset | Public WebUI address used in returned links (path prefix allowed; no query or fragment). Unset: uses the request address. |
| **General → Real client IP header** | header name | unset | Take the client address from the first value of this header (e.g. `X-Forwarded-For`; `Forwarded` is not supported). Unset: peer address. |
| **General → Clock warning threshold** | duration | `"60s"` | Warn when a node's clock differs from crhs's by more than this (`"0s"` disables). Distinct from `clock_skew` in [`privileged.toml`](privileged-config.md#top-level-keys). |
| **Sign-in → Captcha** | `"cap"` or `"none"` | `"cap"` | Whether sign-in requires the proof-of-work check (`"none"` is only for non-browser setups). |
| **Sign-in → Argon2 concurrency** | integer ≥ 1 | `2` | Password hashes computed at once (64 MiB memory each). |
| **Sign-in → Argon2 queue** | integer ≥ 0 | `32` | Password hashes allowed to wait; beyond that, requests fail with `hash_busy`. |
| **Passkeys → Relying party ID** | hostname | unset | Hostname Passkeys are registered for (set together with **Allowed origins**, or leave both unset to derive from the request origin). |
| **Passkeys → Display name** | string | `"ClusterRightHand"` | Name shown by the authenticator. |
| **Passkeys → Allowed origins** | array of origins | unset | Origins allowed to use Passkeys (`scheme://host[:port]` without default port). |
| **Data retention → Tasks** | duration ≥ `"1d"` or `"off"` | `"90d"` | Finished tasks, task groups, expired authorizations, and settled jobs (settled jobs are kept at least 1 day). |
| **Data retention → Audit events** | duration ≥ `"1d"` or `"off"` | `"180d"` | Audit events; the most recent events are always kept. |
| **Data retention → Agent tool records** | duration ≥ `"1d"` or `"off"` | `"7d"` | Finished agent tool call records. |
| **Library defaults → Files for new users** | integer ≥ 0 | `256` | File count limit copied to newly created user libraries. |
| **Library defaults → One file for new users** | integer ≥ 0 | `33554432` | Single-file size limit for new user libraries, in bytes (32 MiB). |
| **Library defaults → Total size for new users** | integer ≥ 0 | `268435456` | Total size limit for new user libraries, in bytes (256 MiB). |
| **Library defaults → Files for new groups** | integer ≥ 0 | `0` | File count limit for new user group libraries (`0` allows none). |
| **Library defaults → One file for new groups** | integer ≥ 0 | `0` | Single-file size limit for new user group libraries, in bytes. |
| **Library defaults → Total size for new groups** | integer ≥ 0 | `0` | Total size limit for new user group libraries, in bytes. |
| **Chat attachments → Largest file to inline** | integer ≥ 0 | `32768` | Largest text attachment included inline in a message (32 KiB). |
| **Chat attachments → Most inlined per message** | integer ≥ 0 | `65536` | Total inline attachment text cap per message (64 KiB). |
| **Image cache → Cache size on disk** | integer ≥ 0 | `1073741824` | Local disposable cache size for `view_image` results (1 GiB; not backed up, separate from library limits). |
| **Image cache → Time to live** | duration > 0 | `"7d"` | Drop unused image cache entries after this duration. |
| **Directory copies and skills → Most files in one directory copy** | integer ≥ 0 | `256` | File limit per recursive `copy_file` into a library. |
| **Directory copies and skills → Most bytes in one directory copy** | integer ≥ 0 | `268435456` | Byte limit per recursive directory copy into a library (256 MiB). |
| **Directory copies and skills → Most skills listed per user** | integer ≥ 0 | `64` | Maximum skills from `skills/<name>/SKILL.md` listed in a session's system prompt; above this, the model browses `skills/` itself. |
| **Terminals → Enable terminals** | boolean | `true` | Enable interactive terminals; turning it off closes all terminals, hides the page, and removes terminal tools. |
| **Terminals → Enable guest terminals** | boolean | `true` | Allow `crhu pty` guest terminals; turning it off closes active guest terminals (`guest_disabled`). |
| **Terminals → Terminals per node** | integer ≥ 0 | `8` | Maximum terminals held per node (opening, running, or exited). |
| **Terminals → Terminals in total** | integer ≥ 0 | `64` | Maximum terminals held across all nodes. |
| **Terminals → Terminals per session** | integer ≥ 0 | `4` | Maximum terminals (node and guest) created by or associated with one session. |
| **Terminals → Guest terminals in total** | integer ≥ 0 | `16` | Maximum guest terminals held across all users. |
| **Terminals → Guest terminals per user** | integer ≥ 0 | `4` | Maximum guest terminals held by one user. |
| **Terminals → Longest agent idle timeout** | duration ≤ `"24d"` | `"1h"` | Maximum idle timeout an agent's `pty_open` may request. |
| **Terminals → Longest watch timeout** | duration ≤ `"24d"` | `"10m"` | Maximum `pty_watch` duration an agent may request. |
| **Terminals → Scrollback per terminal** | integer, 64 KiB..16 MiB | `1048576` | Per-terminal ring buffer size on `crha` and `crhu`, in bytes (1 MiB). |
| **Jobs → Completion notice wakes** | integer ≥ 0 | `10` | Maximum times completion notices may wake an idle session since the last user message (`0` disables; survives restarts). |
| **Jobs → Jobs per session** | integer ≥ 0 | `32` | Maximum unsettled jobs per session or MCP API token (`0` allows none; excess calls fail with `job_limit`). |
| **Repetition detection → Enable repetition detection** | boolean | `false` | Cancel a repetitive model generation and retry under the normal retry policy while keeping completed tool results. |
| **Repetition detection → Check model reasoning** | boolean | `true` | Inspect streamed reasoning output for exact repetitions. |
| **Repetition detection → Check response text** | boolean | `false` | Inspect streamed text output for exact repetitions. |
| **Repetition detection → Characters before checking** | integer, 1–65536 | `512` | Minimum characters emitted before checking the tail for repetitions. |
| **Repetition detection → Minimum / maximum period in characters** | integers, 1–1024 | `8` / `256` | Repeating unit length range to test. |
| **Repetition detection → Identical repeats required** | integer, 2–16 | `4` | Consecutive identical repeats required to trigger cancellation. |
| **Metrics → Collect host metrics** | boolean | `true` | Sample host metrics from nodes (turning off keeps existing samples until retention). |
| **Metrics → Sample interval** | `15`, `20`, `30` or `60` | `60` | Seconds between samples (applies from the next tick). |
| **Metrics → Keep 1-minute buckets** | duration ≥ `10m` | `"24h"` | Retention for 1-minute buckets. |
| **Metrics → Keep 5-minute buckets** | duration ≥ `50m` | `"7d"` | Retention for 5-minute buckets. |
| **Metrics → Keep 1-hour buckets** | duration ≥ `10h` | `"30d"` | Retention for 1-hour buckets. |
| **Metrics → Keep 1-day buckets** | duration ≥ `10d` | `"365d"` | Retention for 1-day buckets. |

Notes on runtime behavior:
- **Client IP header**: if set, the reverse proxy must overwrite it and crhs must not be reachable directly; otherwise clients can spoof their address for login rate limiting and captcha.
- **Library defaults**: copied only when a user or user group is created; edit existing libraries on their user or group page.
- **Retention**: sweeps run shortly after startup and hourly; session conversations are not deleted by retention. Each metric level's retention must be at least ten buckets of that level and at least as long as the finer level before it.
- **Argon2**: sign-ins have priority over password changes and user creation so signed-in users cannot starve sign-in.

## Unknown keys and errors

Unknown keys, keys in the wrong table, and values of the wrong type are errors. crhs prints
`crhs: <path>: <message>` and exits with code 2. A key written after a table header belongs to that
table, so a top-level key placed after `[database]` is reported as `database.<key>`.
