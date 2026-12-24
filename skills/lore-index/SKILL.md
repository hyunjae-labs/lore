---
name: lore-index
description: >-
  Manage lore indexing and project exclusions. MUST invoke this skill before calling lore's index or
  manage_projects tool. Trigger when the user asks to index sessions, exclude or include projects, rebuild
  the index, check indexing status, or set up lore for the first time. Trigger on "index", "reindex",
  "rebuild index", "exclude project", "include project", "indexing status", "set up lore", Korean "인덱싱",
  "색인", "lore에서 빼줘", "다시 검색되게", "인덱싱 돌고 있어?", or any request related
  to managing what gets indexed and how. NOT for searching past conversations (use lore-search).
---

# Lore Indexing & Project Management

Lore uses an **opt-out (blacklist) model**: ALL projects are indexed by default. Users can exclude specific projects they don't want indexed.

**Three source agents are indexed in the same DB:**
- **Claude Code** sessions from `~/.claude/projects/` (override with `CLAUDE_PROJECTS_DIR`)
- **OpenAI Codex CLI** sessions from `~/.codex/sessions/` (override with `CODEX_SESSIONS_DIR`)
- **Google Antigravity CLI (agy)** conversations from `~/.gemini/antigravity-cli/conversations/` (override the folder above it, `~/.gemini/antigravity-cli`, with `AGY_DIR`)

Codex sessions are grouped by `cwd` (read from each file's `session_meta` line) and surfaced as virtual projects with a `codex-` `dirName` prefix. agy conversations work the same way: grouped by workspace folder, `agy-` `dirName` prefix. The same project working directory may appear up to three times in the list — as a Claude Code project (no prefix), a Codex project and an agy project. They are independent rows; excluding one does not affect the others.

## First-Time Setup

If the user has never used lore indexing before, or asks to index without context, walk them through:

1. **Check current state first** -- call `status` to see if anything is indexed (`db.total_sessions`), then `manage_projects(action: "list")` to see available projects.
2. **Explain what they're looking at:**
   - Every project in the list, by name: one that the user does not see is one they cannot decide about. Grouping by folder is fine.
   - Which of them are excluded. By default, all are indexed.
3. **Ask what they want:**
   - Index everything (just run `index()`)? Exclude certain projects first?
4. **Execute based on their answer.**

Do not skip the explanation step. The user needs to understand what's happening.

## Index Options

| User intent | Tool call | Existing data |
|-------------|-----------|---------------|
| Index everything (default) | `index()` -- incremental index for all non-excluded projects | Preserved |
| Index a specific project | `index(project: "<dir_name>")` -- indexes that project (even if excluded) | Preserved |
| Read everything again | `index(mode: "rebuild")` -- reads every transcript on disk again and replaces those conversations | Preserved, also conversations whose transcript is gone |
| Stop running index | `index(mode: "cancel")` | -- |

**Important:** Here and in `manage_projects`, pass `dir_name` exactly as `manage_projects(action: "list")` shows it. A folder path reaches at most the Claude Code row, and a bare folder name or the long `name` is `not_found`. When the user names a folder and not an agent, take all of its rows (no prefix, `codex-`, `agy-`): `exclude` and `include` take them in one call, `index` one after another, the next when `status` shows that the run is over. A project that is only in the index is not in the list (`only_in_index` counts those): to exclude it, take the last part of its `path` in `list_sessions` as the `dir_name`.

## Project Management (Opt-Out)

| User intent | Tool call |
|-------------|-----------|
| See available projects | `manage_projects(action: "list")` -- show the user every row, never a summary |
| Stop indexing a project | After the warning and the go-ahead below: `manage_projects(action: "exclude", projects: ["<dir_name>", ...])` -- adds to blacklist + **deletes its conversations from the index** |
| Undo an exclusion | `manage_projects(action: "include", projects: ["<dir_name>", ...])` -- removes from blacklist, next index picks it up. To search it right away, call `index()` too |

**Before the exclude call, write to the user what cannot come back, and ask whether to go on.** Afterwards is too late. Excluding is the only action that deletes conversations. Those whose transcript is gone (Claude Code deletes transcripts after 30 days by default) cannot be indexed again, not even after `include`. The list does not show which ones they are, so do this every time, also when the request is plain, unless the user has already said that losing them is fine.

When the user asks to exclude or include, confirm which project they mean. If ambiguous, show the list first.

## Monitoring Progress

After starting indexing, check progress with `status`: running/idle state, sessions indexed / total, current project and chunk embedding progress, ETA. Indexing runs in the background -- the user can search while it's in progress.

`status` only knows the runs of this server process. `never_run` means none since the server started, not that the index is empty: that is in `db.total_sessions`. A run that another process started, such as the SessionEnd hook, does not show; `index` then answers `locked`.

## Automatic Behavior

These happen without user intervention:
- **SessionEnd hook:** Every session end triggers a background incremental index for all non-excluded projects, keeping the index fresh.
- **Nothing expires:** Conversations stay in the index when their transcript or project folder is deleted, and exclusions stay until the user includes the project again.
- **Interrupted runs:** The next run picks up whatever an interrupted one did not finish.
- **Empty session handling:** Sessions with no searchable content are marked as processed and hidden.

## Rebuild: When and Why

Rebuild replaces conversations one by one. Nothing else is deleted, and search keeps working. Suggest it when:
- Search results seem corrupted or incomplete
- The user asks to index everything again
- Major version upgrade that changes indexing format (to change only the embedding model, run `npx -y getlore@latest reembed --model <name>` instead)

Always explain that rebuild can take several minutes for large projects.
