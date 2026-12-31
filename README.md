# lore

[한국어 README](README.ko.md) · [Changelog](CHANGELOG.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![lore MCP server](https://glama.ai/mcp/servers/hyunjae-labs/lore/badges/score.svg)](https://glama.ai/mcp/servers/hyunjae-labs/lore)

Semantic search across your Claude Code, OpenAI Codex CLI **and** Google Antigravity CLI (`agy`) conversations.
Find anything you've ever discussed -- across all projects, all sessions, any branch, any agent.

[![lore MCP server](https://glama.ai/mcp/servers/hyunjae-labs/lore/badges/card.svg)](https://glama.ai/mcp/servers/hyunjae-labs/lore)

**Built with:** TypeScript · MCP over stdio · SQLite + sqlite-vec + FTS5 · ONNX Runtime · hybrid search with RRF

## Features

- **Hybrid search (vector + keyword)**
  Combines multilingual embeddings (Granite Embedding 97M R2 by default) with FTS5/BM25 via Reciprocal Rank Fusion. Finds results by meaning *and* exact terms, and takes several wordings of a question at once.

- **Short answers for the AI to read**
  A result is the part of the passage that fits, not the whole of it, and copies of a passage (resumed and forked sessions repeat their history) take one place. The whole passage is one call away.

- **Multi-agent: Claude Code + Codex CLI + Antigravity CLI**
  Indexes `~/.claude/projects/` (Claude Code), `~/.codex/sessions/` (OpenAI Codex CLI) and `~/.gemini/antigravity-cli/conversations/` (Google Antigravity CLI, `agy`) in the same DB. Codex sessions are grouped by `cwd` from `session_meta` and surfaced as `codex-<path>` virtual projects; agy conversations are grouped by their workspace folder and surfaced as `agy-<path>` virtual projects. Search them together or filter to one agent.

- **Fully local, zero API keys**
  Everything runs on your machine. ONNX Runtime for embedding, sqlite-vec for storage. No data leaves your device.

- **Auto-index on session end**
  A SessionEnd hook automatically indexes all new sessions in the background. No manual triggers needed.

- **Remembers what was deleted**
  Claude Code deletes transcripts after 30 days by default. A conversation that lore has indexed stays searchable until you exclude its project.

- **Background indexing**
  Manual index triggers return instantly. Monitor progress while you keep working. Search what's already indexed while the rest catches up.

- **Opt-out by default**
  All projects are indexed automatically. Exclude the ones you don't want. No registration needed.

- **Conversation-aware chunking**
  Splits by logical turns (user question + full assistant response chain), not arbitrary token windows. Handles tool-use chains, thinking blocks, and multi-step interactions correctly.

- **200+ languages**
  Korean, Japanese, Chinese, English and many more; [52 of them](https://huggingface.co/ibm-granite/granite-embedding-97m-multilingual-r2) had extra training for search. A Korean, Chinese, Japanese or Thai word is also found inside a run of letters without spaces. CJK-aware token estimation for accurate chunking.

## Quick Start

### Add to Claude Code

As a plugin (search tools, skills, and automatic indexing when a session ends):

```
/plugin marketplace add hyunjae-labs/clauder
/plugin install lore@clauder
```

Or only the MCP server:

```bash
# No install needed — always runs latest version
claude mcp add -s user lore -- npx -y getlore@latest

# Or for a single project only
claude mcp add -s project lore -- npx -y getlore@latest
```

### Add to OpenAI Codex CLI

```bash
# No install needed
codex mcp add lore -- npx -y getlore@latest
```

### Add to Google Antigravity CLI (agy)

```bash
# No install needed
agy mcp add lore npx -y getlore@latest
```

lore indexes agy conversations whichever agent you search from; registering it in agy lets agy search your history too.

<details>
<summary>Alternative: global install (faster startup, works offline)</summary>

```bash
npm install -g getlore

# Then register with your tool:
claude mcp add -s user lore -- getlore   # Claude Code
codex mcp add lore -- getlore            # Codex CLI
agy mcp add lore getlore                 # Antigravity CLI

# Manage your install:
getlore --version   # Check installed version
getlore update      # Update to latest
getlore reembed     # Re-embed the index with another model (see Embedding Model)
```

</details>

### Usage

Once connected, the AI can use lore's tools directly:

```
You: "What did we discuss about auth refactoring last week?"

Claude: [calls lore search] Found 3 relevant conversations...
        In your "my-webapp" project on March 15, you decided to...
```

**First time setup:**

1. **Index** -- `index()` scans all projects automatically, runs in background
2. **Search** -- ask anything about past conversations
3. **Exclude** (optional) -- hide noisy projects you don't care about

## Tools

| Tool | Purpose |
|------|---------|
| `manage_projects` | Exclude/include projects (opt-out model). Excluding a project also deletes its conversations from the index |
| `index` | Index new and changed conversations in the background. Mode `rebuild` reads every transcript on disk again, `cancel` stops a run |
| `status` | Check indexing progress, ETA, skip reasons, DB health |
| `search` | Search by meaning and by words, with several wordings of the question at once. Shows the part of each passage that fits |
| `get_context` | Open a result: the whole passage and what was said before and after it |
| `list_sessions` | Browse indexed sessions by project |

## Companion: scribe

lore is the episodic layer: it remembers what happened in past sessions. [scribe](https://github.com/hyunjae-labs/scribe) is the distilled layer: short, editable notes holding the rules and decisions those sessions produced (with a project map and shared notes). The two stay separate on purpose — transcripts are append-only and searched verbatim, while active notes are rewritten and superseded — and connect through one link.

Every `search` result already carries `session_id` and `chunk_id`, so a scribe note can cite the exact conversation it came from:

```yaml
source: lore://<session_id>/<chunk_id>
```

`python3 scripts/scribe.py --project <dir> verify` checks those links read-only against the local `~/.lore/lore.db` (or `$LORE_DB`) when it exists, along with project file paths and `http(s)://` URLs. Why the split looks this way, and how scribe's `supersedes` and `verify` work, is in `docs/ARCHITECTURE.md` of the [scribe](https://github.com/hyunjae-labs/scribe) repository.

Check scribe first for the current rule or decision. Search lore only when scribe has no answer (or its matches are ambiguous), when provenance or rationale is needed (for example following a note's `source: lore://<session_id>/<chunk_id>`), or when the user asks about a past conversation or event. When a lore lookup surfaces a durable rule or a changed decision, promote it back into a scribe note, with `supersedes:` if it replaces an older one.

## Why This Exists

Claude Code stores every conversation as a JSONL transcript in `~/.claude/projects/`, OpenAI Codex CLI stores its rollouts in `~/.codex/sessions/YYYY/MM/DD/`, and Google Antigravity CLI keeps one SQLite file per conversation in `~/.gemini/antigravity-cli/conversations/`. After a few weeks, you have hundreds of sessions across dozens of projects, often spread across several agents -- discussions about architecture decisions, debugging sessions, code reviews, and design explorations.

But there's no way to search through them. You can't ask "what approach did we take for the auth middleware?" or "which project had that database migration discussion?"

lore is built for these conversations. It understands turn boundaries, tool-use chains and thinking blocks, and reads the files of all three tools as they are. Indexing and search run on your computer, without a cloud service or an API key; all you need is Node.js.

## How It Works

<img src="docs/architecture-en.png" width="520" alt="getlore index cuts the conversations of three tools into chunks, embeds them with ONNX Runtime and stores them in SQLite; Claude Code searches through the MCP server">

**Search** runs two ways at once for every wording of the question and merges all the ranks into one list:

<img src="docs/search-en.png" width="520" alt="every wording of the question goes to vector search and to BM25 keyword search; RRF merges all ranks, copies are taken together, and each result shows the part that fits">

- **Keyword search joins the words with OR** and ranks by BM25 times the share of the question's words that a chunk holds, a rare word counting more (IDF). So a chunk with the one rare word of a question comes before one that shares only its common words.
- **Text without spaces has an index of its own.** FTS5 splits text at spaces, so it finds 설정 in 설정을 but not in 초기설정을. Chinese, Japanese, Thai and Korean text is therefore also indexed as pairs of letters. A history without such text gets no larger.
- **RRF merges ranks, not scores**, because cosine distance and BM25 have no common scale. Rank by meaning counts half as much as rank by words; both numbers were chosen on questions about a real history and on public English chats ([`evals/retrieval`](evals/retrieval/README.md)).
- **Excerpts.** Each result shows the 450 characters around the words of the question, the two best ones 900, and what the user had asked when they are cut out of an answer. A part that several passages have in common, such as the text of a skill, is shown once. `get_context` has the rest.
- **Without the embedding model** (it cannot be loaded), search answers from keywords alone and says so (`fts_fallback`).

Codex sessions are grouped by `cwd` extracted from each file's `session_meta` line and surfaced as `codex-<path>` virtual projects in the index.

Antigravity CLI conversations are read from each `conversations/<id>.db` file (opened read-only; user messages, replies, thinking and one-line tool-call summaries are indexed; subagent conversations are skipped). They are grouped by the workspace folder recorded in `conversation_summaries.db` and surfaced as `agy-<path>` virtual projects. Incremental indexing resumes from the last indexed step.

**The index is an archive, not a mirror.** A transcript that is missing on disk never removes anything from the index. Each conversation is written in one transaction, so an interrupted run loses nothing and the next one continues. Only excluding a project deletes conversations; those whose transcript is gone cannot be indexed again after that.

**Storage:** Single SQLite file at `~/.lore/lore.db` with WAL mode for concurrent reads.

**Config:** Project exclusions and the embedding model are stored in `~/.lore/config.json`.

## Embedding Model

| Preset | Model | Reads | Notes |
|--------|-------|-------|-------|
| `granite-97m-r2` (default) | [`philipp-zettl/granite-embedding-97m-multilingual-r2-ONNX`](https://huggingface.co/philipp-zettl/granite-embedding-97m-multilingual-r2-ONNX) | 2048 tokens | fp32, CLS pooling, no prefixes, 384d, embeds one chunk at a time (~0.1 s/chunk on CPU, ~2 GB RAM while indexing) |
| `e5-small` | [`Xenova/multilingual-e5-small`](https://huggingface.co/Xenova/multilingual-e5-small) | 512 tokens | q8, mean pooling, `query: ` / `passage: ` prefixes, 384d. Used by lore 0.3.x and earlier |

Chunks are up to ~1000 estimated tokens. e5-small only reads the first 512 tokens, so most long chunks were cut off; granite reads the whole chunk. On 6,000 chunks of a real history and 34 hand-written questions, the right conversation came first 59% of the time with granite and 50% with e5-small (top 5: 82% and 68%; November 2026).

**Choosing a model:** set `LORE_EMBED_MODEL=<preset>` or `"embedding_model": "<preset>"` in `~/.lore/config.json` (the env var wins).

**The DB remembers its model.** Each DB records the model that built it (`meta` table). Search and indexing always use that model, so an existing index keeps working after an upgrade: a DB created by lore 0.3.x or earlier is treated as `e5-small`. A new, empty DB uses the configured model. If the configured model differs from the DB's, lore keeps using the DB's model and prints a hint on stderr.

**Switching models requires a re-embed:**

```bash
getlore reembed                          # re-embed with the configured model
getlore reembed --model granite-97m-r2   # or name it explicitly
```

`reembed` re-embeds every stored chunk from the text already in the DB. It does not read JSONL files and does not delete sessions, so history whose transcripts were deleted from disk is kept. It:

1. Backs up the DB to `<db>.bak-reembed-<timestamp>` (SQLite online backup, WAL included).
2. Builds the new vectors in a staging table, printing progress and ETA. Search keeps working with the old model meanwhile; indexing is locked out.
3. Swaps the new vectors in and records the new model in one transaction.

If it is interrupted, the old index stays in place; run the same command again and it resumes where it stopped, with a new backup in place of the last one. With granite on CPU, expect roughly 0.1 s per chunk (about 35 minutes for 18k chunks).

<details>
<summary><strong>Configuration</strong></summary>

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `LORE_DIR` | `~/.lore` | Data directory |
| `LORE_DB` | `lore.db` in `LORE_DIR` | Database path. An existing `~/.lore/lore.db` stays in use until `LORE_DIR` has its own |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Claude Code transcripts location |
| `CODEX_SESSIONS_DIR` | `~/.codex/sessions` | OpenAI Codex CLI rollouts location |
| `AGY_DIR` | `~/.gemini/antigravity-cli` | Google Antigravity CLI data directory (contains `conversations/`) |
| `LORE_EMBED_MODEL` | `granite-97m-r2` | Embedding preset for new DBs and `getlore reembed` (`granite-97m-r2` or `e5-small`) |
| `LORE_DEVICE` | `auto` | ONNX Runtime device. `auto` uses CUDA only when an NVIDIA driver and the CUDA 12 libraries are found, else CPU. Set `cpu` or `cuda` to force one |
| `LORE_RECENCY_BOOST` | `0.02` | Maximum relative boost for the newest chunk in RRF ranking (`0` disables the recency boost) |
| `LORE_RECENCY_HALF_LIFE_DAYS` | `30` | Half-life (days) of the recency decay multiplier |

</details>

<details>
<summary><strong>Performance</strong></summary>

Measured on Apple Silicon (M-series):

| Metric | Value |
|--------|-------|
| Search latency | 0.1 s for one wording, 0.4 s for five, among 58,000 chunks |
| Index speed | ~0.1 s per chunk (granite on CPU) |
| First search, or the first after a pause (model load) | 1-5s |
| Memory per open session | about 0.1 GB; up to 2 GB while the search model is loaded; it is unloaded after 5 minutes without a search or an index run |
| DB size | ~7 MB per 1,000 chunks (text, vectors and keyword index), ~8 MB for Korean, Chinese or Japanese text |
| Model size (downloaded once) | ~400MB (granite fp32), ~112MB (e5-small) |

</details>

<details>
<summary><strong>Troubleshooting</strong></summary>

### "No sessions found"

Run `manage_projects` with action `list` to see available projects. All are indexed by default unless excluded.

### Stale lock file

If indexing was interrupted, the lock file auto-cleans on next run (PID-based detection).

### DB corruption

Restore a `~/.lore/lore.db.bak-reembed-*` backup if you have one, or delete `~/.lore/lore.db` and re-index. Your source data (`~/.claude/projects/`) is never modified, but sessions whose JSONL files no longer exist on disk only live in the DB and are lost if you delete it.

### "Embedding model ... is configured, but this DB was built with ..."

The DB keeps using its own model. Run `getlore reembed` to switch, or set `LORE_EMBED_MODEL` back to the DB's model to silence the hint.

</details>

## Development

```bash
git clone https://github.com/hyunjae-labs/lore.git
cd lore
npm install
npm run build
npm test
```

Retrieval benchmark on a checked-in synthetic corpus (not part of `npm test`): `npm run eval` — see [`evals/retrieval/README.md`](evals/retrieval/README.md).

What Claude does with the skills is measured in [`evals/`](evals/README.md): situations from real use, each played through in a real Claude Code session, with the results.

## Tech Stack

- [Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk) -- stdio transport
- [@huggingface/transformers](https://huggingface.co/docs/transformers.js) -- granite-embedding-97m-multilingual-r2 (fp32) or multilingual-e5-small (INT8)
- [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) + [sqlite-vec](https://github.com/asg017/sqlite-vec) -- embedded vector DB
- [Reciprocal Rank Fusion](https://plg.uwaterloo.ca/~gvcormac/cormacksigir09-rrf.pdf) -- hybrid search ranking

## License

MIT