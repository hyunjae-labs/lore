import type Database from "better-sqlite3";
import { projectFilter } from "../utils/path.js";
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

const FTS_MAX_TOKENS = 32;

/**
 * Tokenise a free-text query the same way `buildFtsQuery` does: split on
 * anything that is not a letter/number/mark/underscore, drop 1-character
 * tokens, dedupe case-insensitively, and cap the count.
 */
export function ftsQueryTokens(query: string | null | undefined): string[] {
  if (typeof query !== "string") return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of query.split(/[^\p{L}\p{N}\p{M}_]+/u)) {
    const token = raw.trim();
    if ([...token].length < 2) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
    if (tokens.length >= FTS_MAX_TOKENS) break;
  }
  return tokens;
}

/**
 * Turn a free-text query into a safe FTS5 MATCH expression.
 *
 * Passing the raw query makes FTS5 AND every word together (natural sentences
 * almost never match) and throws on syntax characters like `:` `"` `-` `*` `(`.
 * Instead: split on anything that is not a letter/number, drop 1-character
 * tokens, dedupe, quote each token as an FTS5 string with a prefix match
 * (`"token"*`), and OR them together; BM25 ranks chunks that match more words
 * higher. Returns null when nothing usable is left.
 */
export function buildFtsQuery(query: string | null | undefined): string | null {
  const tokens = ftsQueryTokens(query);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
}

/**
 * Reciprocal Rank Fusion constant from the original RRF paper (k = 60).
 */
export const RRF_K = 60;

/**
 * Gentle recency boost applied to the RRF score.
 *
 * multiplier = 1 + boost * 2^(-ageDays / halfLifeDays)
 *
 * The default (2% max, 30-day half-life) only nudges near-ties toward newer
 * chunks; strong semantic or exact matches keep their rank. Set boost to 0 to
 * disable it. Both values can be overridden per call via vectorSearch params.
 */
export const DEFAULT_RECENCY_BOOST = 0.02;
export const DEFAULT_RECENCY_HALF_LIFE_DAYS = 30;

/**
 * Minimum share of the query's keyword weight an FTS hit must match to count
 * in hybrid ranking. Each token weighs its BM25 idf, so rare words (an error
 * code, a project name) carry the query and filler ("how did we", "어떻게
 * 했었지") barely matters. Counting tokens equally instead drops the right
 * chunk whenever a conversational question holds more filler than keywords.
 */
const FTS_MIN_IDF_COVERAGE = 0.3;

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

export function vectorSearch(
  db: Database.Database,
  params: {
    /** Query embedding. When null/omitted, only FTS5 keyword search runs. */
    embedding?: Float32Array | null;
    query: string;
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
): SearchResult[] {
  const overFetchLimit = params.limit * 5;

  // Filters shared by candidate retrieval (vector + FTS) and hydration, so a
  // filtered search never loses matches that sit outside a global top-N window.
  const filterConditions: string[] = [];
  const filterParams: any[] = [];
  if (params.projectName) {
    const filter = projectFilter(params.projectName);
    filterConditions.push(filter.sql);
    filterParams.push(...filter.params);
  }
  if (params.sessionId) {
    filterConditions.push(`s.session_id = ?`);
    filterParams.push(params.sessionId);
  }
  if (params.branch) {
    filterConditions.push(`s.branch = ?`);
    filterParams.push(params.branch);
  }
  if (params.after) {
    filterConditions.push(`c.timestamp >= ?`);
    filterParams.push(params.after);
  }
  if (params.before) {
    filterConditions.push(`c.timestamp <= ?`);
    filterParams.push(params.before);
  }
  const filterSql = filterConditions.map((cond) => ` AND ${cond}`).join("");

  // Step 1a: Vector search — KNN restricted to rows matching the filters
  let vecRows: { rowid: number; distance: number }[] = [];
  if (params.embedding) {
    const vecStmt = db.prepare(`
      SELECT rowid, distance
      FROM vec_chunks
      WHERE embedding MATCH ?
        AND rowid IN (
          SELECT c.id FROM chunks c
          JOIN sessions s ON s.id = c.session_id
          JOIN projects p ON p.id = s.project_id
          WHERE 1 = 1${filterSql}
        )
      ORDER BY distance ASC
      LIMIT ?
    `);
    vecRows = vecStmt.all(
      Buffer.from(params.embedding.buffer),
      ...filterParams,
      overFetchLimit
    ) as { rowid: number; distance: number }[];
  }

  // Step 1b: FTS5/BM25 keyword search (filters pushed into the join as well)
  let ftsRows: { rowid: number; rank: number }[] = [];
  const ftsTokens = ftsQueryTokens(params.query);
  const ftsQuery = buildFtsQuery(params.query);
  if (ftsQuery) {
    try {
      const ftsStmt = db.prepare(`
        SELECT chunks_fts.rowid AS rowid, chunks_fts.rank AS rank
        FROM chunks_fts
        JOIN chunks c ON c.id = chunks_fts.rowid
        JOIN sessions s ON s.id = c.session_id
        JOIN projects p ON p.id = s.project_id
        WHERE chunks_fts MATCH ?${filterSql}
        ORDER BY chunks_fts.rank
        LIMIT ?
      `);
      ftsRows = ftsStmt.all(ftsQuery, ...filterParams, overFetchLimit) as {
        rowid: number;
        rank: number;
      }[];
    } catch {
      // FTS table missing or query error — fall back to vec-only
    }
  }

  // Drop FTS hits that only match common words. Without this, a single generic
  // word (e.g. Korean "어떻게", or English "the") gives an unrelated chunk a
  // full rank-1 RRF contribution. Keyword-only search keeps every hit: BM25
  // already ranks them and there is no vector ranking to protect.
  if (params.embedding && ftsRows.length > 0) {
    const candidateIds = ftsRows.map((r) => r.rowid);
    const { n: totalChunks } = db.prepare(`SELECT COUNT(*) AS n FROM chunks`).get() as {
      n: number;
    };
    const dfStmt = db.prepare(`SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?`);
    const tokenStmt = db.prepare(`
      SELECT rowid FROM chunks_fts
      WHERE chunks_fts MATCH ? AND rowid IN (${candidateIds.map(() => "?").join(",")})
    `);
    const matchedWeight = new Map<number, number>();
    let totalWeight = 0;
    for (const token of ftsTokens) {
      const tokenQuery = `"${token.replace(/"/g, '""')}"*`;
      const { n: df } = dfStmt.get(tokenQuery) as { n: number };
      if (df === 0) continue; // a word no chunk contains cannot tell hits apart
      const idf = Math.log(1 + (totalChunks - df + 0.5) / (df + 0.5));
      totalWeight += idf;
      for (const row of tokenStmt.all(tokenQuery, ...candidateIds) as { rowid: number }[]) {
        matchedWeight.set(row.rowid, (matchedWeight.get(row.rowid) || 0) + idf);
      }
    }
    ftsRows = ftsRows.filter(
      (r) => (matchedWeight.get(r.rowid) || 0) >= totalWeight * FTS_MIN_IDF_COVERAGE
    );
  }

  // Step 1c: Reciprocal Rank Fusion — combine both result sets (1-based ranks)
  const rrfScores = new Map<number, number>();

  vecRows.forEach((r, i) => {
    rrfScores.set(r.rowid, (rrfScores.get(r.rowid) || 0) + 1 / (RRF_K + i + 1));
  });
  ftsRows.forEach((r, i) => {
    rrfScores.set(r.rowid, (rrfScores.get(r.rowid) || 0) + 1 / (RRF_K + i + 1));
  });

  if (rrfScores.size === 0) return [];

  // Use RRF scores for final ranking
  const allRowids = [...rrfScores.keys()];

  // Step 2: Hydrate with chunk + session + project data (filters pushed into SQL)
  const placeholders = allRowids.map(() => "?").join(",");
  const conditions: string[] = [`c.id IN (${placeholders})`, ...filterConditions];
  const queryParams: any[] = [...allRowids, ...filterParams];

  const hydrationSql = `
    SELECT
      c.id, c.session_id, c.chunk_index, c.role, c.content,
      c.timestamp, c.turn_start, c.turn_end, c.token_count,
      p.name AS project_name, p.path AS project_path,
      s.session_id AS session_uuid, s.branch, s.model, s.intent, s.turn_count
    FROM chunks c
    JOIN sessions s ON c.session_id = s.id
    JOIN projects p ON s.project_id = p.id
    WHERE ${conditions.join(" AND ")}
  `;

  const filtered = db.prepare(hydrationSql).all(...queryParams) as (ChunkRow & {
    project_name: string;
    project_path: string;
    session_uuid: string;
    branch: string | null;
    model: string | null;
    intent: string | null;
    turn_count: number;
  })[];

  // Step 3: Recency multiplier on the RRF score (optional, tunable)
  const recencyBoost = resolveRecencyBoost(params.recencyBoost);
  const recencyHalfLifeDays = resolveRecencyHalfLifeDays(params.recencyHalfLifeDays);
  let maxTs = NaN;
  if (recencyBoost > 0 && recencyHalfLifeDays > 0) {
    const row = db.prepare(`SELECT MAX(timestamp) AS max_ts FROM chunks`).get() as {
      max_ts: string | null;
    };
    maxTs = row.max_ts ? Date.parse(row.max_ts) : NaN;
  }

  const scored = filtered.map((row) => {
    const rrfScore = rrfScores.get(row.id) || 0;
    let multiplier = 1;
    if (Number.isFinite(maxTs) && row.timestamp) {
      const ts = Date.parse(row.timestamp);
      if (Number.isFinite(ts)) {
        const ageDays = Math.max(0, (maxTs - ts) / 86400000);
        multiplier = 1 + recencyBoost * Math.pow(2, -ageDays / recencyHalfLifeDays);
      }
    }
    return { row, boosted: rrfScore * multiplier };
  });

  // Step 4: Check adjacent chunks existence
  const hasAdjacentStmt = db.prepare(`
    SELECT 1 FROM chunks WHERE session_id = ? AND chunk_index = ? LIMIT 1
  `);

  // Step 5: Sort by boosted score, normalize to 0-1, slice to limit
  const maxScore = Math.max(...scored.map((s) => s.boosted), 0.001);
  scored.sort((a, b) => b.boosted - a.boosted);

  const results: SearchResult[] = scored.slice(0, params.limit).map(({ row, boosted }) => {
    const score = Math.round((boosted / maxScore) * 100) / 100;

    const hasBefore = hasAdjacentStmt.get(row.session_id, row.chunk_index - 1) !== undefined;
    const hasAfter = hasAdjacentStmt.get(row.session_id, row.chunk_index + 1) !== undefined;

    const turnStart = row.turn_start ?? "?";
    const turnEnd = row.turn_end ?? "?";
    const turn_range =
      turnStart === turnEnd ? `turn ${turnStart}` : `turns ${turnStart}-${turnEnd}`;

    return {
      ...row,
      score,
      has_more_before: hasBefore,
      has_more_after: hasAfter,
      turn_range,
    };
  });

  return results;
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
