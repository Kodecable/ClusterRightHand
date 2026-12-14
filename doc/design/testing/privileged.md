# Privileged system tests

`server/test/system/privileged` is the only layer that exercises privileged execution against a real
operating system. Each node is a Podman container running real `crha privileged run` (as root), real
`crha run` (as an unprivileged user), real `sudo` and `doas`, and `sshd` for SSH tests, paired with
an in-process crhs. The suite runs only with `CRH_TEST_PODMAN=1` (executed in CI's `system` job) and
is worth running before releases touching privilege, the Go client, or the protocol.

The container image omits the Go toolchain: the host builds a static `crha` and mounts it into the
container, rebuilding the image automatically when its definition changes. Node state stays inside
the container so privileged daemon restarts retain the used list as on a real host.

## Coverage

- `native` with `sudo` and `doas` (cancellation, timeouts, refused escalation).
- `ignore` and `reject` modes.
- Task environment: identity, fixed `PATH`, discovered shell.
- `forward` with crhs-signed authorizations, user-only trust via `crhu sign`, and `require-cosign`
  tickets on both one-shot and reusable authorizations.
- Local approval window: opening releases a crhs-denied task, `crha lock` and daemon restart close
  it, and `max_window` caps duration.
- One-shot replay protection and persistent used list.
- Guard rules blocking symlinks, unnormalized paths, shell commands behind prefix rules, and
  disallowed environment variables.
- Trust digest changes, authorization syncs, and unavailable privileged mode.
- SSH nodes ignoring the privileged flag.
- Single-signature task groups, partial refusal retries, and local-window waits.

Two failure paths are provoked deliberately: an authorization expiring in flight (testing fallback)
and a group member configured with a wrong node ID (testing partial refusal).

## Self-upgrade under systemd

`server/test/system/upgrade` tests `crha` self-upgrade against real systemd inside rootless Podman
containers (`--systemd=always`) enrolled via `crha enroll`. The host builds two distinct release
versions of `crha` and serves the target archive from crhs's local release cache (downloads and
verification disabled), covering:

- Upgrading a `forward` node through `POST /api/nodes/upgrade`, rolling back via `crha upgrade
  rollback`, and refusing a redundant second rollback.
- Upgrading a `native` node.
- Automatic installer rollback when the target build fails to log readiness within a shortened test
  timeout.
- Upgrading an `ignore` node with a `User=root` systemd drop-in (preserving the drop-in), and
  skipping a default non-root `ignore` node with `no_privilege`.

Runs under `CRH_TEST_PODMAN=1` in the same CI `system` job.

## Limits

- Linux and rootless Podman only.
- WebAuthn uses a software authenticator (no real hardware keys or platform authenticators).
- `crhu sign` and `crhu grant` use plain Ed25519 keys (no encrypted keys, SSH agent, or FIDO keys).
- `run0` is not tested.
