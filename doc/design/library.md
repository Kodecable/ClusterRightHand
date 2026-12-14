# Libraries and file transfer

A library is a file store on `crhs` owned by a user or user group. The file plane transfers whole files
(and recursive directories into a library) between libraries and nodes through `crhs`. Chat attachments,
image inspection, and skills build on both.

Design boundaries:
- **Whole-file immutable objects, random reads**: writes create a new object and atomically swap metadata
  (no in-place append or transfer resume); reads can start at any byte offset.
- **crhs relays**: nodes never talk directly to the library backend or to other nodes
  ([Extension points](#extension-points)).
- **Trusted backend**: `crhs` owns the store exclusively; contents are not encrypted at rest or checked
  for external tampering.

## Libraries

| Library | Reference | Access |
|---|---|---|
| Personal | `user:<username>` | Owner and administrators |
| Group | `user_group:<group>` | Group members (read/write) and administrators |

- Libraries are created with their user/group. Disabled users keep their libraries; user groups can be
  deleted only when their library is empty (deleted in the same transaction).
- References always name the owner explicitly (no bare `me`, avoiding ambiguity in shared sessions).
- Agent library tools (`read_file`, `list_dir`, `stat`, `copy_file`, `view_image`) are scoped to the
  session owner's personal and group libraries even when the owner is an administrator (administrators
  reaching other libraries go through `api_request` under session rules).

### Paths

Flat keys without directory objects (a directory exists while files live under it; writes refuse paths
that collide with an existing file or directory prefix). Leading `/` is stripped on normalization; paths
are valid UTF-8 ≤ 1,024 bytes without trailing `/`, `.`/`..`/empty segments, or control characters. Moves
and renames update metadata only.

### Metadata and objects

Database rows (`libraries` and `library_files`, see [Data model](data-model.md#libraries)) are
the source of truth:
- Object keys are random (sharded under `<first two hex>/<key>` across 256 buckets). Uploads stream to a
  new object, compute size and SHA-256 on the fly, commit metadata and usage counters atomically under the
  library row lock, then delete the replaced object. Hourly/startup orphan sweeps remove unreferenced
  objects older than 1 hour.
- Media types are sniffed from file content on upload rather than trusted from clients.
- Backends (`local` or `webdav` in [`crhs.toml`](../guide/reference/crhs-config.md#library)) implement
  streaming `put`, `get(offset?)`, `delete`, and `list`; each row records its backend.
- Per-library limits (file count, single-file size, total size; defaults in
  [System settings](../guide/reference/crhs-config.md#system-settings)) are enforced pre-upload (when
  known) and atomically on commit. A limit of `0` allows nothing, changing defaults affects only new
  libraries, and deletions are always permitted even when over limit.

## File plane

Two ordinary task kinds (passing through standard rules, approvals, privilege, and audit):
- **`file.push`** (`file.write`): streams bytes from `crhs` to a node and writes atomically (spec binds
  size and SHA-256; transfer endpoint id is excluded from `spec_sha256` since it is routing only).
- **`file.pull`** (`file.read`): streams a regular file from a node to `crhs` up to `max_bytes`, enforced
  on both node and `crhs`, verifying declared size and SHA-256.

Both run over dedicated [Data connections](protocol.md#data-connections) (on `crha` nodes, never on the
control connection) with consumer backpressure and idle timeouts; SSH nodes stream directly over SFTP.
If `crhs` restarts between task accept and data connection on a pull into a library, the task fails rather
than recording success without publishing the object.

Transfer concurrency is scheduled by `crhs` (nodes keep no queue): **1 running / 4 queued per `crha`
node**, **16 running / 256 queued per `crhs`** (overflow fails immediately with `busy`).

## Copies

- **Library ↔ node / library → library**: streams directly between backend and node(s) or backend-to-backend.
- **Node → nodes**: `file.pull` into a temporary staging file on `crhs` (capped by acting user's
  single-file limit), then a single task group pushing to all destination nodes (one approval/authorization
  covering all members; staging cleaned up on finish and at startup).
- Existing targets fail unless `overwrite: true`; missing parent dirs on nodes require
  `create_parent_dirs: true`.

### Directory copies

Supported **only into a library** (`copy_file` with `recursive: true`; directory copies to nodes or
users are refused and should be archived first). Copies are **non-atomic** file-by-file sequences (capped
by System settings, default 256 files / 256 MiB):
- All pre-checks (walk limits, path validity, collisions, self-containment, per-file and total library
  limits) run before the first write.
- `overwrite: true` deletes existing destination files first, then copies in path order; any failure
  stops immediately and reports partial progress.
- Node-to-library copies are always unprivileged: `file.list` walks regular files (skipping/reporting
  symlinks and special files), then sequential `file.pull` tasks stream each file directly into the
  library under normal per-path rules.

## Agent tools

Shared between sessions and MCP (`read_file`, `list_dir`, `stat` accept `library` instead of `targets`;
`write_file`/`edit_file` remain node-only; `copy_file` and `view_image` handle transfers and images).
Paging library files reuses [Read anchors](agent-runtime.md#read-anchors).

### Deliveries

`copy_file` with destination `{ user_interface: true }` transfers nothing: it stats the source (under
normal rules), enforces at most **5 deliveries per turn**, and records structured metadata so the WebUI
and chat channels render on-demand download links ([Download page](webui.md#download-page)). Access is
enforced when the viewer clicks (library sources resolve by id so group renames preserve links; node
sources run an unprivileged `file.pull` capped at the clicking user's single-file limit).

### view_image

Accepts PNG, JPEG, GIF, and WebP within model image limits (checked from headers without decoding; node
sources stage via `file.pull`). Raw bytes live in the [Image cache](#image-cache), never in the
transcript:
- Before each model request, `beforeRequest` injects cached image blocks for `view_image` results whose
  cache entry was written at or before the result timestamp (preventing stale cache restorations from
  mutating earlier prompt prefixes). Compaction skips image injection and sees the text summary.
- Provider rejection (2 consecutive 4xx failures without an intervening success on the same SHA-256 in
  that conversation) is derived directly from the transcript so it survives restarts and forks; rejected
  images become text placeholders.

### Image cache

A disposable local SHA-256 disk cache (`<data dir>/image-cache/`, indexed in `image_cache`, LRU + TTL
configured in System settings; excluded from backups and library limits). On a cache miss, library
sources re-read and re-cache if SHA-256 still matches; node sources are never silently re-fetched during
a model request (replaced by a placeholder so the agent can call `view_image` explicitly).

## Chat attachments

Only the session owner may attach files (uploaded to `attachments/<YYYY-MM>/` in the owner's library with
conflict auto-numbering, or chosen from an existing library). Messages are stored as `crh.user_input`
entries with typed text, per-attachment text blocks, and structured metadata (resolved by library id;
never parsed from message text). Valid UTF-8 text files within the inline limits (default 32 KiB per
file, 64 KiB per message) are included inline; images and larger files pass metadata only so the agent
fetches them via `view_image` or `copy_file`. Deleting a session leaves its attachments in the library.

## Skills

User-owned instruction directories at `skills/<name>/SKILL.md` in the session owner's personal library
(no group libraries or deeper nesting):
- Frontmatter (read from the first 16 KiB) requires kebab-case `name` matching the directory and a
  `description`; `library_skills` caches parsed metadata transactionally on library writes.
- At session start, up to the configured limit (default 64) valid skills are listed in the system prompt
  (descriptions clipped to 500 chars); above the limit, none are listed and the prompt directs the model
  to browse `skills/` with `list_dir`.
- Typing `/<name>` manually invokes `skills/<name>/SKILL.md`, injecting up to 20 KiB into the active
  context once (deduplicated by library id + path) with a note to read any remainder via `read_file`.
- Skills and `AGENTS.md` are writable by agents under library rules (audited) and therefore part of the
  [Prompt injection](agent-runtime.md#prompt-injection) threat surface.

## AGENTS.md

`AGENTS.md` at the root of the user's personal library (≤ 32 KiB) is read once at session start and
appended after skills in the [Session system prompt](agent-runtime.md#session-system-prompt). Larger
files are not truncated — the prompt states the file size and instructs the model to read it with
`read_file`. Missing/empty files are skipped silently; invalid UTF-8/NUL/read errors log a warning
without failing the session.

## WebUI and API

- Uploads and downloads stream as raw HTTP bodies outside JSON limits.
- File responses send `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`; only
  sniffed PNG/JPEG/GIF/WebP ≤ 20 MiB may serve inline for preview, while everything else (including SVG
  and HTML) downloads as an attachment to prevent stored XSS on the WebUI origin.
- Library mutations are audited (library, path, size, SHA-256); node transfers audit as tasks.

## Extension points

- **Transfer endpoints**: union-tagged (`crhs` today); future `url` (presigned S3) or `peer` (direct
  node-to-node) endpoints negotiate via new protocol capability names with planning remaining in `crhs`.
- **Backends**: S3 implements the same four streaming backend operations.
- **Server-side image processing**: deferred to avoid complicating the `crhs` bundle with native/WASM
  image decoders.
