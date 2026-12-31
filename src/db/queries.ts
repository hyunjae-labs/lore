import type Database from "better-sqlite3";
import { projectFilter } from "../utils/path.js";
import { cjkIndexReady, cjkRuns, pairs } from "./cjk.js";
import { REEMBED_TABLE } from "./schema.js";

export interface ProjectRow {
  id: number;
  dir_name: string;
  path: string;
  name: string;
  created_at: string;
  last_indexed_at: string | null;
}

export interface SessionRow {
  id: number;
  project_id: number;
  session_id: string;
  started_at: string | null;
  ended_at: string | null;
  branch: string | null;
  model: string | null;
  intent: string | null;
  turn_count: number;
  jsonl_path: string;
  jsonl_size: number | null;
  jsonl_mtime: number | null;
  indexed_offset: number;
  indexed_at: string | null;
}

export interface ChunkRow {
  id: number;
  session_id: number;
  chunk_index: number;
  role: string;
  content: string;
  timestamp: string | null;
  turn_start: number | null;
  turn_end: number | null;
  token_count: number | null;
}

export interface SearchResult extends ChunkRow {
  score: number;
  project_name: string;
  project_path: string;
  session_uuid: string;
  branch: string | null;
  model: string | null;
  intent: string | null;
  turn_count: number;
  has_more_before: boolean;
  has_more_after: boolean;
  turn_range: string;
}

export function upsertProject(
  db: Database.Database,
  params: { dir_name: string; path: string; name: string }
): number {
  const stmt = db.prepare(`
    INSERT INTO projects (dir_name, path, name)
    VALUES (@dir_name, @path, @name)
    ON CONFLICT(dir_name) DO UPDATE SET
      path = excluded.path,
      name = excluded.name
    RETURNING id
  `);
  const row = stmt.get(params) as { id: number };
  return row.id;
}

export function upsertSession(
  db: Database.Database,
  params: {
    project_id: number;
    session_id: string;
    started_at?: string | null;
    ended_at?: string | null;
    branch?: string | null;
    model?: string | null;
    intent?: string | null;
    turn_count?: number;
    jsonl_path: string;
    jsonl_size?: number | null;
    jsonl_mtime?: number | null;
  }
): number {
  const stmt = db.prepare(`
    INSERT INTO sessions (
      project_id, session_id, started_at, ended_at, branch, model, intent,
      turn_count, jsonl_path, jsonl_size, jsonl_mtime
    ) VALUES (
      @project_id, @session_id, @started_at, @ended_at, @branch, @model, @intent,
      @turn_count, @jsonl_path, @jsonl_size, @jsonl_mtime
    )
    ON CONFLICT(session_id) DO UPDATE SET
      project_id = excluded.project_id,
      started_at = COALESCE(excluded.started_at, sessions.started_at),
      ended_at = COALESCE(excluded.ended_at, sessions.ended_at),
      branch = COALESCE(excluded.branch, sessions.branch),
      model = COALESCE(excluded.model, sessions.model),
      intent = COALESCE(excluded.intent, sessions.intent),
      turn_count = COALESCE(excluded.turn_count, sessions.turn_count),
      jsonl_path = excluded.jsonl_path,
      jsonl_size = COALESCE(excluded.jsonl_size, sessions.jsonl_size),
      jsonl_mtime = COALESCE(excluded.jsonl_mtime, sessions.jsonl_mtime)
    RETURNING id
  `);
  const row = stmt.get({
    project_id: params.project_id,
    session_id: params.session_id,
    started_at: params.started_at ?? null,
    ended_at: params.ended_at ?? null,
    branch: params.branch ?? null,
    model: params.model ?? null,
    intent: params.intent ?? null,
    turn_count: params.turn_count ?? 0,
    jsonl_path: params.jsonl_path,
    jsonl_size: params.jsonl_size ?? null,
    jsonl_mtime: params.jsonl_mtime ?? null,
  }) as { id: number };
  return row.id;
}

export function insertChunkWithVector(
  db: Database.Database,
  params: {
    session_id: number;
    chunk_index: number;
    role: string;
    content: string;
    timestamp?: string | null;
    turn_start?: number | null;
    turn_end?: number | null;
    token_count?: number | null;
    embedding: Float32Array;
  }
): number {
  const insertChunk = db.prepare(`
    INSERT INTO chunks (session_id, chunk_index, role, content, timestamp, turn_start, turn_end, token_count)
    VALUES (@session_id, @chunk_index, @role, @content, @timestamp, @turn_start, @turn_end, @token_count)
  `);

  const insertVec = db.prepare(`
    INSERT INTO vec_chunks (rowid, embedding)
    VALUES (?, ?)
  `);

  const transaction = db.transaction(() => {
    const result = insertChunk.run({
      session_id: params.session_id,
      chunk_index: params.chunk_index,
      role: params.role,
      content: params.content,
      timestamp: params.timestamp ?? null,
      turn_start: params.turn_start ?? null,
      turn_end: params.turn_end ?? null,
      token_count: params.token_count ?? null,
    });
    const chunkId = result.lastInsertRowid as number;
    // sqlite-vec requires BigInt rowid and Buffer (not ArrayBuffer)
    insertVec.run(BigInt(chunkId), Buffer.from(params.embedding.buffer));
    return chunkId;
  });

  return transaction() as number;
}

const MAX_WORDS = 32;
/** A longer run of Chinese, Japanese or Thai letters is a phrase or a sentence, not a word. */
const LONGEST_WORD = 4;

/** One word of a query as an FTS5 expression, and the table to look it up in. */
export interface QueryWord {
  table: "chunks_fts" | "chunks_cjk";
  match: string;
  /** As it stands in a text, in lower case. */
  text: string;
}

/**
 * The words of a free-text query. Everything that is not a letter, a number, a mark or an
 * underscore separates them, so none of FTS5's own syntax gets through; single Latin letters
 * and digits are left out. A word also matches longer ones that start with it. With
 * `cjk`, words in scripts without spaces are looked up in chunks_cjk (see cjk.ts), where
 * they are found inside longer runs too. A sentence in such a script has no words to tell
 * apart, so each pair of its letters counts as one.
 */
export function queryWords(query: string, cjk: boolean): QueryWord[] {
  const words = new Map<string, QueryWord>();
  const add = (text: string) => {
    if ([...text].length > 1) words.set(text, { table: "chunks_fts", match: `"${text}"*`, text });
  };
  for (const [token] of query.normalize("NFC").toLowerCase().matchAll(/[\p{L}\p{N}\p{M}_]+/gu)) {
    if (words.size >= MAX_WORDS) break;
    const runs = cjk ? cjkRuns(token) : [];
    const rest = runs.reduce((left, run) => left.replace(run, " "), token).split(" ").filter(Boolean);
    // "API키" is two words; in "3월" or "A안" the short part says nothing without the other
    const together = runs.length === 0 || (runs.length === 1 && rest.length === 1 && /^(\p{N}+|.)$/u.test(rest[0]));
    if (together) add(token);
    else rest.forEach(add);
    const addRun = (text: string, match: string) => words.set(text, { table: "chunks_cjk", match, text });
    for (const run of runs) {
      if (run.length > LONGEST_WORD && !/[\uac00-\ud7a3]/.test(run)) for (const pair of pairs(run)) addRun(pair, `"${pair}"`);
      else if (run.length > 1) addRun(run, `"${pairs(run).join(" ")}"`);
      else if (!together) addRun(run, `"${run}"*`);
    }
  }
  return [...words.values()].slice(0, MAX_WORDS);
}

/**
 * Gentle recency boost applied to the score of the fused ranks.
 *
 * multiplier = 1 + boost * 2^(-ageDays / halfLifeDays)
 *
 * The default (2% max, 30-day half-life) only nudges near-ties toward newer
 * chunks; strong semantic or exact matches keep their rank. Set boost to 0 to
 * disable it. Both values can be overridden per call via searchChunks params.
 */
export const DEFAULT_RECENCY_BOOST = 0.02;
export const DEFAULT_RECENCY_HALF_LIFE_DAYS = 30;

function resolveRecencyBoost(override: number | undefined): number {
  if (override !== undefined) return override;
  const raw = process.env.LORE_RECENCY_BOOST?.trim();
  if (raw) {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return DEFAULT_RECENCY_BOOST;
}

function resolveRecencyHalfLifeDays(override: number | undefined): number {
  if (override !== undefined) return override;
  const raw = process.env.LORE_RECENCY_HALF_LIFE_DAYS?.trim();
  if (raw) {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return DEFAULT_RECENCY_HALF_LIFE_DAYS;
}

// Reciprocal rank fusion: every ranking gives its hits weight / (RANK_OFFSET + rank).
// Chosen on questions about a real index of 58,000 chunks and on public English chats;
// see evals/retrieval/README.md before changing them.
const RANK_OFFSET = 20;
const WORD_WEIGHT = 1;
const MEANING_WEIGHT = 0.5;
/** How many different passages of each ranking count. */
const WORD_DEPTH = 60;
const MEANING_DEPTH = 25;
/** Hits of the word search whose share of the query's words is looked at. */
const WORD_CANDIDATES = 400;

export interface ChunkQuery {
  text: string;
  /** Without one, only its words are searched. */
  embedding?: Float32Array | null;
}

export interface ChunkSearch {
  results: SearchResult[];
  /** The words of the queries that occur in the index, with their weight: a rare word has more. */
  words: Map<string, number>;
}

/**
 * A chunk and its copies: a resumed or forked session repeats its history, at times with more
 * after it. The longest one stands for all, so that nothing of what was said later is missing.
 */
interface Passage {
  id: number;
  text: string;
  score: number;
}

/**
 * Search by words (BM25) and by meaning (vectors), for one or several wordings of the same
 * question. All rankings are fused into one list, in which each passage stands once.
 */
export function searchChunks(db: Database.Database, params: ChunkSearchParams): ChunkSearch {
  const cjk = cjkIndexReady(db);
  // In one transaction, so that all of it sees the same state while other processes write
  return db.transaction(() => search(db, params, cjk))();
}

export interface ChunkSearchParams {
  queries: ChunkQuery[];
  limit: number;
  projectName?: string;
  sessionId?: string;
  branch?: string;
  after?: string;
  before?: string;
  /** Override DEFAULT_RECENCY_BOOST (0 disables the recency boost). */
  recencyBoost?: number;
  /** Override DEFAULT_RECENCY_HALF_LIFE_DAYS. */
  recencyHalfLifeDays?: number;
}

function search(db: Database.Database, params: ChunkSearchParams, cjk: boolean): ChunkSearch {
  // The filters go into both searches, so neither loses matches outside of a global top list
  const conditions: string[] = [];
  const values: string[] = [];
  if (params.projectName) {
    const filter = projectFilter(params.projectName);
    conditions.push(filter.sql);
    values.push(...filter.params);
  }
  const add = (sql: string, value: string | undefined) => {
    if (!value) return;
    conditions.push(sql);
    values.push(value);
  };
  add("s.session_id = ?", params.sessionId);
  add("s.branch = ?", params.branch);
  add("c.timestamp >= ?", params.after);
  add("c.timestamp <= ?", params.before);
  const filter: IdFilter | null = conditions.length === 0 ? null : {
    sql: `
      SELECT c.id FROM chunks c
      JOIN sessions s ON s.id = c.session_id
      JOIN projects p ON p.id = s.project_id
      WHERE ${conditions.join(" AND ")}`,
    values,
  };

  const passages = new Map<number, Passage | null>();
  const alike = new Map<string, Passage[]>(); // by the start of the text, to compare only those
  const contentStmt = db.prepare("SELECT content FROM chunks WHERE id = ?").pluck();
  /** Null for a chunk that is gone: chunks_cjk may still hold it. */
  const passageOf = (id: number): Passage | null => {
    const known = passages.get(id);
    if (known !== undefined) return known;
    const text = contentStmt.get(id) as string | undefined;
    if (text === undefined) {
      passages.set(id, null);
      return null;
    }
    const start = text.slice(0, 20);
    const others = alike.get(start) ?? [];
    let passage = others.find((other) => other.text.startsWith(text) || text.startsWith(other.text));
    if (!passage) {
      passage = { id, text, score: 0 };
      alike.set(start, [...others, passage]);
    } else if (text.length > passage.text.length) {
      passage.id = id;
      passage.text = text;
    }
    passages.set(id, passage);
    return passage;
  };

  // The ranks of copies add up instead of taking places from each other
  const fuse = (ids: number[], depth: number, weight: number): void => {
    const seen = new Set<Passage>();
    for (const id of ids) {
      if (seen.size === depth) break;
      const passage = passageOf(id);
      if (!passage || seen.has(passage)) continue;
      passage.score += weight / (RANK_OFFSET + seen.size);
      seen.add(passage);
    }
  };

  let words = new Map<string, number>();
  try {
    const found = rankByWords(db, params.queries.map(({ text }) => queryWords(text, cjk)), filter);
    for (const ids of found.rankings) fuse(ids, Math.max(WORD_DEPTH, params.limit), WORD_WEIGHT);
    words = found.weights;
  } catch (err) {
    // A damaged word index must not take the search by meaning with it
    console.error(`[lore] Word search failed: ${err instanceof Error ? err.message : err}`);
  }
  const meaningDepth = Math.max(MEANING_DEPTH, params.limit);
  for (const { embedding } of params.queries) {
    if (!embedding) continue;
    let ids = rankByMeaning(db, embedding, meaningDepth * 2, filter);
    if (new Set(ids.map(passageOf)).size < meaningDepth && ids.length === meaningDepth * 2) {
      ids = rankByMeaning(db, embedding, meaningDepth * 20, filter); // many copies
    }
    fuse(ids, meaningDepth, MEANING_WEIGHT);
  }

  const boost = resolveRecencyBoost(params.recencyBoost);
  const halfLifeDays = resolveRecencyHalfLifeDays(params.recencyHalfLifeDays);
  const newest = boost > 0 && halfLifeDays > 0
    ? Date.parse((db.prepare("SELECT MAX(timestamp) FROM chunks").pluck().get() as string | null) ?? "")
    : NaN;
  const timestampStmt = db.prepare("SELECT timestamp FROM chunks WHERE id = ?").pluck();
  const ranked: { id: number; score: number }[] = [];
  for (const passage of new Set(passages.values())) {
    if (!passage?.score) continue;
    const ageDays = Math.max(0, (newest - Date.parse((timestampStmt.get(passage.id) as string | null) ?? "")) / 86400000);
    const recent = Number.isFinite(ageDays) ? boost * Math.pow(2, -ageDays / halfLifeDays) : 0;
    ranked.push({ id: passage.id, score: passage.score * (1 + recent) });
  }
  ranked.sort((a, b) => b.score - a.score || b.id - a.id); // of equal ones the newer first

  const hydrate = db.prepare(`
    SELECT
      c.id, c.session_id, c.chunk_index, c.role, c.content,
      c.timestamp, c.turn_start, c.turn_end, c.token_count,
      p.name AS project_name, p.path AS project_path,
      s.session_id AS session_uuid, s.branch, s.model, s.intent, s.turn_count,
      EXISTS (SELECT 1 FROM chunks n WHERE n.session_id = c.session_id AND n.chunk_index = c.chunk_index - 1) AS has_before,
      EXISTS (SELECT 1 FROM chunks n WHERE n.session_id = c.session_id AND n.chunk_index = c.chunk_index + 1) AS has_after
    FROM chunks c
    JOIN sessions s ON c.session_id = s.id
    JOIN projects p ON s.project_id = p.id
    WHERE c.id = ?
  `);
  const results = ranked.slice(0, params.limit).map(({ id, score }) => {
    const { has_before, has_after, ...chunk } = hydrate.get(id) as
      Omit<SearchResult, "score" | "has_more_before" | "has_more_after" | "turn_range"> & { has_before: number; has_after: number };
    const [start, end] = [chunk.turn_start ?? "?", chunk.turn_end ?? "?"];
    return {
      ...chunk,
      score: Math.round((score / ranked[0].score) * 100) / 100,
      has_more_before: has_before === 1,
      has_more_after: has_after === 1,
      turn_range: start === end ? `turn ${start}` : `turns ${start}-${end}`,
    };
  });
  return { results, words };
}

/** The ids of the chunks that a filtered search may return. */
interface IdFilter {
  sql: string;
  values: string[];
}

/**
 * For every wording the chunks that hold words of it, best first: BM25 times the share of its
 * words that they hold, each word weighed by its rarity (idf). So a chunk with the one rare
 * word of a question comes before one with several of its common ones.
 */
function rankByWords(
  db: Database.Database,
  wordings: QueryWord[][],
  filter: IdFilter | null,
): { rankings: number[][]; weights: Map<string, number> } {
  const scores = wordings.map((words) => bm25(db, words, filter));

  // Every word once, however many of the wordings have it
  const total = db.prepare("SELECT COUNT(*) FROM chunks").pluck().get() as number;
  const candidates = JSON.stringify([...new Set(scores.flatMap((byId) => [...byId.keys()]))]);
  const weights = new Map<string, number>();
  const holders = new Map<string, Set<number>>();
  for (const { table, match, text } of new Map(wordings.flat().map((word) => [word.text, word])).values()) {
    const { df, ids } = db
      .prepare(`
        SELECT COUNT(*) AS df, json_group_array(rowid) FILTER (WHERE +rowid IN (SELECT value FROM json_each(?))) AS ids
        FROM ${table} WHERE ${table} MATCH ?`)
      .get(candidates, match) as { df: number; ids: string };
    if (df === 0) continue; // a word that no chunk has cannot tell them apart
    weights.set(text, Math.log(1 + (Math.max(total - df, 0) + 0.5) / (df + 0.5)));
    holders.set(text, new Set(JSON.parse(ids) as number[]));
  }

  const rankings = wordings.map((words, i) => {
    const known = words.filter(({ text }) => weights.has(text));
    const held = (id: number) => known.reduce((sum, { text }) => sum + (holders.get(text)!.has(id) ? weights.get(text)! : 0), 0);
    const ranked = [...scores[i]].map(([id, score]) => ({ id, score: score * held(id) }));
    return ranked.sort((a, b) => b.score - a.score || b.id - a.id).map(({ id }) => id);
  });
  return { rankings, weights };
}

/** The best chunks for the words, each with the sum of its BM25 in both tables. */
function bm25(db: Database.Database, words: QueryWord[], filter: IdFilter | null): Map<number, number> {
  const scores = new Map<number, number>();
  const tables = [...new Set(words.map(({ table }) => table))];
  const anyOf = (table: string) => words.filter((word) => word.table === table).map(({ match }) => match).join(" OR ");
  const candidates = new Set<number>();
  const addBest = (table: string, alsoIn?: string) => {
    // "+": FTS5 would look up every id of the subqueries one by one
    const ids = db
      .prepare(`
        SELECT rowid FROM ${table} WHERE ${table} MATCH ?
        ${alsoIn ? `AND +rowid IN (SELECT rowid FROM ${alsoIn} WHERE ${alsoIn} MATCH ?)` : ""}
        ${filter ? `AND +rowid IN (${filter.sql})` : ""}
        ORDER BY rank LIMIT ?`)
      .pluck()
      .all(anyOf(table), ...(alsoIn ? [anyOf(alsoIn)] : []), ...(filter?.values ?? []), WORD_CANDIDATES) as number[];
    for (const id of ids) candidates.add(id);
  };
  for (const table of tables) addBest(table);
  // A chunk that holds words of both tables can be far behind in each of them
  if (tables.length === 2) addBest(tables[0], tables[1]);
  const all = JSON.stringify([...candidates]);
  for (const table of tables) {
    const rows = db
      .prepare(`SELECT rowid AS id, rank FROM ${table} WHERE ${table} MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`)
      .all(anyOf(table), all) as { id: number; rank: number }[];
    for (const { id, rank } of rows) scores.set(id, (scores.get(id) ?? 0) - rank);
  }
  return scores;
}

function rankByMeaning(db: Database.Database, embedding: Float32Array, count: number, filter: IdFilter | null): number[] {
  const rows = db
    .prepare(`
      SELECT rowid AS id FROM vec_chunks WHERE embedding MATCH ? ${filter ? `AND rowid IN (${filter.sql})` : ""}
      ORDER BY distance LIMIT ?`)
    .all(Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength), ...(filter?.values ?? []), count) as { id: number }[];
  return rows.map((row) => row.id);
}

export function updateSessionMetadata(
  db: Database.Database,
  params: {
    session_id: number;
    indexed_offset: number;
    indexed_at: string;
    turn_count?: number;
    started_at?: string | null;
    ended_at?: string | null;
    branch?: string | null;
    model?: string | null;
    intent?: string | null;
    jsonl_size?: number | null;
    jsonl_mtime?: number | null;
  }
): void {
  db.prepare(`
    UPDATE sessions SET
      indexed_offset = @indexed_offset,
      indexed_at = @indexed_at,
      turn_count = COALESCE(@turn_count, turn_count),
      started_at = COALESCE(@started_at, started_at),
      ended_at = COALESCE(@ended_at, ended_at),
      branch = COALESCE(@branch, branch),
      model = COALESCE(@model, model),
      intent = COALESCE(@intent, intent),
      jsonl_size = COALESCE(@jsonl_size, jsonl_size),
      jsonl_mtime = COALESCE(@jsonl_mtime, jsonl_mtime)
    WHERE id = @session_id
  `).run({
    session_id: params.session_id,
    indexed_offset: params.indexed_offset,
    indexed_at: params.indexed_at,
    turn_count: params.turn_count ?? null,
    started_at: params.started_at ?? null,
    ended_at: params.ended_at ?? null,
    branch: params.branch ?? null,
    model: params.model ?? null,
    intent: params.intent ?? null,
    jsonl_size: params.jsonl_size ?? null,
    jsonl_mtime: params.jsonl_mtime ?? null,
  });
}

export function getAdjacentChunks(
  db: Database.Database,
  params: {
    session_id: number;
    chunk_index: number;
    before?: number;
    after?: number;
  }
): { before: ChunkRow[]; after: ChunkRow[] } {
  const beforeCount = params.before ?? 2;
  const afterCount = params.after ?? 2;

  const beforeStmt = db.prepare(`
    SELECT id, session_id, chunk_index, role, content, timestamp, turn_start, turn_end, token_count
    FROM chunks
    WHERE session_id = ? AND chunk_index < ?
    ORDER BY chunk_index DESC
    LIMIT ?
  `);

  const afterStmt = db.prepare(`
    SELECT id, session_id, chunk_index, role, content, timestamp, turn_start, turn_end, token_count
    FROM chunks
    WHERE session_id = ? AND chunk_index > ?
    ORDER BY chunk_index ASC
    LIMIT ?
  `);

  const beforeRows = (
    beforeStmt.all(params.session_id, params.chunk_index, beforeCount) as ChunkRow[]
  ).reverse();

  const afterRows = afterStmt.all(
    params.session_id,
    params.chunk_index,
    afterCount
  ) as ChunkRow[];

  return { before: beforeRows, after: afterRows };
}

export function deleteProjectData(db: Database.Database, dirName: string): number {
  const project = db.prepare("SELECT id FROM projects WHERE dir_name = ?").get(dirName) as { id: number } | undefined;
  if (!project) return 0;
  const sessions = db.prepare("SELECT id FROM sessions WHERE project_id = ?").all(project.id) as { id: number }[];
  for (const session of sessions) {
    deleteSessionChunks(db, session.id);
  }
  db.prepare("DELETE FROM sessions WHERE project_id = ?").run(project.id);
  db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
  return sessions.length;
}

export function getSessionCount(db: Database.Database): number {
  const row = db.prepare("SELECT COUNT(*) as count FROM sessions").get() as {
    count: number;
  };
  return row.count;
}

export function getIndexedSessionCount(db: Database.Database): number {
  const row = db
    .prepare("SELECT COUNT(*) as count FROM sessions WHERE indexed_at IS NOT NULL")
    .get() as { count: number };
  return row.count;
}

export function deleteSessionChunks(
  db: Database.Database,
  sessionId: number
): void {
  const getChunkIds = db.prepare(
    "SELECT id FROM chunks WHERE session_id = ?"
  );
  const chunkIds = (getChunkIds.all(sessionId) as { id: number }[]).map(
    (r) => r.id
  );

  const transaction = db.transaction(() => {
    if (chunkIds.length > 0) {
      const placeholders = chunkIds.map(() => "?").join(",");
      db.prepare(`DELETE FROM vec_chunks WHERE rowid IN (${placeholders})`).run(
        ...chunkIds
      );
      // SQLite gives the ids of deleted chunks to new ones: a vector left behind by
      // an interrupted reembed would be taken for the vector of the new chunk.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(REEMBED_TABLE)) {
        db.prepare(`DELETE FROM ${REEMBED_TABLE} WHERE rowid IN (${placeholders})`).run(...chunkIds);
      }
    }
    db.prepare("DELETE FROM chunks WHERE session_id = ?").run(sessionId);
  });

  transaction();
}
