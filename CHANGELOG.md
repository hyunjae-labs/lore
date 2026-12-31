# Changelog

[한국어](CHANGELOG.ko.md) (from 0.5.4)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2026-12-31

**A question is searched in several wordings at once, and Claude reads only the parts that fit.**

### What was wrong

- A search returned whole passages, often tens of thousands of characters, most of them beside the point.
- Resumed and forked sessions repeat their history. The same passage could take most places in the list.
- In Korean, Chinese, Japanese and Thai a word was found only at the start of a run of letters: `설정` found `설정을`, but not `초기설정을`.

### How it is fixed

- `search` takes other wordings of a question in `other_queries` and merges everything into one list. Copies of a passage take one place.
- Each result shows the part around the words that were searched for. `get_context` opens the whole passage.
- A second word index finds such words wherever they stand. It is built once, in the background, from what is already indexed.
- On 120 new questions about a real history Claude read 17,000 characters for an answer instead of 72,000, for less than half the cost, and 96% of its answers were right (before: 93%).

### Changed

- `search` returns 20 short results by default instead of 10 long ones, without `role`, `project_name`, `model` and `intent`.
- `get_context` returns one passage on each side by default instead of three. `count: 0` returns only the passage itself.

### How to update

Restart the sessions that are open. Conversations already indexed stay as they are, and nothing has to be indexed again. For a history of 58,000 passages the new index took 10 seconds and 38 MB. A session that still runs an older version can go on using the same index.

## [0.5.8] - 2026-12-29

**Long pasted text can be found to its end, and a broken settings file no longer brings excluded projects back.**

### What was wrong

- A long text without blank lines, such as a pasted log, became one piece, and the search by meaning saw only its beginning. A long run of short messages had the same problem.
- When `~/.lore/config.json` had a typing error, lore took it for "nothing is excluded" and indexed the excluded projects.

### How it is fixed

- Long text is split by line and then by length, and short messages are joined only up to the usual size.
- With a settings file that cannot be read, indexing stops and names the file. Search goes on.

### Also fixed

- A renamed project folder keeps its conversations under the new name, and a folder path with a space or another special character is found.
- The project filter compares only the project's own name: `claude` no longer matches everything. Date filters respect the time zone, and an invalid date is an error.
- Indexing no longer stays blocked by the lock of a run that was killed, and two runs cannot take that lock at the same time.
- An interrupted `getlore reembed` that is resumed no longer mixes up vectors, and it also works when the stored model is unknown.
- Turn numbers go on when a conversation is indexed in several runs. Codex sessions show the request instead of the text Codex adds.
- `getlore index` ends with exit code 1 when something failed. `LORE_DIR` moves the database too; one already in `~/.lore` stays in use.

### How to update

Restart the sessions that are open. Conversations already indexed stay as they are. To split those again too, ask Claude to rebuild the index; only conversations whose files are still on disk are read again. If you ever interrupted `getlore reembed` and resumed it, run it once more.

## [0.5.7] - 2026-12-26

**A session that has searched gives the memory of the search model back.**

### What was wrong

The first search in a session loads the search model. It stayed in memory until the session was closed, 0.8 GB or more for each session that had searched once. With several sessions open for days, that added up to several gigabytes.

### How it is fixed

- The model now runs in a process of its own. When nothing has been searched or indexed for 5 minutes, that process ends and its memory is free again. In a measurement on a Mac, lore went from 1.8 GB back to about 0.1 GB.
- The next search loads the model again, as the first one in a session does. The results are the same as before.
- If that process ends by itself or stops answering for 2 minutes, lore starts a new one and sends the request again.

### Also fixed

- When a session was closed while the search model was still being downloaded, the file stayed incomplete and every later search used keywords only. lore now removes such a file and downloads it again.

### How to update

Restart the sessions that are open. If a session still runs an older version after that, run `claude plugin marketplace update` and then `claude plugin update lore@clauder` in a terminal.

## [0.5.6] - 2026-12-24

**New conversations are indexed when a session ends, on a slow or busy computer too.**

### What was wrong

Claude Code gives everything that runs at the end of a session 1.5 seconds. lore can take longer than that to start: on a slow or busy computer, or while a new version is being downloaded. Then Claude Code stopped it before the indexing had begun and printed `SessionEnd hook … failed: Hook cancelled`. The new conversations had to wait for a later session that left enough time.

### How it is fixed

The plugin now starts the indexing separately, so it goes on after Claude Code has closed.

### How to update

In a terminal, run `claude plugin marketplace update` and then `claude plugin update lore@clauder`. Then restart the sessions that are open. The next time a session ends, lore indexes everything that was missed and whose transcript is still there. If you use lore without the plugin, nothing changes for you.

## [0.5.5] - 2026-12-24

**Claude uses lore more accurately, and before it removes a project it tells you what cannot be brought back.**

### What was wrong

lore comes with two skills, the texts that tell Claude how to use it. In some places they had fallen behind the program, so Claude could misread the state of the index or miss conversations that were there.

### How it is fixed

Every statement was checked against the running program and brought up to date.

- **State of the index:** when lore reports `never_run`, this session has not started an indexing run. Claude no longer takes that for a fault and answers with the number of conversations that are indexed.
- **When a search finds nothing useful:** Claude goes by what the results say, not by their score. It drops the filters first and then uses broader words.
- **Filters:** when you ask for "until the 5th", Claude now searches so that the 5th is included. The skill also says that only Claude Code conversations have a branch, and that a folder with a name in Korean, for example, is found by its full path, not by the name alone.
- **Indexing or removing one project:** the Codex and Antigravity conversations of the same folder are not left out.

### Also fixed

- Before Claude removes a project, it tells you that conversations whose transcript is gone cannot be brought back, and waits for your answer.
- Claude searches at once and asks only when the results belong to different pieces of work.
- When a decision from a past conversation goes into a README or a guide, Claude gives its date and first checks it against the current code.
- Requests in Korean such as "저번에" or "색인" also reach lore.
- If you use [scribe](https://github.com/hyunjae-labs/scribe) too, Claude looks up the rules and decisions in force now in the scribe notes first. lore is for what was said and done in past conversations.

### Changed

- New: [`evals/`](evals/README.md), 18 situations with invented conversations that check whether Claude does what the skills say.

### How to update

In a terminal, run `claude plugin marketplace update` and then `claude plugin update lore@clauder`. If you installed lore with `npm install -g`, run `getlore update`. Then restart the sessions that are open. Your index stays as it is.

## [0.5.4] - 2026-12-24

**lore no longer loses old conversations.**

### What was wrong

Claude Code deletes the transcript of a session that you have not used for 30 days (its default). Each time lore indexed, which the plugin does after every session, it also removed the conversations whose transcript was gone. So the oldest conversations, the ones you need lore for most, disappeared from the search one after another. This began with 0.2.27 (March 22, 2026).

### How it is fixed

The index is now an archive, not a mirror of the disk: a conversation stays when its transcript is gone.

- Only excluding a project removes conversations.
- A conversation is replaced only after its transcript has been read to the end. An interrupted run loses nothing, and the next one continues.
- Rebuilding the index (`rebuild`) keeps conversations whose transcript is gone. Before, it deleted the whole project first, including conversations that it could not read again.

### Also fixed

- Searching in one project found nothing when `project` was a folder path, which is what the search skill told Claude to pass. `search` and `list_sessions` now accept a path, a `dir_name` or a part of either.
- A conversation with more than 512 MB of new content could not be read, and a transcript that failed to read was never tried again.
- Messages written while their transcript was being read could be skipped.
- One failing conversation stopped the whole run. Now the others are indexed, and `getlore index` prints the error.
- A run that was cancelled during its last conversation cancelled the next run too.
- An excluded project could be indexed again: when its folder under `~/.claude/projects` had disappeared and come back, or when it was excluded while another session was indexing. Excluding is now refused while any session is indexing. If this happened to one of your projects, exclude it again.
- If an old version was installed with `npm install -g getlore`, the plugin kept indexing with it after every session. It now always runs the newest version.

### Changed

- A conversation that you delete in Claude Code or in the Claude app stays in lore. A single conversation cannot be removed; excluding its project removes all conversations of that project.
- Projects that exist only in the index can be excluded too. The project list says how many there are, and its session counts include conversations whose transcript is gone.

### How to update

1. In a terminal, run `claude plugin update lore@clauder` if you use the plugin, and `getlore update` if you ever installed lore with `npm install -g`. `npx` alone needs nothing. Then restart the sessions that are open: one that still runs the old version deletes again when it indexes.
2. Conversations that are already gone can only come back from a backup such as Time Machine. Either:
   - put the missing transcripts back into their folders under `~/.claude/projects`, without replacing any file that is there. Run `npx -y getlore@latest index` right away, because Claude Code deletes them again. Or
   - put back an older copy of the whole folder `~/.lore`: close all sessions, move the current folder away and put the old one in its place. The next index run adds the newer conversations that are still on disk.
3. Optional: run `npx -y getlore@latest index --mode rebuild` in a terminal and let it finish. It fills the gaps that older versions left, about 1% of the messages on one large index. It takes as long as the first indexing and shows no progress until it is done.

If a command says that another indexing process is running, run it again a little later.

## [0.5.3] - 2026-12-22

### Fixed
- **Conversational questions stopped finding the right chunk in 0.5.2.** A keyword hit had to match half of the query's words, and filler words counted as much as the keywords. Words are now weighted by how rare they are. On a real 35k-chunk index, Korean questions with two rare keywords found their chunk in the top 10 for 189 of 200 (0.5.2: 27, 0.5.1: 175).
- **Keyword-only fallback often returned nothing for such questions.** It no longer drops weak matches.

## [0.5.2] - 2026-12-22

### Added
- **Reproducible retrieval benchmark** (`npm run eval`, `evals/retrieval/`): runs the real index and search pipeline on a synthetic English and Korean corpus. Not part of the npm package.
- **Small recency boost in ranking**, tunable with `LORE_RECENCY_BOOST` (default `0.02`, `0` disables it) and `LORE_RECENCY_HALF_LIFE_DAYS` (default `30`).

### Changed
- **Keyword hits count toward ranking only when they match at least half of the query's words**, so one common word no longer lifts unrelated results. This mainly helps Korean prose queries.
- Search responses include `mode`: `hybrid` or `fts_fallback`.

### Fixed
- **Filtered searches could silently miss results.** Project, session, branch and date filters were applied after the candidates were picked, so matches outside that window were dropped. They now restrict the candidates first.
- **Search failed when the embedding model could not load or run.** It now falls back to keyword search and says so in a `warning`.

## [0.5.1] - 2026-12-19

### Fixed
- **Indexing failed on Linux x64 machines without a working CUDA setup** ([#10](https://github.com/hyunjae-labs/lore/issues/10)). The default device was transformers.js `auto`, which tries the CUDA provider first on every Linux x64 machine; when that failed, the CPU fallback failed with the same error, so nothing was indexed. lore now picks the device itself: CUDA only when an NVIDIA driver and the CUDA 12 libraries are both present, otherwise CPU (with a hint when the driver is there but the libraries are not). `LORE_DEVICE` still overrides it.

## [0.5.0] - 2026-12-18

### Added
- **Google Antigravity CLI (`agy`) conversation indexing** ([#10](https://github.com/hyunjae-labs/lore/issues/10)). Conversations in `~/.gemini/antigravity-cli/conversations/<id>.db` are indexed alongside Claude Code and Codex sessions. Each database is opened read-only and its step payloads are decoded (user messages, replies, thinking, one-line tool-call summaries). Conversations are grouped by workspace folder (from `conversation_summaries.db`) into `agy-<path>` virtual projects; subagent conversations are skipped. Incremental indexing resumes from the last indexed step, and a conversation whose step count shrank is indexed again. Override the location with `AGY_DIR`.
- README: `agy mcp add lore npx -y getlore`.

### Fixed
- Exclusions of Codex (and agy) virtual projects were dropped from `config.json` on the next index run, because only Claude Code project folders counted as existing.
- `manage_projects` exclude/include and `index --project` now accept Codex and agy virtual projects.
- Assistant text at the start of an appended segment (a turn that continued after the previous index run) was dropped; it now forms a turn of its own.
- `getlore index` (and the SessionEnd hook that runs it) stopped waiting after 60 seconds and exited with the run unfinished; it now waits for the whole run.
- An appended session's `turn_count` was reset to the number of new turns; it now accumulates.

## [0.4.0] - Unreleased (shipped in 0.5.0)

### Added
- **Embedding model presets.** `granite-97m-r2` (`philipp-zettl/granite-embedding-97m-multilingual-r2-ONNX`, fp32, CLS pooling, no prefixes, 2048-token input, batch size 1) and `e5-small` (the previous model, unchanged settings). Select with `LORE_EMBED_MODEL` or `embedding_model` in `~/.lore/config.json`.
- **`getlore reembed [--model <preset>]`.** Re-embeds every stored chunk from `chunks.content` (no JSONL reads, no deletes). Backs up the DB to `<db>.bak-reembed-<timestamp>` first, builds vectors in a staging vec table, swaps it in atomically, prints progress/ETA, and resumes after an interruption. Holds the index lock while it runs.
- `meta` table recording the DB's embedding model.

### Changed
- **New installs default to `granite-97m-r2`.** It reads whole chunks (e5-small read 512 tokens and silently truncated ~69% of chunks). Measured on a real history: R@1 0.59 vs 0.50, R@5 0.82 vs 0.68.
- Search and incremental indexing always use the DB's recorded model. DBs without one (built by 0.3.x) are treated as `e5-small` and keep working without changes; a stderr hint suggests `getlore reembed` when the configured model differs.
- `getEmbedder()` takes a preset; callers add the preset's query/passage prefix.
- `status` reports the DB's `embedding_model`.

### Fixed
- **Keyword half of hybrid search was effectively off.** The raw query went straight into `chunks_fts MATCH`, which ANDs every word (natural-language queries matched nothing) and threw on characters like `:` `"` `-` `*` `(`. The query is now split into words, 1-character tokens dropped, each word quoted as a prefix term, and the terms ORed, so BM25 contributes results.
- A process exiting no longer deletes an index lock held by another process (e.g. a running `reembed`).
- A lock held by another user's live process (EPERM) is no longer treated as stale.
- `getlore index` and `getlore reembed` exit with code 0 on success. Calling `process.exit()` after onnxruntime loaded aborted with `mutex lock failed` (exit 134).

## [0.3.3] - 2026-05-13

### Fixed
- Server now reports version from `package.json` instead of hardcoded value.

## [0.3.2] - 2026-05-13

### Changed
- Expanded Node.js engine requirement from `>=20 <24` to `>=20` to support Node 24, 25, and 26.

## [0.3.1] - 2026-04-25

### Added
- **OpenAI Codex CLI session indexing.** Sessions stored under `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` are now indexed alongside Claude Code sessions in the same DB.
  - New `extractCodexCwd()` reads each rollout file's `session_meta` line to extract the working directory. Uses adaptive chunked read (16KB chunks, 1MB hard limit) so the parser handles real-world `instructions` fields >25KB.
  - New `scanCodexProjectsAndSessions()` groups rollout files by `cwd` into virtual projects. Each virtual project's `dirName` is `codex-` + the path-encoded `cwd` (e.g., `codex--Users-foo-01-projects-my-app`).
  - New `parseCodexLine()` handles Codex JSONL format: `response_item` events with `payload.role` of `user`/`assistant` and `input_text`/`output_text` content blocks.
- `CODEX_SESSIONS_DIR` env var to override the Codex sessions location (default `~/.codex/sessions`).
- `SessionInfo.format?: "claude" | "codex"` field — the indexer dispatches the correct parser per session.
- `manage_projects(action: "list")` now includes Codex virtual projects with their session counts and current exclusion state.

### Changed
- `runIndexInBackground()` now uses `SessionInfo[]` for its `sessions` parameter (was a manual inline type missing the `format` field).
- `pruneOrphanSessions()` skips Codex virtual projects, since they have no real on-disk directory.
- README, lore-search SKILL, and lore-index SKILL updated to reflect dual-agent support.

### Notes
- Same `cwd` can appear twice in the project list — once as a Claude Code project (no prefix) and once as a Codex project (`codex-` prefix). They are independent rows; exclude/include affects only the chosen one.
- To search across both for the same `cwd`, query both `dirName`s and merge results in the caller.

## [0.2.40] - 2026-04-22

Internal version bump.

## [0.2.35] - 2026-03-26

Cleaned stale references from the old opt-in project management model.

## [0.2.34] - 2026-03-26

Switched to opt-out indexing model. Fixed hooks duplication. Documentation updates.
