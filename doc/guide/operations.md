# Operations

Installation is covered in [Install](install.md).

## Service management

A deployment runs one `crhs` process per database (running multiple `crhs` processes on one database is
unsupported) and, on each `crha` node, `crha run` plus `crha privileged run` in `forward` mode.

| Process | Stop | Reload |
|---|---|---|
| crhs | `SIGTERM` (drains in-flight work up to 10 s) | None; restart it |
| `crha run` | `SIGTERM` | `SIGHUP` re-reads `crha.toml` |
| `crha privileged run` | `SIGTERM` | `SIGHUP` re-reads `privileged.toml` |

Do not send `SIGHUP` to `crhs`; it terminates the process.

## Reloading configuration

Each process reloads only its own file; invalid configs are rejected while keeping the previous
configuration active:

- `sudo systemctl reload crha`: applies `server`, `tls_verify`, and `notes` immediately (other keys
  require restart).
- `sudo systemctl reload crha-privileged`: applies trust entries, `aliases`, guard rules, and
  `clock_skew` and pushes the updated trust summary to `crhs` (socket/state/log paths require restart).

Editing `privileged.toml` through CRH is a privileged task requiring an existing trusted signer.

## Upgrades

Upgrade `crhs` first, then `crha` nodes. Nodes on a different minor version remain compatible; nodes on an
unsupported protocol major are rejected and must be upgraded manually. Back up the database and key
export first ([Backups and restore](#backups-and-restore)): database migrations run automatically at
startup and are not reversible.

- **crhs (tar with Node)**: unpack the new release and run `sudo ./install.sh` (installs under
  `/opt/crhs/versions/<version>` and updates `/opt/crhs/current`), then `sudo systemctl restart crhs`.
  Rollback requires restoring both the previous symlink and the pre-upgrade database backup.
- **crhs (container)**: pull the new image and recreate the container with the same volume (and the same
  `--user` flag for a host directory):

  ```sh
  sudo podman pull ghcr.io/kodecable/crhs:<version>
  sudo podman rm -f crhs
  # Named volume:
  sudo podman run -d --name crhs -p 8080:8080 -v crhs-data:/crhs-data ghcr.io/kodecable/crhs:<version>
  # Or host directory:
  sudo podman run -d --name crhs -p 8080:8080 --user "$(id -u):$(id -g)" -v /srv/crhs:/crhs-data ghcr.io/kodecable/crhs:<version>
  ```

- **crhs (tar without Node)**: replace the bundle directory, run `sudo npm ci --omit=dev`, and restart
  `crhs`.
- **crhs (planned from the WebUI)**: administrators can click the update indicator beside the version in
  the sidebar to open an upgrade-planning session. When assisting with a `crhs` upgrade from a CRH
  session:
  1. Perform read-only inspection first (host, deployment method, database driver, and release checksums in
     `SHA256SUMS`; verify `SHA256SUMS.sigstore.json` with `cosign` when available).
  2. Ask the operator whether to back up the database, master key, and configuration (or take a snapshot)
     before making any changes.
  3. Complete downloading, verification, extraction, and any requested backup while `crhs` is still
     running. Because restarting `crhs` interrupts the active session, trigger the final switch and
     restart detached from `crhs` (for example via `systemd-run --on-active=2s`), and inform the operator
     that the WebUI will briefly disconnect.
  4. After `crhs` comes back online, verify the new version and health, then offer to upgrade online
     `crha` nodes.
- **crha (from crhs)**: use **Upgrade crha** on a node or node group page. `crhs` previews eligible and
  skipped nodes plus running-task impact, fetches and verifies the matching `crha` release, and starts
  one privileged task group per architecture (compare the binary hash against
  `crha-<version>-linux-<arch>/crha` in `SHA256SUMS`, e.g. with `crhu sign --spec … --content …`). Each
  node migrates configuration if needed, backs up and regenerates managed units, restarts, and rolls back
  automatically if it does not reconnect within two minutes
  ([crha self-upgrade](../design/distribution.md#crha-self-upgrade)).
  - Eligible nodes must be enrolled with `crha enroll`, run under systemd, and have root privilege
    (for `ignore` mode, add a systemd drop-in running `crha` as root).
  - Offline environments: set `[crha_release] verify = false` and stage release archives under
    `crha-releases/<version>/` ([crha_release](reference/crhs-config.md#crha_release)).
  - Inspect or manually undo an upgrade on the node with `crha upgrade status` and
    `sudo crha upgrade rollback [--force]` ([CLI reference](reference/cli.md#crha)).
- **crha (manual archive)**: run the new archive's `sudo ./install.sh`, then restart `crha-privileged`
  followed by `crha`. (If running via a CRH task, delay the restart with `systemd-run --on-active=2s` so
  the task finishes reporting first.)

**Effect on running work**: restarting `crhs` lets `crha` tasks continue (SSH tasks become `unknown`);
restarting `crha` makes running tasks on that node `unknown` and closes active PTYs.

### Skipping `needrestart` while tasks or PTYs are running

On Debian/Ubuntu nodes using `needrestart`, an APT upgrade of shared libraries can restart `crha` or
`crha-privileged` while tasks or interactive PTYs are active (including an `apt upgrade` run from CRH
itself). Because `crha.service` reports running tasks and PTYs (both ordinary and privileged) in its
systemd `StatusText` (`<state>, <n> task(s) received, <n> task(s) running, <n> pty(s) running.`), a
drop-in under `/etc/needrestart/conf.d/` can skip restarting both units while work is in flight:

```perl
# /etc/needrestart/conf.d/crha.conf
my $status = qx(systemctl show -p StatusText --value crha.service 2>/dev/null);
if ($? == 0 && $status =~ /\b[1-9]\d* (?:task|pty)\(s\) running\b/) {
    $nrconf{override_rc}{qr(^crha(?:-privileged)?\.service$)} = 0;
}
```

This guard is **best-effort**: `needrestart` evaluates `/etc/needrestart/conf.d/` once at startup, so
there is a race window if a new task or PTY starts between config loading and the actual restart. It
only governs `needrestart`; upgrading the `crha` `.deb`/`.rpm` package itself still runs
`systemctl try-restart crha-privileged.service crha.service` from the package post-install script.

## Backups and restore

Back up the **database**, **`master_key_file`** (and an offline **`crhs keys export`**), and **library
object storage** (`library/` or the configured WebDAV collection) together — secrets in the database
cannot be decrypted without the matching master key, and library objects are indexed by the database.

- **SQLite**: stop `crhs` and copy the DB with `-wal`/`-shm`, or use online backup:
  ```sh
  sqlite3 /var/lib/crhs/crhs.db ".backup '/backup/crhs-$(date +%F).db'"
  ```
- **PostgreSQL**:
  ```sh
  pg_dump --format=custom --no-owner --file /backup/crhs-$(date +%F).dump "$DATABASE_URL"
  ```
- **Key export** (run once after initial start; store offline separately from DB backups):
  ```sh
  sudo -u crhs crhs keys export --out /var/lib/crhs/crhs-keys.age --config /etc/crhs/crhs.toml
  ```

**Restore**:
1. Stop `crhs` and restore the database (and library objects).
2. Restore `master_key_file` (mode `0600`, owned by `crhs`) or recreate it from the export (`keys import`
   verifies the export belongs to the restored database and refuses to overwrite an existing key file):
   ```sh
   sudo -u crhs crhs keys import /var/lib/crhs/restore.age --config /etc/crhs/crhs.toml
   ```
3. Start `crhs`, sign in, and verify that nodes reconnect and recent data is present. (Starting from an
   empty database generates fresh keys, requiring all nodes to re-enroll and update `privileged.toml`.)

Test a restore on a spare host before you need one.

## Logs

`crhs` logs to stdout/stderr and `crha` logs to stderr (`journalctl -u crhs`, `crha`, `crha-privileged`).
- `crhs` logs startup details, warnings, and errors (user/agent activity is in the WebUI **Audit** log).
- `crha` logs connections, reloads, errors, and (in `native` mode) relayed privileged task records.
- In `forward` mode, `crha-privileged` writes every accepted and refused privileged task to the
  JSON-lines `log` file in `privileged.toml` (not rotated automatically; use `logrotate` with
  `copytruncate`) and mirrors a summary to stderr/journald.

For quick deployment debugging, administrators can also open **System settings → Server logs** in the
WebUI, which displays an in-memory 1024-line buffer of `crhs` application logs and HTTP access logs
(cleared on restart; HTTP access logs are buffered in memory only and not written to stdout). This viewer
does not replace external logging infrastructure: collect process logs via journald or a log shipper, and
handle persistent HTTP request logging at the reverse proxy (such as nginx).

## Retention and cleanup

Retention windows for finished tasks, audit events, and agent tool records are configured in
[**System settings**](reference/crhs-config.md#system-settings). Session conversations are never deleted
by retention. On nodes, `crha` prunes completed task output files according to `[output]` in
[`crha.toml`](reference/crha-config.md#output).

## Rotating and revoking node keys

- **Revoke a node**: use **Delete node** in the WebUI. Its key stops authenticating immediately, waiting
  tasks fail, running tasks become `unknown`, and pending re-enrollment tokens are invalidated.
- **Replace a node's key**: choose **Re-enroll** on the node page, run `sudo crha enroll` on the node
  (choosing to re-enroll with a new key; or `crha register --replace` for manual layouts), and approve
  the new fingerprint after verifying with `crha status`. The node keeps its id, groups, grants, and
  `privileged.toml` identity. (Enrolling with a **New node** token creates a separate node record instead.)
- **crhs identity key**: cannot be rotated online because nodes pin it; recovery from compromise requires
  rebuilding and re-enrolling nodes with Re-enroll tokens.
- **crhs authorization signing key**: rotates online via **System settings → Authorization signing
  keys**. Add a new key, distribute its public key to each node's `privileged.toml` and reload, then
  delete the old key once no node trusts it. Deleting a compromised key stops `crhs` from using it
  immediately, though nodes must also remove it from `privileged.toml`.

## Clock synchronization

Run NTP (`chrony` or `systemd-timesyncd`) on `crhs` and every node. A **clock** warning means the node's
clock differed from `crhs` by more than **Clock warning threshold** when it connected (fix the clock and
restart `crha` to re-measure). Do not widen `clock_skew` in `privileged.toml` to mask clock drift
([Clocks](security.md#clocks)).

## SQLite and PostgreSQL

Choose before installing; there is no migration path between the two.

| | SQLite | PostgreSQL |
|---|---|---|
| Best for | Single host, small team, trials | Team deployments, long histories |
| Setup | One file path | Server, role, and database (14+) |
| Durability | Power loss can drop recent transactions | Full |
| Session search | Titles only | Titles and message text |
| Backup | Stop and copy, or `sqlite3 .backup` | `pg_dump` |

## Troubleshooting

### A node is offline

Tasks for an offline `crha` node wait up to 30 s and fail with `node_offline`. Check:
1. `systemctl status crha` and `journalctl -u crha` for rejection or connection errors.
2. `crha status --config /etc/crha/crha.toml` for server URL and key fingerprint.
3. The node page in the WebUI (pending approval or trust warning).
4. Reverse proxy WebSocket upgrade forwarding on `/agent`.

For SSH nodes, run **Test connection** on the node page.

### Login is rate-limited or the captcha fails

- **Too many failed attempts**: 10 failures per address in 15 minutes (resets after 15 min or restart).
- **Captcha failure**: challenge expired (2 min) or client IP changed; behind a reverse proxy, configure
  **Real client IP header** and ensure the proxy overwrites it.
- **Server busy (password hashing)**: retry or raise **Argon2 concurrency** in System settings.
- **Redirected back to sign-in**: outside localhost, the WebUI must be served over HTTPS for the session
  cookie to stick.

### A task waits for an authorization

Sign it on the task or Approvals page with a Passkey or `crhu sign`, or open a temporary local window on
the node (`sudo crha approve --for 30m`, closed with `sudo crha lock`; see
[Local approval window](security.md#local-approval-window)). Signature waits expire after 24 hours. If
rejected immediately, inspect the node's **Trust** panel (common causes: missing group UUID in `aliases`,
or `crha-privileged` not running).

### A task ended as unknown

`crhs` lost track of an in-flight task (connection drop, `crha` restart, or unconfirmed dispatch). Check
the node before re-running; CRH never retries automatically.

### A node stays pending

Pending nodes receive no tasks until an administrator verifies the fingerprint against `crha status` and
approves it in **Nodes**.
