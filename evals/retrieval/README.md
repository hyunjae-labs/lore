# Retrieval evaluation

A small, reproducible benchmark for lore's hybrid retrieval (vector + FTS5/BM25
with Reciprocal Rank Fusion). It indexes a **synthetic** fixture corpus with the
real `index` pipeline and runs a labeled query set through the real `search`
tool, reporting R@1, R@5 and MRR.

The numbers in the main README (granite vs. e5-small on an 18.6k-chunk history)
were measured on a private corpus and cannot be reproduced by anyone else. This
benchmark is the opposite: every input is checked in, so anyone cloning the repo
gets the same chunks, the same rankings and the same metrics.

> This benchmark is **not** part of `npm test` or CI. It downloads an embedding
> model on first use and is meant to be run on demand.

## Run

```bash
npm run eval
```

`npm run eval` builds with `tsc` and then runs
`evals/retrieval/run-eval.ts` with Node's built-in type stripping
(`node --experimental-strip-types`, Node 22+). The eval script imports the
compiled pipeline from `dist/`, so the build step is required.

Variants:

```bash
# Use the smaller legacy model instead of the default (faster, smaller download)
LORE_EMBED_MODEL=e5-small npm run eval

# Write a machine-readable report (per-query ranks, top-3 hits)
node --disable-warning=ExperimentalWarning --experimental-strip-types \
  evals/retrieval/run-eval.ts --out report.json
```

- First run downloads the model into the transformers.js cache:
  `granite-97m-r2` (default) is ~390 MB fp32, `e5-small` ~118 MB q8.
- Warm runs take roughly 14 s (granite) / 5 s (e5-small) on a 4-core container
  CPU for the 41-chunk fixture.
- Everything runs in a temp directory (`CLAUDE_PROJECTS_DIR`, `LORE_DIR`,
  `CODEX_SESSIONS_DIR`, `AGY_DIR` are pointed at it), so the run never reads
  the machine's real transcripts or `~/.lore`.

## Files

| Path | What it is |
|------|------------|
| `fixtures/corpus.json` | Synthetic multi-project corpus: 6 projects, 19 sessions, 41 user/assistant turns (English + Korean, error codes, abbreviations, superseded decisions, near-duplicate topics across projects, unrelated chores). |
| `queries.json` | 24 labeled queries in 6 categories (exact, semantic paraphrase, Korean, project-filtered, changed-decision, temporal filter). |
| `run-eval.ts` | Benchmark runner: materialises the corpus as Claude Code JSONL, indexes it, runs every query, prints the metrics. |

## How the run works

1. `fixtures/corpus.json` is written out as Claude Code-style JSONL transcripts
   (`<tmp>/projects/<dir>/<session>.jsonl`), one user line and one assistant
   line per turn, with timestamps and `gitBranch` set per session.
2. `handleIndex()` indexes them through the normal pipeline: `parseLine` →
   `groupIntoLogicalTurns` → `chunkTurns` → embedder → `chunks` + `chunks_fts`
   + `vec_chunks`, into an in-memory DB. The runner checks that every session
   produced exactly one chunk per turn, so a turn label always maps to one chunk.
3. For each query in `queries.json`, `handleSearch()` is called with
   `limit: 10` plus any `params` (`project`, `after`, `before`). The rank of the
   first result whose chunk covers the target turn gives:
   - **R@1 / R@5** — share of queries whose target chunk is at rank 1 / within
     the top 5;
   - **MRR** — mean of `1 / rank` (0 when the target is not in the top 10).
4. Queries with a `stale` label report where the superseded decision ranked.
   Any result that violates a `project` / `after` / `before` filter is counted
   as a filter violation (expected to be 0).

## Query categories

| Category | What it tests |
|----------|---------------|
| `exact` | Exact error code / identifier / keyword that appears verbatim in the target chunk (FTS + vector). |
| `semantic` | Paraphrase of the target with little lexical overlap (vector search must carry it). |
| `korean` | Korean query text, including cross-lingual queries whose target chunk is English. |
| `project-filter` | The same topic exists in several projects; `project` must select the right repository. |
| `changed-decision` | Asks for the decision in force now. An earlier turn of the same session holds the superseded decision (`stale`), which is not the target. |
| `temporal` | The same query exists in two sessions on different dates; `after` / `before` must pick the right one. |

## Measured baseline (before hardening)

Measured on 2026-12-22 against the fixture as committed (6 projects, 19
sessions, 41 chunks, 24 queries, top-10), before the search-hardening changes.

### Default model — `granite-97m-r2` (`npm run eval`)

| category | queries | R@1 | R@5 | MRR |
|----------|--------:|-----:|-----:|-----:|
| exact | 5 | 100.0% | 100.0% | 1.000 |
| semantic | 5 | 60.0% | 80.0% | 0.640 |
| korean | 4 | 0.0% | 75.0% | 0.344 |
| project-filter | 4 | 100.0% | 100.0% | 1.000 |
| changed-decision | 4 | 25.0% | 100.0% | 0.625 |
| temporal | 2 | 100.0% | 100.0% | 1.000 |
| **overall** | **24** | **62.5%** | **91.7%** | **0.753** |

- Stale (superseded) decision ranked above the target: 3/3 changed-decision
  queries; stale decision in the top 5: 3/3.
- Filter violations (project / after / before): 0.

### Comparison — `e5-small` (`LORE_EMBED_MODEL=e5-small npm run eval`)

| category | queries | R@1 | R@5 | MRR |
|----------|--------:|-----:|-----:|-----:|
| exact | 5 | 100.0% | 100.0% | 1.000 |
| semantic | 5 | 60.0% | 60.0% | 0.633 |
| korean | 4 | 0.0% | 50.0% | 0.286 |
| project-filter | 4 | 75.0% | 100.0% | 0.833 |
| changed-decision | 4 | 50.0% | 100.0% | 0.750 |
| temporal | 2 | 100.0% | 100.0% | 1.000 |
| **overall** | **24** | **62.5%** | **83.3%** | **0.735** |

- Stale decision ranked above the target: 2/3; stale decision in the top 5: 3/3.
- Filter violations: 0.

### What the baseline shows (honest limits)

- **Exact codes, project filters and date filters work.** Every `exact` and
  `temporal` query hits rank 1 with both models, and `project`/`after`/`before`
  filters are applied in SQL with no leaks.
- **Changed decisions are not preferred.** lore's search ranks by relevance
  only: an earlier "first plan" turn often shares more words with the question
  than the later "final decision" turn, so the superseded turn lands at rank 1
  and the current decision at rank 2 (granite: 3/3). The target is still within
  top-5, but a caller that reads only result #1 would get the outdated decision.
  Adding recency or "superseded" awareness is an open improvement, not something
  this baseline claims.
- **Korean queries rarely hit rank 1.** For both models R@1 is 0% on the 4
  Korean queries (R@5 75% for granite, 50% for e5-small). Korean-to-Korean
  queries return the right session at rank 2, but nearby turns in the same
  Korean session and unrelated Korean sessions outrank the target, and the
  English paraphrase of a Korean chunk (semantic-05) misses the top 10
  completely. Multilingual embeddings help but are the weakest area of this
  benchmark.
- **This is a 41-chunk synthetic corpus.** It is small enough to read end to end
  and is not a substitute for a real history: absolute numbers will differ on a
  developer's own index. Use it to compare changes to the search stack against
  the same fixed inputs.

## Rarity-weighted keyword filter (0.5.3)

0.5.2 dropped every keyword hit that matched fewer than half of the query's
words. The synthetic queries below improved, but on a real 35k-chunk index
conversational questions stopped finding their chunk, because filler words
counted as much as the keywords. 0.5.3 weighs each word by its rarity (idf) and
needs 30% of that weight.

Measured 2026-12-22 on that private index: 200 random chunks, each looked up
with rare words taken from the chunk, `limit: 10`, `granite-97m-r2`. Cells are
chunks found at rank 1 / in the top 10, out of 200. The queries reuse words from
the target, so this favours keyword search; compare versions, not absolutes.

| query | 0.5.1 | 0.5.2 | 0.5.3 |
|-------|------:|------:|------:|
| 3 rare words | 63 / 192 | 96 / 194 | 64 / 194 |
| 2 rare words in a Korean question | 18 / 175 | 0 / 27 | 19 / 189 |
| 1 rare word in a Korean question | 6 / 30 | 0 / 7 | 8 / 30 |
| 2 rare words in a question, project filter | 100 / 192 | 19 / 47 | 105 / 194 |
| 2 rare words in a question, keyword-only fallback | n/a | 0 / 14 | 0 / 190 |

On the synthetic fixture 0.5.3 scores between the two (R@1 / R@5 / MRR):
granite 75.0% / 91.7% / 0.818 and e5-small 70.8% / 83.3% / 0.769. Against 0.5.2
it loses `korean-03` (#1→#4) and `semantic-03` (#5→MISS) with granite. 24
queries over 41 chunks are too few to tune ranking on: check a change against a
real index as well.

## Hardening results — Before vs After (0.5.2)

Measured 2026-12-22 on the same committed fixture (`npm run eval`, default
`granite-97m-r2`; `LORE_EMBED_MODEL=e5-small npm run eval` for the comparison
model). Nothing in `fixtures/corpus.json` or `queries.json` changed between the
Before and After runs.

### Default model — `granite-97m-r2`

| category | queries | Before R@1 | After R@1 | Before R@5 | After R@5 | Before MRR | After MRR |
|----------|--------:|-----------:|----------:|-----------:|----------:|-----------:|----------:|
| exact | 5 | 100.0% | 100.0% | 100.0% | 100.0% | 1.000 | 1.000 |
| semantic | 5 | 60.0% | 60.0% | 80.0% | 100.0% | 0.640 | 0.707 |
| korean | 4 | 0.0% | 75.0% | 75.0% | 75.0% | 0.344 | 0.792 |
| project-filter | 4 | 100.0% | 100.0% | 100.0% | 100.0% | 1.000 | 1.000 |
| changed-decision | 4 | 25.0% | 50.0% | 100.0% | 100.0% | 0.625 | 0.750 |
| temporal | 2 | 100.0% | 100.0% | 100.0% | 100.0% | 1.000 | 1.000 |
| **overall** | **24** | **62.5%** | **79.2%** | **91.7%** | **95.8%** | **0.753** | **0.862** |

- Stale (superseded) decision ranked above target: 3/3 → 2/3; stale in top-5: 3/3 → 3/3.
- Filter violations: 0 → 0.
- Per-query wins: `korean-01` #2→#1, `korean-02` #2→#1, `korean-03` #4→#1,
  `korean-04` #8→#6, `semantic-05` MISS→#3, `changed-03` #2→#1.

### Comparison — `e5-small`

| category | queries | Before R@1 | After R@1 | Before R@5 | After R@5 | Before MRR | After MRR |
|----------|--------:|-----------:|----------:|-----------:|----------:|-----------:|----------:|
| exact | 5 | 100.0% | 100.0% | 100.0% | 100.0% | 1.000 | 1.000 |
| semantic | 5 | 60.0% | 60.0% | 60.0% | 80.0% | 0.633 | 0.650 |
| korean | 4 | 0.0% | 50.0% | 50.0% | 50.0% | 0.286 | 0.536 |
| project-filter | 4 | 75.0% | 75.0% | 100.0% | 100.0% | 0.833 | 0.833 |
| changed-decision | 4 | 50.0% | 50.0% | 100.0% | 100.0% | 0.750 | 0.750 |
| temporal | 2 | 100.0% | 100.0% | 100.0% | 100.0% | 1.000 | 1.000 |
| **overall** | **24** | **62.5%** | **70.8%** | **83.3%** | **87.5%** | **0.735** | **0.780** |

- Stale decision ranked above target: 2/3 → 2/3; stale in top-5: 3/3 → 3/3.
- Filter violations: 0 → 0.

### What changed and what still does not work

- **Filters are applied before candidate truncation.** `project`, `session`,
  `branch`, `after` and `before` now restrict both the sqlite-vec KNN query and
  the FTS5 query, instead of filtering a global `limit * 5` candidate window
  after the fact. A matching row outside the global top window can no longer be
  silently dropped.
- **Low-coverage FTS matches no longer get a full rank-1 RRF vote.** FTS5's
  `unicode61` tokenizer indexes whole space-separated words (Korean eojeols keep
  their particles), so a prose query used to match an unrelated chunk through
  one generic token — Korean `어떻게` or English `the`/`during` — and that hit
  received the same RRF weight as the vector rank-1 result. In 0.5.2 the FTS hit had
  to match at least half of the query tokens to contribute (replaced in 0.5.3, see above); short keyword/identifier
  queries still match all of their tokens and keep full FTS weight.
- **1-based RRF rank** (`1 / (60 + rank)` with rank starting at 1).
- **Gentle recency boost** (optional/tunable): the RRF score is multiplied by
  `1 + boost * 2^(-ageDays / halfLifeDays)` with default `boost = 0.02`,
  `halfLifeDays = 30` (`LORE_RECENCY_BOOST`, `LORE_RECENCY_HALF_LIFE_DAYS`, or
  `recencyBoost` / `recencyHalfLifeDays` params on `vectorSearch`; `0` disables).
  On the fixture, disabling it gives granite overall 75.0% / 95.8% / 0.842 and
  changed-decision 25.0% / 100% / 0.625; the default 0.02 flips `changed-03`
  (#2→#1, stale #1→#2) for 79.2% / 95.8% / 0.862 overall, with no change on
  e5-small. A stronger boost (`0.05`) flips the same query but drops
  project-filter R@1 from 100% to 75% (`project-03` #1→#2), so the default is
  kept deliberately tiny and documented as fixture-sensitive.
- **FTS-only fallback** when the embedder fails to load or throws: `search`
  returns `status: "ok"`, `mode: "fts_fallback"` and a `warning` instead of
  failing the query (normal runs report `mode: "hybrid"`).
- **Remaining limits (not fixed by this change):** Korean retrieval can still
  be limited by the embedding model (korean-04 is #6 for granite and #7 for
  e5-small; korean-03 remains outside the top 10 for e5-small), and cross-lingual
  semantic-05 only reaches the top 3 with granite. Same-session changed
  decisions whose stale and current turns are minutes apart
  (`changed-01`, `changed-02`) keep stale at #1: a recency decay cannot
  separate turns five minutes apart without distorting results from other
  dates. Addressing those requires supersession detection or better multilingual
  embeddings, not a scoring tweak.
