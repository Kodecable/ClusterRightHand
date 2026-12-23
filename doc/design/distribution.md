# Distribution and setup

How crhs and crha are packaged, how host setup (`crhs init`, `crha enroll`) maintains managed files
and systemd units, how crhs checks for its own releases and launches upgrade-planning sessions, and how
crhs upgrades its crha nodes ([crha self-upgrade](#crha-self-upgrade)).

## Artifacts

| Artifact | Contents | Upgrade mechanism |
|---|---|---|
| `crhs-<v>.tar.gz` | Bundled `crhs.mjs`, WebUI, `doc/` (without images/proposals), `package.json`, licenses | Manual (`npm ci --omit=dev` for native `re2`) |
| `crhs-<v>-linux-<arch>.tar.gz` | Same bundle plus official Node binary, prebuilt `re2`, `bin/crhs`, `install.sh` | Side-by-side `/opt/crhs/versions/<v>` symlink switch ([crhs self-upgrade](#crhs-self-upgrade)) |
| `crha-<v>-linux-<arch>.tar.gz` | Static Go `crha` binary, `install.sh`, licenses | Pushed by crhs ([crha self-upgrade](#crha-self-upgrade)) or `install.sh` |
| `crhu-<v>-linux-<arch>.tar.gz` | Static Go `crhu` binary, licenses | Manual (self-update planned) |
| `ghcr.io/kodecable/crhs:<v>` | OCI image with Node, bundle, WebUI, docs, prebuilt `re2` | Pull new image |

Builds target `linux/amd64` and `linux/arm64`. Pure JavaScript bundles into `crhs.mjs` while native
`re2` stays alongside it (`cpu-features` is optional for `ssh2`). Archives are normalized for
reproducibility (sorted entries, commit mtime, `0:0` owner, `gzip -n`). `.deb`/`.rpm` packages are
not built yet, though the `pkgmanaged` build tag and packaging definitions remain reserved.

- **Bundled `crhs` installer:** installs into `/opt/crhs/versions/<v>/`, verifies the bundled Node
  starts on the host's libc/system libraries before modifying anything, atomically switches
  `/opt/crhs/current` and `/usr/local/bin/crhs`, and runs `crhs init` interactively when no config
  exists (systemd units start the launcher path so version switches need no unit edits).
- **OCI image:** runs non-root by default with `/crhs-data` (`0700`) so named volumes inherit
  ownership automatically, while bind mounts use `--user <uid>:<gid>` matching the host directory
  ([Install guide](../guide/install.md)). Setting `CRHS_DATA_DIR=/crhs-data` consolidates config,
  master key, SQLite DB, and optional `init.json` into one volume and defaults listen host to
  `0.0.0.0`. Passing CLI arguments runs that `crhs` subcommand directly; with no arguments, first
  start runs `crhs init` (from `/crhs-data/init.json` or interactive TTY) before `serve`.

## Versions

One version resolver drives builds, packaging, and releases:

| Source | Example | Resulting version |
|---|---|---|
| `CRH_VERSION` override | `1.2.3+local` | As given (must match tag in release builds) |
| Release tag (`v*`) | `v0.2.0-rc.1` | `0.2.0-rc.1` |
| `git describe` after tag | `v0.2.0-rc.1-4-gabc1234-dirty` | `0.2.0-rc.1+4.gabc1234.dirty` |
| `git describe` without version tag | `abc1234` | `0.0.0+gabc1234` |
| Unbundled / no git | — | `dev` |

A **release version** is `x.y.z[-pre]` with no build metadata (tagged `v<version>`). Any build
between tags carries build metadata, is excluded from self-upgrade on both crhs and crha (tested
against shared interop cases), and carries no compatibility guarantee
([Release scope](compatibility.md#release-scope)). Not every prerelease/RC tag is promoted to a
corresponding stable release.

## Releases

Pushing a `v*` tag runs the release workflow with strict privilege separation:

1. **Build (`packages`):** builds amd64/arm64 archives with no cache and no OIDC token, so build
   scripts and dependencies cannot mint signing identities. Smoke-tests built artifacts outside the
   source tree.
2. **Sign (`sign`):** checks out no repository code and runs no repo scripts; verifies `SHA256SUMS`
   against archives and inner binaries, then signs `SHA256SUMS` with keyless cosign (workflow OIDC)
   and attaches GitHub build provenance attestations.
3. **Images (`image`, `manifest`):** builds and smoke-tests per-arch OCI images, pushes by digest
   to GHCR, assembles the multi-arch manifest (`<version>`, plus `latest` for stable releases), and
   signs/attests it.
4. **Release:** creates a draft GitHub release for maintainer review (prereleases are marked
   prerelease and never tagged `latest`).

## Setup and managed files

Both `crhs init` and `crha enroll` support interactive prompts with a confirmation summary or
non-interactive JSON `--answers <file>` (no per-question flags; unknown fields fail; secret-bearing
answer files must be owner-readable only; `--save-answers` exports non-secret answers). Interactive
walkthroughs and field lists live in the [Installation guide](../guide/install.md).

- **`crhs init`:** idempotently creates the `crhs` user, `/etc/crhs` (`0750`), `/var/lib/crhs`
  (`0700`), `crhs.toml` (`0640`), master key, migrated database, initial admin, and `crhs.service`
  (or consolidates under `CRHS_DATA_DIR` in containers with no system user/unit). Interrupted runs
  are safe to re-run.
- **`crha enroll`:** runs as root under the install lock (preventing races with upgrades or
  rollbacks) and requires the `crha` binary and its parent directories to be root-owned and
  non-writable by others. Pasted `privileged.toml` snippets are restricted strictly to `[[trust]]`
  tables. `crha register --config <file>` provides the low-level registration step underneath for
  manual layouts and tests.

### Shared setup and upgrade plan

`crha enroll` and `crha` self-upgrade share one planning engine operating on the node's **fixed
set** (`crha` binary, `crha.toml`, `privileged.toml`, `crha.service`, `crha-privileged.service`):

1. **Plan & self-test:** reads existing files, computes comment-preserving TOML edits (from enroll
   answers or version migrations), renders managed units, and validates the resulting configs with
   this version's strict parsers before modifying anything. Each TOML edit re-decodes before and
   after to verify only the intended change occurred.
2. **Back up & stop:** backs up the entire fixed set when files change, then stops `crha-privileged`
   and `crha` so neither runs against half-written state or continues writing the used list during
   replacement.
3. **Register (enroll only):** enrolls against the planned config before writing files (a refused
   token changes nothing). Comparing crhs's returned `node_id` against `<state_dir>/node_id`
   distinguishes re-enrollment of the same node from registering a new node (updating `node_id` in
   `privileged.toml` if present). If writing fails after registration, enroll keeps the new key
   registered and reports the backup path rather than rolling back to an invalidated key.
4. **Write & activate:** writes changed files atomically (binary last), removes obsolete managed
   units (preserving hand-written ones), reloads systemd, and starts `crha-privileged` before
   `crha`. No-op reruns touch nothing.

### Generated units

Managed units in `/etc/systemd/system/` carry `X-CRH-Managed=1` and `X-CRH-Meta` JSON metadata
(version, mode, config path). Upgrades overwrite managed units freely; administrator customizations
belong in `systemctl edit` drop-ins, which survive upgrades intact.

## crhs self-upgrade

`crhs` does not replace its own binaries in-place: `crhs.service` runs unprivileged under
`ProtectSystem=strict` with `/opt/crhs` root-owned, and database migrations are forward-only. Instead:

- `GET /api/system/update-check` (administrators) performs a read-only GitHub Releases lookup (cached
  in memory for 6 hours, single-flight, skipped for non-release builds or when
  `[crha_release] download = false`) and returns the latest version along with non-sensitive runtime
  context (`arch`, `databaseDriver`, `inContainer`).
- When a newer release is available, the WebUI sidebar surfaces an update popover with a **Plan
  upgrade** button that opens a new session (using the user's default model and rule preset,
  downgrading `yolo` to `auto_review`) seeded with an English upgrade-planning prompt (replied to in
  the user's browser language). Actual inspection, backup confirmation, checksum verification, and
  detached restart proceed under CRH's normal node-trust and approval controls.

## crha self-upgrade

crhs upgrades eligible crha nodes to crhs's own release version by fetching, verifying, and pushing
the release binary as a privileged `node.upgrade` task. crhs always upgrades first and supports
older protocol majors via [upgrade-only connections](protocol.md#upgrade-only-connections). Upgrades
are strictly forward-only (never downgrades) because configuration migrations only move forward.

### Who can self-upgrade

Nodes advertise `self_upgrade` (`available`, open-name `reasons`, and `arch`) in `facts`; crhs never
guesses from `platform`:

| Reason | Meaning |
|---|---|
| `package_managed` | Built with `pkgmanaged` tag for OS package managers |
| `not_systemd` | Unprivileged crha is not running inside a systemd `.service` cgroup |
| `unmanaged_unit` | Active `crha.service` (or `crha-privileged.service` in `forward` mode) lacks `X-CRH-Managed=1` |
| `unit_mismatch` | Managed units do not point to the running binary |
| `no_privilege` | `reject` mode, or `ignore` mode running non-root (an `ignore` node with a `User=root` drop-in is eligible) |
| `privileged_not_root` | `forward` privileged daemon does not run as root |
| `privileged_unavailable` | `forward` daemon unreachable or version-mismatched |

Eligibility never bypasses node trust: `node.upgrade` still requires authorization under the
`upgrade` method ([Methods and targets](privilege.md#methods-and-targets)).

### Fetching the release

Configured via `[crha_release]` in `crhs.toml`
([crhs configuration](../guide/reference/crhs-config.md#crha_release)). Only release-version crhs
builds perform self-upgrades.

- **Direct release assets:** downloads `crha-<v>-linux-<arch>.tar.gz`, `SHA256SUMS`, and
  `SHA256SUMS.sigstore.json` straight from `<url>/releases/download/v<v>/` into
  `<data>/crha-releases/<v>/` (older version directories are pruned at startup; with
  `download = false`, operators place the same files manually). Downloads run single-flight per
  version/arch with size limits and a 30-second stall timeout.
- **Verification on every use** (no persisted "verified" flag):
  - With `verify = true` (requires `github.com` URL and network access to refresh Sigstore's TUF
    trusted root): verifies the Sigstore bundle over `SHA256SUMS` against exact certificate identity
    `https://github.com/<owner>/<repo>/.github/workflows/release.yml@refs/tags/v<v>` and GitHub
    Actions OIDC issuer, then verifies both the archive SHA-256 and the extracted binary's SHA-256
    entry in `SHA256SUMS`.
  - With `verify = false`: skips signature checks while still checking archive/binary hashes if
    `SHA256SUMS` is present.
  - **Failure handling:** definite verification/integrity failures delete condemned files and retry
    downloading at most twice (unless `download = false`); transient network/TUF failures leave
    cached files intact and abort.

### The upgrade task

Administrators trigger upgrades via `POST /api/nodes/upgrade` (supporting `dryRun` to preview
eligible vs. skipped nodes). crhs fetches and verifies all needed architectures before creating any
tasks so a bad release starts nothing, skips architectures missing an archive, and creates one
privileged `node.upgrade` task group per architecture (each node's `spec` binds version, arch, size,
and binary SHA-256, verifiable with `crhu sign --content`). Nodes without `node.upgrade` in
`hello.taskKinds` fail locally with `unsupported_kind`.

### On the node

The old binary only receives and hands off the new binary; the new binary performs all migration,
installation, readiness checks, and rollback logic directly via `systemd-run`, `systemctl`, and
`journalctl` (never a shell):

1. **Receive (old binary):** transfers the binary over the file-plane data connection (relayed via
   `crh-priv` in `forward` mode) into a root-only `0700` backup directory under
   `/var/lib/crha-upgrade/backups/task-<id>/` (never passing through unprivileged-writable
   directories or symlinks), validating arch, size cap (128 MiB), SHA-256, and strict forward
   release version before accepting.
2. **Hand over (old binary):** launches the new binary in a transient systemd unit outside crha's
   cgroups (`crha-upgrade-<task_id>`) and finishes the `node.upgrade` task. Once crhs sends
   `task.exit.ack`, old crha logs the frozen cross-version hand-over line
   (`crha upgrade handed over: crhs confirmed task <id>`,
   [Compatibility across majors](protocol.md#compatibility-across-majors)).
3. **Plan (new binary):** acquires `/var/lib/crha-upgrade/install.lock`, rejects downgrades or
   upgrades while an earlier upgrade is **interrupted**, reads `X-CRH-Meta`/`ExecStart` from
   `crha.service`, and builds/self-tests the migration plan. Failures here leave the node untouched.
4. **Wait for hand-over:** watches journald (up to 60 s, checking current boot history) for old
   crha's hand-over line matching the task ID; aborts cleanly with nothing changed if crhs never
   acknowledged.
5. **Stop:** stops `crha` and `crha-privileged` so no running process mutates state during
   replacement.
6. **Install:** ensures users/directories exist, writes the fixed-set backup and manifest to
   `upgrade.jsonl` (aborting if the log cannot record the manifest), writes changed files atomically
   (binary last), reloads systemd, and enables units.
7. **Activate:** starts `crha-privileged` then `crha`, watching journald up to 120 seconds for the
   new version's readiness line (logged only after completing a crhs handshake and verifying its
   privileged mode).
8. **Automatic rollback:** if any post-stop step fails or readiness times out, restores the fixed set
   from the backup manifest, reloads systemd, and restarts services (running to completion even if
   signaled; leaving the upgrade marked **interrupted** if restoration itself fails).

### Configuration migrations

New crha versions keep strict config parsers that reject unknown keys. Upgrades run forward-only
versioned migrations (using verified comment-preserving TOML edits, logged to `upgrade.jsonl`) to
transform older `crha.toml`/`privileged.toml` files before self-testing. No migrations exist at the
`v0.4.0-rc.1` baseline ([Compatibility](compatibility.md#configuration)); future releases append
migrations keyed by the first version requiring them.

### Upgrade log and rollback

The installer and manual rollback maintain `/var/lib/crha-upgrade/upgrade.jsonl` (root-owned,
`0644`, written only under `install.lock`, capped at 128 lines while always retaining lines for
kept backups). crha exposes its path in `facts.upgrade_log_path` so crhs can inspect failures via
`file.read`.

- **Interrupted upgrades:** the latest upgrade that created a backup without recording a final
  outcome (`activated`, `rolled_back`, `failed`); blocks further upgrades until resolved by manual
  rollback.
- **Node commands:** `crha upgrade status` prints the latest outcome and log; `sudo crha upgrade
  rollback` restores an interrupted upgrade first, otherwise the latest `activated` upgrade matching
  the running `X-CRH-Meta` version, verifying file hashes against the manifest before restoring
  (`--force` overrides post-upgrade edits).

### Backups and atomic writes

Every upgrade (keeping the last 2) and modifying enrollment (keeping the last 5) backs up the
complete **fixed set** with a manifest of paths, owners, modes, and post-change SHA-256 hashes under
`/var/lib/crha-upgrade/backups/` (`0700`). Node identity keys, `node_id`, privileged used lists,
audit logs, and task output files are deliberately excluded (preventing key duplication or replay
after restore).

All files written during setup, enrollment, and upgrade use exclusive temporary files, `fsync`,
atomic `rename`, and directory `fsync`, never following symlinks.
