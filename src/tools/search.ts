import type Database from "better-sqlite3";
import { CONFIG } from "../config.js";
import { getEmbedder } from "../embedder/index.js";
import { getDbEmbeddingPreset } from "../db/meta.js";
import { getIndexedSessionCount, searchChunks } from "../db/queries.js";
import type { SearchResult } from "../db/queries.js";
import { excerpt } from "./excerpt.js";
import { toolResult, toolError } from "./helpers.js";

export interface SearchParams {
  query: string;
  /** Other wordings of the same question. */
  other_queries?: string[];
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
  /** The part of the passage that fits; get_context has all of it. */
  content: string;
  session_id: string;
  project: string;
  branch: string | null;
  timestamp: string | null;
  turn_range: string;
  has_more_before: boolean;
  has_more_after: boolean;
}

/** Characters of a passage in a result. The best ones get more: there the answer often is. */
const EXCERPT = 450;
const LONG_EXCERPT = 900;
const LONG_EXCERPTS = 2;

function formatResult(r: SearchResult, content: string): FormattedResult {
  return {
    chunk_id: r.id,
    score: r.score,
    content,
    session_id: r.session_uuid,
    project: r.project_path,
    branch: r.branch,
    timestamp: r.timestamp,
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

  // 4. Embed the queries with the model this DB was built with (and its prefix).
  //    If the embedder cannot load or fails while embedding, degrade to
  //    keyword-only (FTS5) search instead of failing the whole query.
  const queries = [...new Set([params.query, ...(params.other_queries ?? [])].map((query) => query.trim()))].filter(Boolean);
  let embeddings: Float32Array[] | null = null;
  let warning: string | undefined;
  try {
    const preset = getDbEmbeddingPreset(db);
    const embedder = await getEmbedder(preset);
    embeddings = await embedder.embedBatch(queries.map((query) => preset.queryPrefix + query));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[lore] Embedding failed, falling back to FTS5 keyword search: ${reason}`);
    warning = "Semantic embedding unavailable; results are from keyword (FTS5) search only.";
  }

  // 5. Hybrid search (vectors + BM25 with RRF), or BM25 only as the fallback
  const { results, words } = searchChunks(db, {
    queries: queries.map((text, i) => ({ text, embedding: embeddings?.[i] })),
    limit: limit * 2,
    projectName: params.project,
    sessionId: params.session,
    branch: params.branch,
    after,
    before,
  });

  // 6. Format results. Passages with a text in common (a skill, a repeated request) differ only
  //    elsewhere: when the same part of them fits, it is shown once.
  const formatted: FormattedResult[] = [];
  const shown = new Set<string>();
  for (const r of results) {
    if (formatted.length === limit) break;
    const part = excerpt(r.content, words, EXCERPT);
    if (shown.has(part)) continue;
    shown.add(part);
    formatted.push(formatResult(r, formatted.length < LONG_EXCERPTS ? excerpt(r.content, words, LONG_EXCERPT) : part));
  }

  const queryTimeMs = Date.now() - startTime;

  const response: SearchResponse = {
    status: "ok",
    query: params.query,
    query_time_ms: queryTimeMs,
    total_indexed_sessions: indexedCount,
    mode: embeddings ? "hybrid" : "fts_fallback",
    ...(warning ? { warning } : {}),
    result_count: formatted.length,
    results: formatted,
  };

  return toolResult(response);
}
