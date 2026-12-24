# Installing ClusterRightHand

crhs runs on the server host; crha runs on each node that is not reached over SSH.

## Prerequisites

| Requirement | For |
|---|---|
| glibc Linux, amd64 or arm64 | crhs and crha |
| Standard shared libraries required by Node (e.g. `libatomic1` on minimal systems) | crhs tar with Node (`install.sh` verifies startup before installing) |
| Node.js 24.7 or newer and npm | crhs tar without Node |
| SQLite (built in) or PostgreSQL 14+ | Database ([choosing](operations.md#sqlite-and-postgresql)) |
| A reverse proxy with TLS | Anything beyond a local test (crhs speaks plain HTTP; see [LAN deployment without a public domain](#lan-deployment-without-a-public-domain) for private networks) |
| Network from each node to crhs | crha nodes dial out to crhs, never the reverse |
| SSH from crhs to each SSH node and jump hosts | SSH nodes only |

### Sizing

- **crhs**: 1 vCPU and 1 GiB of RAM available to `crhs` is sufficient for typical single-user use with up
  to 64 nodes. `crhs` resource usage is driven primarily by active agent sessions, while idle nodes add
  minimal overhead.
- **crha**: Overhead is minimal—about 16 MiB RAM when idle, and about 25 MiB RAM with ~10% of 1 vCPU
  under heavy load.

## Verify a release

Verify `SHA256SUMS` (and optionally the container image) with Cosign before installing:

```sh
cosign verify-blob SHA256SUMS \
  --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp '^https://github.com/Kodecable/ClusterRightHand/.github/workflows/release.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum -c SHA256SUMS --ignore-missing
```

`SHA256SUMS` also includes each unpacked `crha-<version>-linux-<arch>/crha` binary hash used during
remote upgrades. Alternatively, verify build provenance with
`gh attestation verify <file> --repo Kodecable/ClusterRightHand`.

```sh
cosign verify ghcr.io/kodecable/crhs:<version> \
  --certificate-identity-regexp '^https://github.com/Kodecable/ClusterRightHand/.github/workflows/release.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

## Install crhs

### Tar with Node

```sh
sha256sum -c SHA256SUMS --ignore-missing
tar -xzf crhs-<version>-linux-<arch>.tar.gz
cd crhs-<version>-linux-<arch>
sudo ./install.sh
```

`install.sh` installs root-owned files under `/opt/crhs/versions/<version>`, updates `/opt/crhs/current`
and `/usr/local/bin/crhs`, and runs `crhs init` on a new host (on upgrades it only reminds you to
restart crhs).

### Container image

The image (`ghcr.io/kodecable/crhs:<version>`) runs as a non-root user and stores all state under
`/crhs-data` (`crhs.toml`, SQLite database if used, and the `0600` master key). `crhs` does not require a
fixed uid — either use a **named volume** or mount a **host directory** with `--user` matching its owner.

**With a named volume.** The container engine initializes an empty named volume with the image's non-root
owner and `0700` mode on `/crhs-data` (keep the image's default user without `--user`):

```sh
sudo podman run --rm -it -v crhs-data:/crhs-data ghcr.io/kodecable/crhs:<version> init
sudo podman run -d --name crhs -p 8080:8080 -v crhs-data:/crhs-data ghcr.io/kodecable/crhs:<version>
```

**With a host directory.** Give the directory `0700` permissions owned by the host user (your own user or
a dedicated system user) and pass `--user` with that user's `uid:gid`:

```sh
sudo install -d -o "$(id -u)" -g "$(id -g)" -m 0700 /srv/crhs
install -m 0600 /dev/null /srv/crhs/init.json
"${EDITOR:-vi}" /srv/crhs/init.json
sudo podman run -d --name crhs -p 8080:8080 \
  --user "$(id -u):$(id -g)" \
  -v /srv/crhs:/crhs-data ghcr.io/kodecable/crhs:<version>
```

The first start runs `crhs init` from `/crhs-data/init.json` when present (otherwise start with `-it` or
run `init` beforehand). For non-interactive container startup, `init.json` must answer every field
([Answers files](#answers-files)) and be mode `0600` when it contains secrets:

```json
{
  "version": 1,
  "listen": { "host": "0.0.0.0", "port": 8080 },
  "database": { "driver": "sqlite", "path": "/crhs-data/crhs.db" },
  "public_url": "https://crh.example.com",
  "admin": {
    "username": "admin",
    "display_name": "Admin",
    "password": "change-me"
  },
  "service": { "install": false }
}
```

Delete `init.json` after the first start: it holds the administrator's password.

Run management commands via `exec` or a one-off container matching the volume and `--user` flag:

```sh
sudo podman exec -it crhs /opt/crhs/entrypoint.sh user add alice --config /crhs-data/crhs.toml
# Named volume:
sudo podman run --rm -it -v crhs-data:/crhs-data ghcr.io/kodecable/crhs:<version> user add alice --config /crhs-data/crhs.toml
# Host directory:
sudo podman run --rm -it --user "$(id -u):$(id -g)" -v /srv/crhs:/crhs-data ghcr.io/kodecable/crhs:<version> user add alice --config /crhs-data/crhs.toml
```

### Tar without Node

```sh
sudo mkdir -p /opt/crhs
sudo tar -xzf crhs-<version>.tar.gz -C /opt/crhs
cd /opt/crhs/crhs-<version>
sudo npm ci --omit=dev
sudo node crhs.mjs init
```

Serve with `sudo -u crhs node crhs.mjs serve` or the systemd unit installed by `init`.

## crhs init

Run `crhs init` as root on a host install. It prompts for listen address/port (`127.0.0.1:8080`, or
`0.0.0.0:8080` in a container), database (SQLite at `/var/lib/crhs/crhs.db` or PostgreSQL URL), public
URL, initial administrator credentials, and whether to install and start `crhs.service`. After confirming
the summary, it creates the `crhs` user, `/etc/crhs`, `/var/lib/crhs`, `crhs.toml`, master key, database,
admin account, and service unit, skipping steps already completed.

### Answers files

`--answers <file>` supplies answers in a strict version-1 JSON object (any omitted field is prompted on a
terminal, or rejected non-interactively); `--save-answers <file>` writes answers without secrets. Files
containing secrets must be mode `0600`.

```json
{
  "version": 1,
  "listen": { "host": "127.0.0.1", "port": 8080 },
  "database": { "driver": "sqlite", "path": "/var/lib/crhs/crhs.db" },
  "public_url": "https://crh.example.com",
  "admin": {
    "username": "admin",
    "display_name": "Admin",
    "password": "change-me"
  },
  "service": { "install": true, "start": true }
}
```

For PostgreSQL, use `"database": { "driver": "postgres", "url": "postgres://crh:secret@db.example.com/crh" }`.
After initialization, back up the master key and database ([Backups and restore](operations.md#backups-and-restore))
and place crhs behind a TLS reverse proxy.

## Reverse proxy and TLS

crhs does not terminate TLS. Example nginx configuration:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name crh.example.com;
    ssl_certificate     /etc/letsencrypt/live/crh.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/crh.example.com/privkey.pem;

    client_max_body_size 96m;          # tasks may carry up to 64 MiB of input

    location ~ ^/(agent|guest) {       # crha and crhu guest connections (WebSocket)
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_buffering off;           # live session updates
        proxy_read_timeout 1h;
    }
}
```

- Configure the proxy to **overwrite** the header set in **System settings → General → Real client IP
  header** (here `X-Forwarded-For`).
- HTTPS with a hostname is required for Passkeys (matching **Passkeys → Relying party ID** and **Allowed
  origins**) and for the session cookie outside localhost (unless `listen.insecure_cookies` is enabled for
  a trusted LAN).
- Set **System settings → General → Public URL** so returned links use the external address.

### LAN deployment without a public domain

On a trusted private network or VPN tunnel without a public domain, importing a private CA onto every user
device is often impractical. The recommended layout keeps `crhs` on `127.0.0.1:8080` behind one reverse
proxy with two listeners:

- **HTTP** (for example port `80`) for the WebUI, API, MCP, and `crhu pty` guest connections.
- **Self-signed HTTPS** (for example port `8443`) for `crha` nodes. `crha` rejects non-loopback `http://`
  addresses, while a self-signed certificate with `tls_verify = "none"` remains safe because `crha`
  authenticates `crhs` via the pinned server key inside Noise ([Transport security](security.md#transport-security)).

Keeping both listeners behind the same proxy avoids exposing `crhs` directly and ensures the proxy
consistently overwrites **Real client IP header** (`X-Forwarded-For`) for all traffic.

1. Enable `insecure_cookies` in `/etc/crhs/crhs.toml` and restart `crhs` (otherwise browsers drop the
   `Secure` session cookie on non-localhost HTTP origins):

   ```toml
   [listen]
   host = "127.0.0.1"
   port = 8080
   insecure_cookies = true
   ```

2. Generate a self-signed certificate for the `crha` listener (for example on `/etc/nginx/crha-selfsigned.{crt,key}`):

   ```sh
   sudo openssl req -x509 -newkey ed25519 -nodes -days 3650 \
     -subj "/CN=crhs-agent" \
     -keyout /etc/nginx/crha-selfsigned.key \
     -out /etc/nginx/crha-selfsigned.crt
   ```

3. Configure nginx with an HTTP server for the WebUI and a separate self-signed HTTPS server for `crha`:

   ```nginx
   map $http_upgrade $connection_upgrade {
       default upgrade;
       ''      close;
   }

   # WebUI, API, MCP, WebUI terminals, and crhu guest terminals (HTTP on trusted LAN)
   server {
       listen 80;
       client_max_body_size 96m;

       location / {
           proxy_pass http://127.0.0.1:8080;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection $connection_upgrade;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $remote_addr;
           proxy_buffering off;
           proxy_read_timeout 1h;
           proxy_send_timeout 1h;
       }
   }

   # crha node connections (self-signed HTTPS; nodes use tls_verify = "none")
   server {
       listen 8443 ssl;
       ssl_certificate     /etc/nginx/crha-selfsigned.crt;
       ssl_certificate_key /etc/nginx/crha-selfsigned.key;
       client_max_body_size 96m;

       location ^~ /agent {
           proxy_pass http://127.0.0.1:8080;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection $connection_upgrade;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $remote_addr;
           proxy_read_timeout 1h;
           proxy_send_timeout 1h;
       }
   }
   ```

4. Set **System settings → General → Public URL** to the WebUI HTTP address (for example
   `http://192.168.1.10`) so WebUI links, chat notifications, MCP links, and `crhu pty` invite URLs work.
5. When enrolling a node with `crha enroll`, enter the self-signed HTTPS address (for example
   `https://192.168.1.10:8443`) instead of the HTTP `public_url`, and set `tls_verify = "none"` (answer
   **no** to checking the TLS certificate against system CAs).

**Security trade-offs**

- **WebUI and MCP traffic is plaintext on the LAN:** login passwords, session cookies, API tokens, session
  transcripts, and WebUI terminal input/output are not TLS-encrypted between the user's device and the
  reverse proxy. Use this setup only on a trusted private network or inside an encrypted tunnel (such as
  WireGuard or Tailscale), and never expose it to the public internet.
- **`crha` node traffic stays encrypted:** Noise authenticates `crhs` against its pinned key and encrypts
  every control, file-transfer, and PTY frame regardless of the self-signed outer certificate.

**Feature limitations**

- **Passkeys (WebAuthn) are unavailable:** browsers require HTTPS with a domain name for WebAuthn. Use
  `crhu sign` (SSH keys) or local `crha approve` windows to authorize privileged tasks.
- **`crhu pty` uses `ws://`:** invite URLs use the `crh+guest+insecure://` scheme and `crhu` prints a
  warning, while the inner Noise channel still encrypts and authenticates the terminal stream.

## Install crha

`crha` is installed from its release archive and upgraded remotely from crhs or with a new archive:

```sh
tar -xzf crha-<version>-linux-<arch>.tar.gz
cd crha-<version>-linux-<arch>
sudo ./install.sh
```

`install.sh` installs `/usr/local/bin/crha` and runs `crha enroll` on a new node (on upgrades it only
reminds you to restart `crha-privileged` and `crha`).

## Install crhu

`crhu` is the workstation utility for signing authorizations and sharing local guest terminals:

```sh
tar -xzf crhu-<version>-linux-<arch>.tar.gz
sudo install -m 0755 crhu-<version>-linux-<arch>/crhu /usr/local/bin/crhu
```

For signing, it delegates to local `ssh-keygen` and `ssh-agent` without storing key material. For guest
terminals, `crhu pty` shares an interactive local shell with a `crhs` session without enrolling your
workstation as a node. See the [command-line reference](reference/cli.md#crhu) for `pty`, `sign`,
`grant`, `register`, and key discovery flags.

## Enroll a node

1. In the WebUI, open **Nodes → New node** and copy the crhs address and one-time token.
2. On the node, run `sudo crha enroll` (using the installed `/usr/local/bin/crha`; binaries in
   user-writable paths are refused because the service units run as root). It prompts for the crhs
   address, token, TLS verification, privilege mode (`ignore` or `forward`), trust entries (pasted from
   **Signing credentials → Generate trust config**, ending with `.`), and starting services.
3. On re-runs, `crha enroll` defaults to existing settings, backs up modified files under
   `/var/lib/crha-upgrade/backups/enroll-<time>/`, stops/restarts services safely, and lets you either
   keep the existing enrollment or re-enroll with a **Re-enroll** token
   ([Rotating and revoking node keys](operations.md#rotating-and-revoking-node-keys)).
4. Approve the node below after comparing its key fingerprint.

For unattended enrollment, pass `--answers <file>` (mode `0600` when it contains a token; add `replace`
on an already-enrolled node, and `privileged.local_root` / `privileged.trust` for a new `forward` setup):

```json
{
  "version": 1,
  "server": "https://crh.example.com",
  "token": "…",
  "tls_verify": "system",
  "privileged": { "mode": "ignore" },
  "service": { "start": true }
}
```

For manual layouts, see `crha register` in the [CLI reference](reference/cli.md#crha).

## Approve a node

Pending nodes appear under **Nodes**. Compare the hostname and key fingerprint shown in the WebUI with
`crha status --config /etc/crha/crha.toml` on the node, then choose **Approve** (**Reject** deletes the
node so it must enroll again).

## Let an agent enroll a host

The recommended way to let an agent set up and enroll a new host is a **`crhu` guest terminal** (your
workstation stays unenrolled, and you enter any SSH passwords, passphrases, or 2FA prompts locally):

1. Start an administrator session (with `crhs-api` enabled) and open a **Guest terminal** from the
   session's right-hand sidebar (or ask the agent to call `pty_open(guest: true)` once **Public URL** is
   configured).
2. On your workstation, run the shown one-time command and confirm the prompt:

   ```sh
   crhu pty '<invite-url>'
   ```

3. Inside the attached local shell, SSH into the target host yourself (for example `ssh you@new-host`),
   then ask the agent to enroll it.
4. The agent requests a one-hour, single-use enrollment token through `crhs-api` (you approve the request),
   installs `crha` on the target host through the shared terminal, writes a root-only `0600` answers file
   (using the schema above), runs `sudo crha enroll --answers /root/crha-enroll.json && sudo rm /root/crha-enroll.json`,
   and reports `crha status` output.
5. Compare the key fingerprint in **Nodes** and click **Approve** (agents cannot approve nodes or issue
   Re-enroll tokens). Close the guest terminal (or press `^]`) when finished.

Alternatively, an agent can enroll a host over a temporary [SSH node](#add-an-ssh-node) (delete it
afterwards) or via SSH from an already-enrolled node.

## Privileged tasks

`crha enroll` configures `ignore` or `forward`; `native` and `reject` are configured via `[privileged]`
in [`crha.toml`](reference/crha-config.md#privileged) ([choosing a mode](security.md#choosing-a-privilege-mode)).

- To switch an enrolled `ignore` node to `forward` for the first time, re-enroll it with a **Re-enroll**
  token and choose `forward` so `crha enroll` writes `/etc/crha/privileged.toml` and
  `crha-privileged.service` (if `privileged.toml` already exists, re-enrolling is not required).
- To edit trust entries later, update `/etc/crha/privileged.toml` and run
  `sudo systemctl reload crha-privileged`.
- Generate `[[trust]]` snippets on **Signing credentials**; see the
  [`privileged.toml` reference](reference/privileged-config.md).

## Add an SSH node

1. Create credentials on **SSH credentials** and install their public keys in each hop's
   `authorized_keys`.
2. Open **Nodes → New SSH node**, enter the hop route (jump hosts first, target last), select each hop's
   credential, and verify each hop's host key fingerprint (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`).
3. Click **Test connection** and save. Use **Edit route** (or **Re-probe** after a host reinstall) to
   update hops later.

The target account needs a POSIX login shell and SFTP; SSH nodes cannot run privileged tasks.

## Configure a model provider

Open **Models** (administrators) and choose **New provider**: pick a built-in provider with an API key,
or add a custom provider (base URL, API key, and model list). Model presets on the same page are optional.

## Run as a service

`crhs init` and `crha enroll` write managed systemd units (`crhs.service`, `crha.service`, and
`crha-privileged.service` in `forward` mode). Do not edit them directly; use drop-ins:

```sh
sudo systemctl edit crhs          # or crha, crha-privileged
```

Restart a service after changing its unit, or use `systemctl reload` for reloadable crha configuration
([Reloading configuration](operations.md#reloading-configuration)). Re-running `crha enroll` while
keeping the existing enrollment regenerates managed units.

## Outbound proxy

crhs and crha read `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` (or their lower-case forms) at startup;
`HTTP_PROXY` applies to `http://` targets and `HTTPS_PROXY` to `https://` and `wss://` targets. When both
cases are set, `crhs` gives lower-case precedence (matching Node.js) while `crha` gives upper-case
precedence (Go's `http.ProxyFromEnvironment`), so avoid mixing both forms. Set them in a systemd drop-in
(`Environment=HTTPS_PROXY=...`) or container `-e` flags, then restart. crhs logs the effective proxy
settings (with credentials redacted) at startup and refuses invalid proxy URLs.

- **Proxied**: outbound model provider and catalogue requests, `crha` release/Sigstore downloads, MCP
  extensions, Telegram/Satori channels, WebDAV library storage, and `crha` → `crhs` connections (proxy
  must allow HTTP `CONNECT` for WebSockets).
- **Not proxied**: SOCKS/PAC proxies (only `http://`/`https://` proxy URLs are supported), inbound
  traffic, SSH node connections, and AWS Bedrock external credential-chain lookups (use static/bearer
  credentials if those must stay local).
- Add internal destinations (local model gateways, WebDAV, local Satori gateways, or crhs itself for
  `crha`) to `NO_PROXY`.

## Building from source

See [Distribution and setup](../design/distribution.md) for development builds (`pnpm build:crhs`,
`pnpm package`, `pnpm package:oci`) and release packaging.

## Troubleshooting the installation

| Symptom | Cause |
|---|---|
| `ENOENT` for `crhs.toml` | Wrong path; pass `--config`. |
| `install.sh: the bundled Node cannot start on this system` | Missing system library (e.g. `libatomic1`). |
| Container exits with `crhs.toml is missing` | First start found neither `/crhs-data/init.json` nor a terminal. Provide `init.json` or run with `-it`. |
| `missing answers for …` | Non-interactive `--answers` file omits required fields. |
| `contains a secret and must not be accessible by group or others` | `chmod 600` the answers file. |
| `the master key file does not belong to this database` | Key file and database come from different installations. |
| WebUI returns 404 | `web_root` points elsewhere; packaged crhs serves the bundled WebUI by default. |
| `npm ci` fails on `re2` | Install a C++ toolchain or set `RE2_DOWNLOAD_MIRROR`. |
| crha reports missing `identity.key` | Node is not enrolled, or `state_dir` is wrong. |
| `protocol_major mismatch` / `crhs does not serve protocol major` | Incompatible crhs/crha versions; upgrade crhs first, or upgrade out-of-window nodes manually. |
| PostgreSQL permission errors | The role must own the database and be able to create tables. |
