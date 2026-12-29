import type Database from "better-sqlite3";
import { CONFIG } from "../config.js";
import { getEmbedder } from "../embedder/index.js";
import { getDbEmbeddingPreset } from "../db/meta.js";
import { getIndexedSessionCount, vectorSearch } from "../db/queries.js";
import type { SearchResult } from "../db/queries.js";
import { toolResult, toolError } from "./helpers.js";

export interface SearchParams {
  query: string;
  project?: string;
  session?: string;
  branch?: string;
  after?: string;
  before?: string;
  limit?: number;
}

interface SearchResponse {
  status: "ok";
  query?: string;
  query_time_ms?: number;
  total_indexed_sessions?: number;
  mode?: "hybrid" | "fts_fallback";
  warning?: string;
  result_count?: number;
  results?: FormattedResult[];
}

interface FormattedResult {
  chunk_id: number;
  score: number;
  content: string;
  role: string;
  session_id: string;
  project: string;
  project_name: string;
  branch: string | null;
  timestamp: string | null;
  model: string | null;
  intent: string | null;
  turn_range: string;
  has_more_before: boolean;
  has_more_after: boolean;
}

function formatResult(r: SearchResult): FormattedResult {
  return {
    chunk_id: r.id,
    score: r.score,
    content: r.content,
    role: r.role,
    session_id: r.session_uuid,
    project: r.project_path,
    project_name: r.project_name,
    branch: r.branch,
    timestamp: r.timestamp,
    model: r.model,
    intent: r.intent,
    turn_range: r.turn_range,
    has_more_before: r.has_more_before,
    has_more_after: r.has_more_after,
  };
}


const DATE_FORMAT = /^\d{4}-\d{2}(-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?$/;

/**
 * A date filter as the UTC form that timestamps are stored in: they are compared as
 * text. Without a time zone it is UTC. Null when it is not a date.
 */
function toUtc(value: string): string | null {
  const text = value.trim().toUpperCase().replace(" ", "T");
  if (!DATE_FORMAT.test(text)) return null;
  const hasZone = !text.includes("T") || /(Z|[+-]\d{2}:?\d{2})$/.test(text);
  const ms = Date.parse(hasZone ? text : text + "Z");
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export async function handleSearch(
  db: Database.Database,
  params: SearchParams
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const startTime = Date.now();

  // 1. Validate query
  if (!params.query || params.query.trim().length === 0) {
    return toolError("query parameter is required and must be non-empty");
  }

  const after = params.after ? toUtc(params.after) : undefined;
  const before = params.before ? toUtc(params.before) : undefined;
  if (after === null || before === null) {
    return toolError(
      `${after === null ? "after" : "before"} must be a date such as 2026-01-31 or 2026-01-31T09:00:00+09:00`
    );
  }

  // 2. Clamp limit
  const limit = Math.min(
    params.limit ?? CONFIG.searchDefaultLimit,
    CONFIG.searchMaxLimit
  );

  // 3. Check if we have any indexed data
  const indexedCount = getIndexedSessionCount(db);

  // 4. Embed the query with the model this DB was built with (and its prefix).
  //    If the embedder cannot load or fails while embedding, degrade to
  //    keyword-only (FTS5) search instead of failing the whole query.
  let embedding: Float32Array | null = null;
  let warning: string | undefined;
  try {
    const preset = getDbEmbeddingPreset(db);
    const embedder = await getEmbedder(preset);
    embedding = await embedder.embed(preset.queryPrefix + params.query);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[lore] Embedding failed, falling back to FTS5 keyword search: ${reason}`);
    warning = "Semantic embedding unavailable; results are from keyword (FTS5) search only.";
  }

  // 5. Hybrid search (vector + FTS5/BM25 with RRF), or FTS5-only fallback
  const results = vectorSearch(db, {
    embedding,
    query: params.query,
    limit,
    projectName: params.project,
    sessionId: params.session,
    branch: params.branch,
    after,
    before,
  });

  // 6. Format results
  const formatted = results.map(formatResult);

  const queryTimeMs = Date.now() - startTime;

  const response: SearchResponse = {
    status: "ok",
    query: params.query,
    query_time_ms: queryTimeMs,
    total_indexed_sessions: indexedCount,
    mode: embedding ? "hybrid" : "fts_fallback",
    ...(warning ? { warning } : {}),
    result_count: formatted.length,
    results: formatted,
  };

  return toolResult(response);
}
