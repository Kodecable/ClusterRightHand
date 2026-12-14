# crha configuration reference

`crha.toml` configures the unprivileged mode (`crha run`). The privileged mode has its own file,
[`privileged.toml`](privileged-config.md).

## Configuration file

`crha enroll` defaults to `/etc/crha/crha.toml` and writes it if it is missing. `crha run`,
`crha register` and `crha status` require `--config <path>` and use an existing file.

`crha run` re-reads the file on `SIGHUP`. A file that fails to load is not applied. Changes to `server`,
`tls_verify` and `notes` take effect immediately; other changes need a restart, and crha logs which.

Durations use standard `h`/`m`/`s` units, such as `"90s"` or `"1h30m"`. There is no day unit: write seven days as
`"168h"`.

Every key with its default:

```toml
server = "https://crh.example.com"      # required
tls_verify = "system"
state_dir = "/var/lib/crha"             # required
# notes = "/var/lib/crha/NOTES.md"      # default: <state_dir>/NOTES.md
clock_warn = "60s"

[privileged]
mode = "reject"
# socket = "/run/crha/privileged.sock"  # required for mode = "forward"
native = "sudo"

[output]
# dir = "/var/lib/crha/output"          # default: <state_dir>/output
max_age = "168h"
max_total = "1GiB"

[metrics]
# disks = [{ name = "root", path = "/" }]  # default: the root filesystem
# interfaces = []                          # default: every interface except lo, tunnels and host-local virtual/bridge ones
```

## Path defaults

All paths must be absolute. Files that crha keeps in `state_dir`:

| File | Content |
|---|---|
| `identity.key` | The node's private key, created by `crha enroll` (mode 0600) |
| `server.pub` | crhs's public key, pinned by `crha enroll` |
| `node_id` | The node id the last enrollment returned, which tells the next one whether it kept the node or registered a new one |
| `NOTES.md` | Node notes, unless `notes` is set |
| `output/` | Complete task output, unless `[output].dir` is set |

The only built-in absolute path is the local approval socket used by `crha approve` and
`crha lock`: `/run/crha/privileged.sock`, unless `--socket` or `CRHA_PRIVILEGED_SOCKET` says
otherwise.

## Top-level keys

| Key | Type | Default | Meaning |
|---|---|---|---|
| `server` | URL | required | crhs's base URL. `https`, or `http` only for localhost. A path prefix is allowed. |
| `tls_verify` | `"system"` or `"none"` | `"system"` | Whether to verify crhs's TLS certificate. `"none"` is safe with a self-signed certificate, because crha still checks crhs's pinned key. |
| `state_dir` | path | required | Directory for the node's keys and default paths. |
| `notes` | path | `<state_dir>/NOTES.md` | The node notes file that agents read and edit. |
| `clock_warn` | duration | `"60s"` | Warn when the node's clock differs from crhs's by more than this. `"0s"` disables the warning. |

## [privileged]

| Key | Type | Default | Meaning |
|---|---|---|---|
| `mode` | `"forward"`, `"native"`, `"ignore"` or `"reject"` | `"reject"` | How to handle privileged tasks ([choosing a mode](../security.md#choosing-a-privilege-mode)). |
| `socket` | path | none | The privileged mode's socket; required for `forward`, and must match `socket` in `privileged.toml`. |
| `native` | `"sudo"`, `"doas"` or `"run0"` | `"sudo"` | Escalation tool for `native` mode. `run0` is experimental. |

For `native`, the crha user must be allowed to run `crha privileged stdio` as the target user without a
password, for example in sudoers:

```text
crha ALL=(root) NOPASSWD: /usr/local/bin/crha privileged stdio
```

## [output]

crha keeps each task's complete output in a file, readable only by the crha user.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `dir` | path | `<state_dir>/output` | Directory for output files. |
| `max_age` | duration | `"168h"` | Delete output files older than this. |
| `max_total` | size | `"1GiB"` | Delete the oldest output files beyond this total. Sizes are bytes or use `KiB`, `MiB`, `GiB`. |

Cleanup runs hourly and never removes output that crhs has not yet received.

## [metrics]

The filesystems and interfaces crha reports to crhs's `metrics.collect`
([metrics](../../design/metrics.md#crha-nodes)). Both keys are optional.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `disks` | list of `{ name, path }` | the root filesystem | Filesystems to report. `name` is the series identity: 1–64 characters of `[A-Za-z0-9_-]`, unique, at most 64. `path` must be absolute. An explicit empty list reports no filesystem. |
| `interfaces` | list of names | every interface except loopback, tunnels and host-local virtual/bridge ones | Interface names to report: non-empty, unique, at most 256. The default leaves out `lo`/`lo<n>`, `tun*`, `tap*`, `wg*`, `utun*`, `docker*`, `veth*`, `br-*`, `virbr*`, `lxc*`, `cni*`, `flannel*`, `cali*`, `vxlan*` and `kube-*`, because a bridge's traffic is also counted on its veth or physical side. |

A filesystem whose status check fails or blocks for two seconds is still reported, with its error, so one
hung mount does not lose the rest of the sample.

## Environment overrides

Tasks do not inherit crha's environment. They get `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, a UTF-8
locale, and the variables the task sets. These variables, set for the crha process, change the task
defaults:

| Variable | Effect |
|---|---|
| `CRHA_TASK_HOME`, `CRHA_TASK_USER`, `CRHA_TASK_LOGNAME` | Override the account variables, for accounts not listed in `/etc/passwd` (crha does not use NSS). |
| `CRHA_TASK_SHELL` | The shell for shell commands; an absolute path to an executable. |
| `CRHA_PRIVILEGED_SOCKET` | The socket for `crha approve` and `crha lock`. |

For `native` mode, sudo drops these variables unless sudoers keeps them (`env_keep += "CRHA_TASK_*"`).
Tasks cannot set `CRHA_TASK_*` variables themselves.

## Unknown keys and errors

Unknown keys are errors; crha prints `config: unknown key: <key>` and does not start. crha has no
node-local policy keys and no `groups` key: node groups exist only in crhs, and a node's trust aliases
are set in `privileged.toml`.
