# CRH v2 upgrade plan

**Status:** Draft. Not yet implemented. 

CRH v2 replaces Noise with post-quantum mutual TLS inside WebSocket, upgrades protocol
digests and server authorization signatures, and gives the `crha` account a separate home
directory. Upgrade `crhs` first. During the transition, it serves `crh.2` and the `crh.1`
upgrade path. Each node switches identity through an explicit activation command. The
`crha` v1-to-v2 upgrade is forward-only.

## Protocol and cryptography

The WebSocket subprotocol selects the CRH major. `crh.2` defines the cryptographic policy
for v2 and keeps the existing additive minor-version semantics. There is no separate
cryptographic version field.

| Area | CRH v2 policy |
| --- | --- |
| Transport | Run TLS 1.3 with mutual authentication over the WebSocket binary stream for control, file-transfer, and PTY connections. The outer WebSocket endpoint, TLS termination, and proxy deployment follow the existing setup. |
| Key exchange and authentication | Require ML-KEM-1024 for key exchange and ML-DSA-87 for both peers' certificate authentication, including the certificate chain. |
| TLS cipher suites | Allow `TLS_AES_256_GCM_SHA384` and `TLS_CHACHA20_POLY1305_SHA256`. TLS selects a suite from this list. The project does not require CNSA conformance. |
| CRH digests | Replace SHA-256 with SHA-384 where CRH defines the digest, including task spec and authorization digests, trust summaries, and ordinary file-transfer integrity checks. The wire schema and validators use the 48-byte digest size. TLS retains the hash specified by the chosen cipher suite. |
| Server authorization signatures | Replace `crhs` SSHSIG for authorizations and cosign tickets with the fixed ML-DSA-87 and ECDSA P-384 composite signature from RFC 10073. Both components must verify. This signature path has no algorithm negotiation. |

Use the signature scheme's specified encoding and internal hashes. The release pipeline
and release verification, including release SHA-256 digests, remain outside this change,
as do user-provided SSH signatures and WebAuthn credential algorithms.
Install the new `crhs` authorization public key through the existing privileged trust
configuration workflow. Transport identity and authorization signing use separate keys.
[RFC 10073](https://www.rfc-editor.org/rfc/rfc10073.html) · [Privilege](../design/privilege.md)

The inner TLS stream carries length-delimited CRH frames with bounded message and frame
sizes. Authenticate the node and identify the channel inside TLS before associating file
transfers or PTY streams with a control connection. The outer WebSocket path can still
route the connection to the appropriate handler. [Protocol](../design/protocol.md)

## Node directories

```text
/etc/crha/
├── crha.toml
└── privileged.toml

/var/lib/crha/
├── home/
├── identity/
├── privileged/
└── upgrade/
    ├── upgrade.jsonl
    └── backups/
        └── v1-state/
```

The `crha` account owns `home/`, which becomes its system account home and the HOME used
by the service and workloads running as that account. Root owns `/var/lib/crha/` and
controls its directory entries. `identity/` holds the locally generated client private
key, client certificate and trusted v2 CA. Give `crha` only the access it needs to use
its identity. `privileged/` and `upgrade/` remain under root control.

Keep administrator-edited TOML files under `/etc/crha/`. Update the paths that change in
place and keep their existing ownership and access rules. Fresh installations use the
v2 layout directly. [Distribution and setup](../design/distribution.md) ·
[FHS `/etc`](https://specifications.freedesktop.org/fhs/latest/etc.html) ·
[FHS `/var/lib`](https://specifications.freedesktop.org/fhs/latest/varLib.html)

## Forward upgrade and identity activation

1. **Start the v2 server.** Prepare the v2 CA and server certificate. Keep the v1 Noise
   identity and the v1 upgrade-only path available on `crhs` for nodes still on v1. The old
   `crha` receives and verifies the new binary and hands off to it through the existing
   upgrade entry point. The v2 installer records the migration in its own `upgrade.jsonl`.
   Preserve the v1 upgrade log as it stands at handoff. [Node self-upgrade](../design/distribution.md#on-the-node)
2. **Prepare the new node identity.** The v2 upgrader uses the installed v1 Noise identity
   and pinned server key to authenticate to the migration endpoint. It generates a new
   ML-DSA-87 private key locally and submits a signed certificate request. `crhs` verifies
   the request and binds the certificate to the node ID from the authenticated v1
   connection. `crhs` returns a pending v2 client certificate and the v2 CA certificate.
   The upgrader saves the credentials locally. Both peers keep their private keys on the
   machines where they were generated.
3. **Migrate local state.** Stage the old state outside the new `/var/lib/crha/` tree. Save
   the old `/var/lib/crha`, `/var/lib/crha-upgrade`, and `/var/lib/crha-privileged` trees as
   one special `v1-state/` backup under the v2 upgrade directory. Preserve the original
   v1 log in that archive. Move the account's home contents into `home/`, install the v2
   identity, migrate the privileged state, and update the account, unit and configuration
   paths. The archive contains old identity keys and privileged state and is readable only
   by root. The v2 upgrade log records completed steps so an interrupted install can resume.
4. **Commit the switch.** Once the new layout is ready, the upgrader establishes inner
   mTLS using the pending certificate and sends the explicit activation command. `crhs`
   activates the v2 identity and disables the node's v1 identity in one transaction. New
   v1 authentication attempts for that node fail. Established v1 connections follow
   their normal lifecycle. Repeating activation with the same v2 identity succeeds if
   the first response was lost.
5. **Finish the migration.** Once the archive is verified and activation is confirmed,
   remove the staged originals and obsolete v1 paths. The live `/var/lib/crha/` is the new
   v2 tree. The special archive is for records and diagnosis. Recovery resumes the v2
   upgrade from its recorded state. Before activation, the upgrader can still use v1 to
   retry the handoff. After activation, it uses v2. Other nodes continue upgrading over v1
   until `crhs` retires the transition path.

## Runtime and upgrade verification

Validate the release binaries on Linux amd64 and arm64 using the release Go toolchain and
bundled Node runtime. Go's TLS cipher preference can depend on AES acceleration.
The available PQC algorithms can also depend on the Go cryptographic module or OpenSSL
provider. Wait for the upstream Go 1.28 release for the ML-DSA certificate interoperability
fix. Go 1.28 omits `signature_algorithms_cert` by default. Go 1.27.4's handling of that
extension blocked the Node/OpenSSL handshake in local testing. With the extension omitted,
WSS carrying inner mTLS interoperated with ML-KEM-1024, ML-DSA-87 certificates, and
`TLS_AES_256_GCM_SHA384`. The bundled Linux amd64 Node also completed that handshake with
Go's AES hardware acceleration disabled.
[Go certificate algorithm extension fix](https://go.googlesource.com/go/+/a28ebaf5c59c5b52f03ae5ce31a1058be0cdf10e) ·
[Go cipher suite defaults](https://go.dev/src/crypto/tls/defaults.go)

Cover both allowed TLS cipher suites and reject a classical-only key exchange or invalid
certificate. Exercise the control, file and PTY streams, SHA-384 wire vectors, and composite
signatures in both implementations. Test interruption before activation, a lost activation
response, rejection of fresh v1 authentication after activation, and a second node still
upgrading over v1. Verify the home, identity and privileged directory permissions, and check
that the archived v1 log is unchanged while new migration entries appear in the v2 log.
