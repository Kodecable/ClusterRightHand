# Using CRH as an MCP server

crhs exposes its cluster tools over MCP so external coding agents (such as Claude Code or Codex) operate
through the same node access, rules, approvals, privilege checks, and audit log as built-in sessions. No
model provider is required for MCP.

## Connecting a client

### Create an API token

1. Open **API tokens → New token**.
2. Choose a name, rule preset (**Ask** or **Yolo**; Auto Review is unavailable for tokens because they
   have no session conversation), and an expiry.
3. Copy the token (shown once). It acts on your behalf within your node access and its own rules — treat
   it like a password.

### The endpoint

- **URL**: `https://<your-crhs>/mcp`
- **Transport**: Streamable HTTP (stdio-only clients need a third-party bridge)
- **Auth**: `Authorization: Bearer crh_…` on every request (OAuth is not supported)

Requests may be up to ~85 MiB (for `write_file` / `exec` input); configure your reverse proxy
accordingly.

### Claude Code

```sh
claude mcp add --transport http crh https://crh.example.com/mcp \
  --header "Authorization: Bearer crh_…"
```

### Codex

```sh
export CRH_MCP_TOKEN='crh_…'
codex mcp add crh --url https://crh.example.com/mcp --bearer-token-env-var CRH_MCP_TOKEN
```

### Other Streamable HTTP clients

```json
{
  "mcpServers": {
    "crh": {
      "type": "http",
      "url": "https://crh.example.com/mcp",
      "headers": { "Authorization": "Bearer crh_…" }
    }
  }
}
```

## Tools

| Tool | Purpose |
|---|---|
| `list_nodes` | Accessible nodes, with status and privilege mode |
| `node_info` | Facts and notes of one or more nodes |
| `exec` | Run a command |
| `read_file` | Read a page of lines from a node file or library |
| `write_file` | Create or overwrite a file |
| `edit_file` | Replace exact text in a file |
| `list_dir` | List a directory on a node or in a library |
| `stat` | File metadata on a node or in a library |
| `copy_file` | Copy files between nodes and libraries, or copy a directory into a library |
| `view_image` | Inspect image metadata/format from a node or library |
| `job_wait` | Wait for a running or pending `exec` job |
| `job_cancel` | Cancel a job started by this token |
| `job_list` | List jobs started by this token, newest first |

Library tools access the token owner's own library (`user:<username>`) and their user groups' libraries
(tokens never receive the administrator bypass). Host metrics and session extension tools are not exposed
over MCP.

### Targets and batching

Node tools take `targets`: a list of node/group names or `_all` (up to 512 nodes). Multiple targets run
as a task group approved once, controlled by `parallel` and `fail_fast`.

### Libraries and images

`read_file`, `list_dir`, and `stat` accept `library` (`user:<username>` or `user_group:<name>`) instead
of `targets`. `copy_file` copies between `{ node, path }` and `{ library, path }` (or `{ targets, path }`
for nodes); existing destinations fail unless `overwrite: true`, and node destinations create parent
directories only when `create_parent_dirs: true`.

With `recursive: true`, `copy_file` copies a directory file by file into a library (up to the System
settings limits, 256 files / 256 MiB by default). It is not atomic: failures keep already-copied files;
symlinks and non-regular files are skipped and reported; `overwrite: true` replaces the entire
destination directory. Larger directories or directory copies targeting nodes must be archived first and
copied as a single file.

`view_image` validates PNG, JPEG, GIF, and WebP images within size limits (default 2000×2000 px, 4.5 MB
base64) and returns a summary description over MCP.

### exec in detail

`exec` accepts `cmd` (`sh -c`) or `argv`. It waits up to `wait` seconds (default `30`, max `600`) and
returns either the finished result or a running/waiting note containing a job id to poll with `job_wait`.
`wait` does not cancel the command — use `timeout` to cap command execution.

Output is combined text followed by a bracketed status note (e.g. `[web-1, exit 0]`); long output is
truncated to its tail with the node's full output file path for `read_file`. Non-zero exits mark the
result as an error while preserving output.

### File tools

File tools wait until completion (including any approval) and return no job id; closing the HTTP request
cancels the in-flight file task.

- `read_file` returns up to 2000 lines or 50 KiB per page (`offset` continues).
- `write_file` requires `overwrite: true` for existing files (`mode` is an octal string like `"0644"`);
  overwrites preserve omitted owner/group.
- `edit_file` requires every `old_text` to match exactly once (counting overlaps) and applies all edits
  on a node atomically.

### Errors

Errors return tool results with `isError: true` and a stable code (`node_offline`, `approval_rejected`,
`invalid_argument`, `no_such_node`, etc.).

## Permissions and approvals

Tokens use the owner's node access and the token's own rules. Pending approvals appear on the WebUI
**Approvals** page (there is no MCP approval tool); **Approve and always allow** appends the rule to the
token. Set **System settings → General → Public URL** behind a reverse proxy so returned approval links
use the external address.

### Privileged tasks over MCP

Pass `privileged: true` on `exec` or file tools. On `forward` nodes, sign waiting requests in the WebUI
(Passkey or `crhu sign`), then poll `exec` jobs with `job_wait`. SSH nodes ignore `privileged`.

## Differences from agent sessions

| | Agent session | MCP |
|---|---|---|
| Actor | Session (for its owner) | API token (for its owner) |
| Rule presets | Ask, Auto Review, Yolo | Ask, Yolo |
| Conversation, extensions, subagents, schedules | Yes | No (client is the agent) |
| `exec` default `wait` | 10 minutes | 30 seconds |

## Limitations

- Tools only: no MCP resources, prompts, management tools, or push progress (poll long `exec` work with
  `job_wait`).
- Job tools only see jobs created by the same token.
- Closing an `exec` request leaves the command running; closing a file tool request cancels it. Set your
  client timeout above the `wait` duration you pass.
