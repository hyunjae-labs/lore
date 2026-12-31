/**
 * lore retrieval benchmark — runs the real indexing + hybrid search pipeline
 * against a synthetic fixture corpus and reports R@1, R@5 and MRR.
 *
 *   npm run eval                      # builds, then runs with the default model
 *   LORE_EMBED_MODEL=e5-small npm run eval
 *
 * The script materialises fixtures/corpus.json as Claude Code JSONL files in a
 * temp directory, indexes them with handleIndex() into an in-memory DB, then
 * runs every query in queries.json through handleSearch().
 *
 * This file is executed with Node's built-in type stripping, so it imports the
 * compiled modules from dist/ (run `npm run build` first) and only uses
 * erasable TypeScript syntax.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { getDb, closeDb } from "../../dist/db/index.js";
import { META_EMBEDDING_MODEL, getMeta } from "../../dist/db/meta.js";
import { saveUserConfig } from "../../dist/config.js";
import { getIndexProgress, handleIndex, waitForIndexComplete } from "../../dist/tools/index-tool.js";
import { handleSearch } from "../../dist/tools/search.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOP_K = 10;

interface Turn {
  user: string;
  assistant: string;
}

interface Session {
  id: string;
  branch: string;
  date: string;
  turns: Turn[];
}

interface Project {
  dir: string;
  cwd: string;
  sessions: Session[];
}

interface Corpus {
  projects: Project[];
}

interface TargetRef {
  session: string;
  turn: number;
}

interface EvalQuery {
  id: string;
  category: string;
  query: string;
  /** Other wordings, as the lore-search skill has Claude add them. */
  other_queries: string[];
  params?: { project?: string; after?: string; before?: string; session?: string; branch?: string };
  target: TargetRef;
  stale?: TargetRef;
  note?: string;
}

interface QueryFile {
  categories?: Record<string, string>;
  queries: EvalQuery[];
}

interface ChunkInfo {
  id: number;
  session: string;
  turnStart: number;
  turnEnd: number;
}

interface QueryOutcome {
  id: string;
  category: string;
  query: string;
  rank: number | null; // 1-based rank of the first target chunk, null if not in top K
  targetChunkId: number;
  hasStale: boolean;
  staleRank: number | null;
  filterViolations: number;
  top: Array<{ rank: number; session: string; turn_range: string; project: string }>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf-8")) as T;
}

// ---------------------------------------------------------------------------
// Fixture materialisation: corpus.json -> Claude Code JSONL transcripts
// ---------------------------------------------------------------------------

function writeFixtures(corpus: Corpus, projectsDir: string): { sessions: number; turns: number } {
  let sessionCount = 0;
  let turnCount = 0;

  for (const project of corpus.projects) {
    const projectDir = join(projectsDir, project.dir);
    mkdirSync(projectDir, { recursive: true });

    for (const session of project.sessions) {
      const start = Date.parse(`${session.date}T09:00:00.000Z`);
      if (Number.isNaN(start)) throw new Error(`bad date on session ${session.id}: ${session.date}`);
      const lines: string[] = [];

      session.turns.forEach((turn, i) => {
        const t = new Date(start + i * 5 * 60 * 1000).toISOString();
        const tAssistant = new Date(start + i * 5 * 60 * 1000 + 3000).toISOString();
        lines.push(
          JSON.stringify({
            type: "user",
            sessionId: session.id,
            timestamp: t,
            cwd: project.cwd,
            gitBranch: session.branch,
            message: { role: "user", content: turn.user },
          }),
        );
        lines.push(
          JSON.stringify({
            type: "assistant",
            sessionId: session.id,
            timestamp: tAssistant,
            cwd: project.cwd,
            gitBranch: session.branch,
            message: {
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: turn.assistant }],
            },
          }),
        );
      });

      writeFileSync(join(projectDir, `${session.id}.jsonl`), lines.join("\n") + "\n", "utf-8");
      sessionCount++;
      turnCount += session.turns.length;
    }
  }

  return { sessions: sessionCount, turns: turnCount };
}

// ---------------------------------------------------------------------------
// Label resolution: (session, 1-based turn) -> chunk id(s) in the indexed DB
// ---------------------------------------------------------------------------

function chunksForTurn(db: ReturnType<typeof getDb>, ref: TargetRef): number[] {
  if (!Number.isInteger(ref.turn) || ref.turn < 1) {
    throw new Error(`turn must be a 1-based integer: ${JSON.stringify(ref)}`);
  }
  const rows = db
    .prepare(
      `SELECT c.id AS id FROM chunks c
       JOIN sessions s ON s.id = c.session_id
       WHERE s.session_id = ? AND c.turn_start <= ? AND c.turn_end >= ?
       ORDER BY c.id`,
    )
    .all(ref.session, ref.turn - 1, ref.turn - 1) as Array<{ id: number }>;
  if (rows.length === 0) {
    throw new Error(
      `no chunk covers turn ${ref.turn} of session ${ref.session}. ` +
        `Check the turn number in queries.json (turn is 1-based).`,
    );
  }
  return rows.map((r) => r.id);
}

function checkOneChunkPerTurn(db: ReturnType<typeof getDb>, corpus: Corpus): void {
  const countStmt = db.prepare(
    `SELECT COUNT(*) AS c FROM chunks c JOIN sessions s ON s.id = c.session_id WHERE s.session_id = ?`,
  );
  for (const project of corpus.projects) {
    for (const session of project.sessions) {
      const { c } = countStmt.get(session.id) as { c: number };
      if (c !== session.turns.length) {
        throw new Error(
          `session ${session.id} produced ${c} chunks for ${session.turns.length} turns. ` +
            `The benchmark expects one chunk per turn: keep every turn above the short-turn ` +
            `threshold (~50 estimated tokens) and below the chunk size (~1000 tokens).`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`;
}

function summarize(outcomes: QueryOutcome[]) {
  const rows = outcomes.map((o) => {
    const hit1 = o.rank === 1 ? 1 : 0;
    const hit5 = o.rank !== null && o.rank <= 5 ? 1 : 0;
    const rr = o.rank !== null ? 1 / o.rank : 0;
    return { o, hit1, hit5, rr };
  });
  const n = rows.length;
  return {
    queries: rows.length,
    r1: n ? rows.reduce((s, r) => s + r.hit1, 0) / n : 0,
    r5: n ? rows.reduce((s, r) => s + r.hit5, 0) / n : 0,
    mrr: n ? rows.reduce((s, r) => s + r.rr, 0) / n : 0,
  };
}

function summarizeByCategory(outcomes: QueryOutcome[]): Map<string, ReturnType<typeof summarize>> {
  const byCat = new Map<string, QueryOutcome[]>();
  for (const o of outcomes) {
    const list = byCat.get(o.category) ?? [];
    list.push(o);
    byCat.set(o.category, list);
  }
  const out = new Map<string, ReturnType<typeof summarize>>();
  for (const [cat, list] of byCat) out.set(cat, summarize(list));
  return out;
}

/** Prints how the queries did and returns the same for the report file. */
function report(outcomes: QueryOutcome[]) {
  // Per-query lines
  for (const o of outcomes) {
    const rankText = o.rank === null ? "MISS" : `#${o.rank}`;
    const staleText = !o.hasStale ? "" : o.staleRank === null ? "  stale:MISS" : `  stale:#${o.staleRank}`;
    const warnText = o.filterViolations > 0 ? `  FILTER_VIOLATIONS:${o.filterViolations}` : "";
    console.log(
      `  ${o.id.padEnd(12)} ${o.category.padEnd(16)} ${rankText.padEnd(5)}${staleText}${warnText}  ${o.query}`,
    );
  }

  console.log("");

  const overall = summarize(outcomes);
  const byCategory = summarizeByCategory(outcomes);

  console.log("| category        | queries |   R@1  |   R@5  |   MRR  |");
  console.log("|-----------------|---------|--------|--------|--------|");
  for (const [cat, s] of byCategory) {
    console.log(
      `| ${cat.padEnd(15)} | ${String(s.queries).padStart(7)} | ${pct(s.r1 * s.queries, s.queries).padStart(6)} | ` +
        `${pct(s.r5 * s.queries, s.queries).padStart(6)} | ${s.mrr.toFixed(3).padStart(6)} |`,
    );
  }
  console.log(
    `| ${"OVERALL".padEnd(15)} | ${String(overall.queries).padStart(7)} | ${pct(overall.r1 * overall.queries, overall.queries).padStart(6)} | ` +
      `${pct(overall.r5 * overall.queries, overall.queries).padStart(6)} | ${overall.mrr.toFixed(3).padStart(6)} |`,
  );

  const staleCases = outcomes.filter((o) => o.hasStale);
  const staleAbove = staleCases.filter((o) => o.staleRank !== null && (o.rank === null || o.staleRank < o.rank));
  const staleInTop5 = staleCases.filter((o) => o.staleRank !== null && o.staleRank <= 5);
  const violationTotal = outcomes.reduce((s, o) => s + o.filterViolations, 0);

  console.log("");
  console.log(`R@1 ${(overall.r1 * 100).toFixed(1)}%  R@5 ${(overall.r5 * 100).toFixed(1)}%  MRR ${overall.mrr.toFixed(3)}`);
  console.log(`stale decision ranked above target: ${staleAbove.length}/${staleCases.length}`);
  console.log(`stale decision in top-5        : ${staleInTop5.length}/${staleCases.length}`);
  console.log(`filter violations              : ${violationTotal}`);

  return {
    overall: { queries: overall.queries, r_at_1: overall.r1, r_at_5: overall.r5, mrr: overall.mrr },
    by_category: Object.fromEntries(
      [...byCategory].map(([cat, s]) => [cat, { queries: s.queries, r_at_1: s.r1, r_at_5: s.r5, mrr: s.mrr }]),
    ),
    stale: { cases: staleCases.length, above_target: staleAbove.length, in_top_5: staleInTop5.length },
    filter_violations: violationTotal,
    queries: outcomes.map((o) => ({
      id: o.id,
      category: o.category,
      query: o.query,
      rank: o.rank,
      stale_rank: o.staleRank,
      filter_violations: o.filterViolations,
      top3: o.top,
    })),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  let outPath: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) outPath = args[++i];
    else if (args[i] === "--help" || args[i] === "-h") {
      console.log("usage: node --experimental-strip-types evals/retrieval/run-eval.ts [--out report.json]");
      return 0;
    } else {
      console.error(`unknown argument: ${args[i]}`);
      return 2;
    }
  }

  const corpus = readJson<Corpus>(join(HERE, "fixtures", "corpus.json"));
  const queryFile = readJson<QueryFile>(join(HERE, "queries.json"));

  const work = mkdtempSync(join(tmpdir(), "lore-retrieval-eval-"));
  const projectsDir = join(work, "projects");
  const loreDir = join(work, "lore");
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(loreDir, { recursive: true });
  mkdirSync(join(work, "codex-empty"), { recursive: true });
  mkdirSync(join(work, "agy-empty"), { recursive: true });

  // Same isolation the integration test uses: only the fixture corpus is scanned.
  process.env.CLAUDE_PROJECTS_DIR = projectsDir;
  process.env.LORE_DIR = loreDir;
  process.env.CODEX_SESSIONS_DIR = join(work, "codex-empty");
  process.env.AGY_DIR = join(work, "agy-empty");

  let db: ReturnType<typeof getDb> | null = null;
  try {
    const fixtureStats = writeFixtures(corpus, projectsDir);
    saveUserConfig({ excluded_projects: [] });

    db = getDb(":memory:");

    const started = await handleIndex(db, {});
    const startedBody = JSON.parse(started.content[0].text);
    if (startedBody.status !== "started") {
      throw new Error(`indexing did not start: ${started.content[0].text}`);
    }
    await waitForIndexComplete(Number.POSITIVE_INFINITY);
    const progress = getIndexProgress();
    if (progress.error) throw new Error(`indexing failed: ${progress.error}`);

    const projectCount = (db.prepare("SELECT COUNT(*) AS c FROM projects").get() as { c: number }).c;
    const sessionCount = (db.prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c: number }).c;
    const chunkCount = (db.prepare("SELECT COUNT(*) AS c FROM chunks").get() as { c: number }).c;
    const model = getMeta(db, META_EMBEDDING_MODEL) ?? "(unknown)";

    console.log("lore retrieval benchmark");
    console.log(`  embedding model : ${model}`);
    console.log(
      `  corpus          : ${projectCount} projects, ${sessionCount} sessions, ${chunkCount} chunks ` +
        `(${fixtureStats.turns} fixture turns)`,
    );
    console.log(`  queries         : ${queryFile.queries.length} (top-${TOP_K})`);
    console.log("");

    checkOneChunkPerTurn(db, corpus);

    // Resolve every label before running queries so a bad label fails loudly.
    const targetChunks = new Map<string, Set<number>>();
    const staleChunks = new Map<string, Set<number>>();
    for (const q of queryFile.queries) {
      targetChunks.set(q.id, new Set(chunksForTurn(db, q.target)));
      if (q.stale) staleChunks.set(q.id, new Set(chunksForTurn(db, q.stale)));
    }

    const search = async (q: EvalQuery, otherWordings: boolean): Promise<QueryOutcome> => {
      const response = await handleSearch(db!, {
        query: q.query,
        ...(otherWordings ? { other_queries: q.other_queries } : {}),
        limit: TOP_K,
        ...(q.params ?? {}),
      });
      const body = JSON.parse(response.content[0].text);
      if (body.status !== "ok") throw new Error(`search failed for ${q.id}: ${response.content[0].text}`);

      const results: Array<{
        chunk_id: number;
        session_id: string;
        timestamp: string | null;
        branch: string | null;
        project: string;
        turn_range: string;
      }> = body.results ?? [];

      const targets = targetChunks.get(q.id)!;
      const targetIdx = results.findIndex((r) => targets.has(r.chunk_id));
      const rank = targetIdx === -1 ? null : targetIdx + 1;

      let staleRank: number | null = null;
      const stales = staleChunks.get(q.id);
      if (stales) {
        const staleIdx = results.findIndex((r) => stales.has(r.chunk_id));
        staleRank = staleIdx === -1 ? null : staleIdx + 1;
      }

      // The SQL filter should make violations impossible; count them anyway so
      // a filter regression shows up in the report.
      const p = q.params ?? {};
      let filterViolations = 0;
      for (const r of results) {
        if (p.project && !r.project.toLowerCase().includes(p.project.toLowerCase())) filterViolations++;
        if (p.after && (r.timestamp ?? "") < p.after) filterViolations++;
        if (p.before && (r.timestamp ?? "") > p.before) filterViolations++;
        if (p.session && r.session_id !== p.session) filterViolations++;
        if (p.branch && r.branch !== p.branch) filterViolations++;
      }

      return {
        id: q.id,
        category: q.category,
        query: q.query,
        rank,
        targetChunkId: [...targets][0],
        hasStale: stales !== undefined,
        staleRank,
        filterViolations,
        top: results.slice(0, 3).map((r, i) => ({
          rank: i + 1,
          session: r.session_id,
          turn_range: r.turn_range,
          project: r.project,
        })),
      };
    };

    const runs: Record<string, ReturnType<typeof report>> = {};
    for (const otherWordings of [false, true]) {
      console.log(otherWordings ? "\n## The query and its other wordings\n" : "## The query alone\n");
      const outcomes: QueryOutcome[] = [];
      for (const q of queryFile.queries) outcomes.push(await search(q, otherWordings));
      runs[otherWordings ? "with_other_queries" : "query_alone"] = report(outcomes);
    }

    if (outPath) {
      const written = {
        generated_at: new Date().toISOString(),
        embedding_model: model,
        corpus: { projects: projectCount, sessions: sessionCount, chunks: chunkCount },
        top_k: TOP_K,
        ...runs,
      };
      writeFileSync(outPath, JSON.stringify(written, null, 2) + "\n", "utf-8");
      console.log(`\nreport written to ${outPath}`);
    }

    return 0;
  } finally {
    if (db) closeDb();
    rmSync(work, { recursive: true, force: true });
  }
}

main()
  .then((code) => {
    // Do not call process.exit(): after onnxruntime loads, exiting from its
    // thread pool teardown aborts (same reason as src/index.ts).
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
