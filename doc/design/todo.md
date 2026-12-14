# Todo list

A root session's agent maintains a structured todo list to track multi-step plans across turns and
background job wakes, while surfacing live progress to the user.

Unlike single-turn agent todo tools, a CRH todo list **persists across turn boundaries** (because
sessions wake repeatedly on [job completion notices](jobs.md#completion-notices)) and **survives
compaction** by attaching a frozen snapshot to the compaction summary.

## Scope

- **Root sessions only** (including scheduled runs): subagents work on a single delegated task covered by
  their parent's list and are not offered `todo_write`. MCP clients are excluded.
- **Agent-owned**: the user cannot edit the list; share viewers and administrators see it read-only.
  Chat channels do not display it.

## The tool

`todo_write(todos: [{ content, status }])` replaces the entire list (an empty array clears it):
- `content`: single line (whitespace/control chars collapsed, trimmed, non-empty, ≤ 200 chars, unique
  within the list); at most 50 items.
- `status`: `pending`, `in_progress` (multiple allowed for parallel background jobs), or `completed`.
- Validation errors return an error tool result without mutating state. No rule approval is required
  (session-local state only), and calls are idempotent on replay.

## Storage and API

- `sessions.todos` stores the current list as JSON (`null` when absent/cleared) for fast UI and
  compaction reads; full plan history remains in the transcript's `todo_write` tool calls.
- Nothing clears the list automatically (turns, wakes, or user messages leave it intact until the model
  replaces or clears it). Forking copies the list; deleting the session deletes it.
- Exposed read-only on `GET /api/sessions/:id` and the share view (`todos`), with live `todo.changed`
  events on the session stream (no write endpoint).

## Compaction

When compaction replaces older history (and prior `todo_write` calls) with a summary:
- The current list is captured at compaction time as that compaction's frozen todo snapshot.
- Request building appends a `<todo_list at_compaction="true">` block after the summary text (omitted if
  empty; the stored summary entry itself stays unchanged).
- Keeping the snapshot frozen at compaction preserves prompt-cache stability on the summary prefix while
  later `todo_write` calls appear normally after it; subsequent compactions replace the snapshot.

## Background bar

The todo summary sits in the center slot of the [Background bar](webui.md#background-bar) above the
composer, and `todo_write` calls render as compact single-line progress rows in the transcript.
