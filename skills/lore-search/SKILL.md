---
name: lore-search
description: >-
  Search past Claude Code, OpenAI Codex CLI and Google Antigravity CLI (agy) conversations using lore.
  MUST invoke this skill before calling lore's search tool. Trigger when the user asks to find past work,
  recall previous sessions, or search conversation history. Trigger on phrases like "last time we",
  "how did we solve", "check previous sessions", "find in history", "did we ever", "remember when",
  Korean "저번에", "지난번에", "전에 했던 거", "그때 어떻게 했지", "기억나?", or any reference to past
  conversations, prior decisions, or previous work sessions. For the rule or decision in force now, use
  scribe notes first if installed; use this for what was said or done in a past conversation.
  NOT for git log, reading current files, web search, Notion, or GitHub.
---

# Lore Search

You're searching a hybrid BM25 + semantic index of past Claude Code, OpenAI Codex CLI and Google Antigravity CLI (agy) conversation turns. The index contains multilingual content organized as session chunks with metadata (project, branch, timestamp, model, intent).

Projects come from three sources:
- **Claude Code:** dirName like `-Users-foo-01-projects-my-app` (mirrors `~/.claude/projects/`)
- **Codex CLI:** dirName like `codex--Users-foo-01-projects-my-app` (grouped by `cwd` from each session's `session_meta` line)
- **Antigravity CLI (agy):** dirName like `agy--Users-foo-01-projects-my-app` (grouped by each conversation's workspace folder)

Sessions for the same folder are split across up to three `dirName`s. The `project` filter matches any part of a name, so the folder path finds all of them at once.

## Step 1: Search First, Ask When Results Diverge

Search right away with what the request and this conversation already tell you: project, time and branch become filters (Step 3). A vague request is still searchable. Ask only when the results point to several different pieces of work and you cannot tell which one the user means; then ask about what separates them (which project, when, which branch).

### Conversational Context Resolution

When the user references prior context in the current conversation ("that thing", "what we discussed earlier"), resolve pronouns BEFORE formulating queries. You already have the conversation context — use it to make the query standalone.

## Step 2: Formulate Queries

### Dual-Format Strategy

Every query must serve BOTH retrieval engines simultaneously. BM25 needs exact token matches; semantic search needs dense meaning.

**Structure: [keyword anchors] + [semantic phrase]**

```
Bad:  "CircuitBreaker"                          (BM25-only, no semantic signal)
Bad:  "the part that stops retrying"            (semantic-only, no keyword anchor)
Good: "CircuitBreaker retry limit HALF_OPEN recovery mechanism"
```

**Keyword anchors** — terms that actually appeared in conversations:
- File/class/variable names: `checkout_webhook.py`, `SessionStore`
- Error messages: `SIGSEGV`, `signature mismatch`
- Tool/library names: `Redis`, `Stripe`, `Playwright`

**Semantic phrases** — natural language capturing intent:
- "data leakage discovery and fix process"
- "why model performance dropped after bias fix"

### Multilingual Queries

The index often contains mixed-language content. Generate queries in the user's language AND English, plus code-switching variants when the user works in a non-English language, because developers naturally mix languages with technical terms:

```
Query A (user's language): "데이터 누수 학습 검증 데이터 분리"
Query B (English):         "data leakage train validation split"
Query C (code-switching):  "OOF early stopping 타깃 leakage 수정"
```

### Decompose Complex Questions

Broad questions span multiple sessions. Break into angles and fire ALL in parallel:

| Angle | Query example |
|-------|--------------|
| Architecture | "my-shop architecture order pipeline hexagonal service" |
| Performance | "my-shop checkout latency p95 load test" |
| Issues | "my-shop duplicate charge bug critical audit fix" |
| Planning | "my-shop Phase plan roadmap redesign" |

## Step 3: Search with Scope

| Parameter | Description |
|-----------|-------------|
| `query` | Keyword anchors + semantic phrase |
| `project` | Folder path (`/Users/foo/my-app`), `dirName`, or a part of either (`my-app`). Each also finds longer names such as `my-app-v2`: look at `project` in the results. `~` is not expanded: `~/my-app` finds nothing. For a folder whose name has letters outside a-z (`가게`) give the path (`/Users/foo/가게`): the name alone misses Claude Code. Leave it out to search all projects |
| `session` | One conversation: its `session_id`, whole, from `list_sessions` or a result |
| `branch` | Git branch name, exact match. Only Claude Code conversations have one: with it, the other two are left out |
| `before` | Results before this date (YYYY-MM-DD). That day is not included: for "until the 5th" pass the 6th |
| `after` | Results from this date on (YYYY-MM-DD). In `before` too, days begin at midnight UTC: when the first or last hours of a local day matter, pass one day earlier or later |
| `limit` | 5-10 per query |

**Filtering by agent:** to scope a search to one agent only, pass `codex--Users-foo-my-app` or `agy--Users-foo-my-app`, or just `codex--` or `agy--` for all its projects. A Claude Code `dirName` has no prefix and finds the other two as well, so for Claude Code only pass `.claude/projects/-Users-foo-my-app`, or `.claude/projects/` for all its projects.

Fire 3-5 queries in parallel. Extra searches cost almost nothing; only the first one takes a few seconds, to load the model.

## Step 4: Expand and Follow Up

When a result is relevant but truncated (`has_more_before`/`has_more_after` is true), use `get_context(chunk_id, direction="both")` to expand. This is cheaper than a new search.

### Step-Back Fallback

If the results do not answer the question, do not give up after one search. Judge by content, not by `score`: the best hit always scores 1, even when nothing fits.

1. If you used filters, drop them first. The user may misremember the branch, date or project.
2. Then broaden the query:

```
Specific (failed): "checkout_webhook.py line 168 signature fix"
Step-back:         "payment webhook reliability improvement"
```

If it still does not turn up, say that you did not find it.

## Step 5: Answer

Say when the conversation took place. What was decided then may have changed since: before it goes into a README, a guide or code as something that holds now, check it against the current code.

## List Sessions (`list_sessions`)

Browse indexed sessions with metadata. Useful for finding a specific session before searching.

| Param | Type | Description |
|-------|------|-------------|
| `project` | string | Filter by project, same matching as in search |
| `limit` | number | Max sessions to return (default 20, max 100) |
| `sort` | "recent" / "oldest" | Sort order (default: recent) |
