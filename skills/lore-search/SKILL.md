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

## Step 2: Word the Question Several Ways

One `search` call takes all wordings at once and merges what they find into one list, best first.

- **`query`**: the question close to the user's own words, but complete in itself. Leave out what only belongs to this chat ("do you remember", "tell me").
- **`other_queries`**: 3 to 5 other wordings. Search goes by the words that were used and by their meaning, so make them differ:
  - words that must have stood in the conversation: names of files, functions, tools, products, error messages (`checkout_webhook.py`, `SIGSEGV`, `signature mismatch`)
  - other words for the same thing, short: 2 to 5 words, stems without endings or particles
  - the other language. Developers mix languages with technical terms, so give the user's language **and** English

```
query:         "결제 웹훅이 왜 두 번 들어왔지?"
other_queries: ["webhook duplicate delivery idempotency", "결제 웹훅 중복", "payment webhook retry signature 401", "checkout_webhook.py 중복 처리"]
```

A guess that is wrong costs little next to one that is right: the lists are merged by rank.

### Decompose Complex Questions

A broad question spans several sessions. Search each side of it in a call of its own, in parallel: architecture, performance, problems, plans.

## Step 3: Search with Scope

| Parameter | Description |
|-----------|-------------|
| `query` | The question, complete in itself |
| `other_queries` | 3 to 5 other wordings of it |
| `project` | Folder path (`/Users/foo/my-app`), `dirName`, or a part of either (`my-app`). Each also finds longer names such as `my-app-v2`: look at `project` in the results. `~` is not expanded: `~/my-app` finds nothing. For a folder whose name has letters outside a-z (`가게`) give the path (`/Users/foo/가게`): the name alone misses Claude Code. Leave it out to search all projects |
| `session` | One conversation: its `session_id`, whole, from `list_sessions` or a result |
| `branch` | Git branch name, exact match. Only Claude Code conversations have one: with it, the other two are left out |
| `before` | Results before this date (YYYY-MM-DD). That day is not included: for "until the 5th" pass the 6th |
| `after` | Results from this date on (YYYY-MM-DD). In `before` too, days begin at midnight UTC: when the first or last hours of a local day matter, pass one day earlier or later |
| `limit` | Results in the merged list. Leave it out: the default, 20 short ones, fits most questions |

**Filtering by agent:** to scope a search to one agent only, pass `codex--Users-foo-my-app` or `agy--Users-foo-my-app`, or just `codex--` or `agy--` for all its projects. A Claude Code `dirName` has no prefix and finds the other two as well, so for Claude Code only pass `.claude/projects/-Users-foo-my-app`, or `.claude/projects/` for all its projects.

Only the first search takes a few seconds, to load the model.

## Step 4: Open and Follow Up

`content` is only the part of the passage in which the words of the queries stand, or its beginning when it was found by meaning alone; `…` marks what is left out, and `User: … →` in front of it is what the user had asked. Read the whole list: the right passage is often not the first one.

When an excerpt states the answer, that is enough. Open the passage with `get_context(chunk_id)` when it only touches the answer: a name without its value, a plan without its outcome, a cause that is being looked for. That gives the whole passage and one on each side; `count: 0` only the passage itself, a higher `count` more of the conversation around it. With `direction: "after"` you read on: what was settled in the end often stands a few turns later.

### Step-Back Fallback

If the results do not answer the question, do not give up after one search. Judge by content, not by `score`: the best hit always scores 1, even when nothing fits.

1. If you used filters, drop them first. The user may misremember the branch, date or project.
2. Then search with other words: broader ones ("payment webhook reliability" instead of "checkout_webhook.py line 168 signature fix"), and words that the first results use for the same thing.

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
