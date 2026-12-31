import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { SCHEMA_SQL, VEC_TABLE_SQL, FTS_TABLE_SQL } from "../src/db/schema.js";
import { createCjkIndex } from "../src/db/cjk.js";
import {
  upsertProject,
  upsertSession,
  insertChunkWithVector,
  updateSessionMetadata,
} from "../src/db/queries.js";
import { handleSearch } from "../src/tools/search.js";
import { getEmbedder } from "../src/embedder/index.js";
import { setMeta, META_EMBEDDING_MODEL } from "../src/db/meta.js";

// ── helpers ────────────────────────────────────────────────────────────────

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  sqliteVec.load(db);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA_SQL);
  db.exec(VEC_TABLE_SQL);
  db.exec(FTS_TABLE_SQL);
  createCjkIndex(db);
  return db;
}

/**
 * Insert a project + session that is marked as indexed, plus one chunk with a
 * known embedding. Returns the internal session row id.
 */
function seedIndexedSession(
  db: Database.Database,
  opts: {
    projectDirName: string;
    projectName: string;
    projectPath: string;
    sessionUuid: string;
    branch?: string;
    model?: string;
    intent?: string;
    chunkContent: string;
    embedding: Float32Array;
    timestamp?: string;
  }
): number {
  const projectId = upsertProject(db, {
    dir_name: opts.projectDirName,
    path: opts.projectPath,
    name: opts.projectName,
  });

  const sessionDbId = upsertSession(db, {
    project_id: projectId,
    session_id: opts.sessionUuid,
    jsonl_path: `${opts.projectPath}/${opts.sessionUuid}.jsonl`,
    branch: opts.branch ?? "main",
    model: opts.model ?? "claude-3-5-sonnet",
    intent: opts.intent ?? "test intent",
  });

  insertChunkWithVector(db, {
    session_id: sessionDbId,
    chunk_index: 0,
    role: "user",
    content: opts.chunkContent,
    embedding: opts.embedding,
    timestamp: opts.timestamp ?? "2024-01-10T10:00:00.000Z",
  });

  // Mark as indexed
  updateSessionMetadata(db, {
    session_id: sessionDbId,
    indexed_offset: 100,
    indexed_at: new Date().toISOString(),
  });

  return sessionDbId;
}

// ── module mocks ──────────────────────────────────────────────────────────

// Mock the embedder so tests run fast (no real model download)
vi.mock("../src/embedder/index.js", () => ({
  getEmbedder: vi.fn().mockResolvedValue({
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => new Float32Array(384).fill(0.9))),
  }),
}));

// Mock scanner so empty-index auto-index path doesn't touch the filesystem
vi.mock("../src/indexer/scanner.js", () => ({
  scanProjects: vi.fn().mockReturnValue([]),
  scanSessions: vi.fn().mockReturnValue([]),
  needsReindex: vi.fn().mockReturnValue("skip"),
}));

// ── tests ──────────────────────────────────────────────────────────────────

describe("handleSearch", () => {
  let db: Database.Database;
  let tempLoreDir: string;

  beforeEach(() => {
    db = makeDb();
    // Provide a real LORE_DIR so acquireLock() in handleIndex has a place to write
    tempLoreDir = join(tmpdir(), `lore-search-test-${Date.now()}`);
    mkdirSync(tempLoreDir, { recursive: true });
    process.env.LORE_DIR = tempLoreDir;
  });

  afterEach(() => {
    db.close();
    rmSync(tempLoreDir, { recursive: true, force: true });
    delete process.env.LORE_DIR;
  });

  // ── 1. Basic search returns results with correct format ─────────────────

  it("returns results with correct format fields", async () => {
    seedIndexedSession(db, {
      projectDirName: "-Users-test-myapp",
      projectName: "myapp",
      projectPath: "/Users/test/myapp",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-111111111111",
      chunkContent: "How to implement authentication with JWT",
      embedding: new Float32Array(384).fill(0.9),
    });

    const response = await handleSearch(db, { query: "authentication" });

    expect(response.content).toHaveLength(1);
    expect(response.content[0].type).toBe("text");

    const parsed = JSON.parse(response.content[0].text);
    expect(parsed.status).toBe("ok");
    expect(parsed.query).toBe("authentication");
    expect(typeof parsed.query_time_ms).toBe("number");
    expect(typeof parsed.total_indexed_sessions).toBe("number");
    expect(typeof parsed.result_count).toBe("number");
    expect(Array.isArray(parsed.results)).toBe(true);

    if (parsed.results.length > 0) {
      const r = parsed.results[0];
      expect(typeof r.chunk_id).toBe("number");
      expect(typeof r.score).toBe("number");
      expect(typeof r.content).toBe("string");
      expect(typeof r.session_id).toBe("string");
      expect(typeof r.project).toBe("string");
      // branch can be string or null
      expect(typeof r.turn_range).toBe("string");
      expect(typeof r.has_more_before).toBe("boolean");
      expect(typeof r.has_more_after).toBe("boolean");
    }
  });

  // ── 2. Empty index returns ok with zero results ────────────────────

  it("returns ok with zero results when no sessions are indexed", async () => {
    const response = await handleSearch(db, {
      query: "something",
    });

    const parsed = JSON.parse(response.content[0].text);
    expect(parsed.status).toBe("ok");
    expect(parsed.result_count).toBe(0);
  });

  // ── 3. Project filter works ─────────────────────────────────────────────

  it("filters results by project name", async () => {
    // Two projects with similar embeddings
    seedIndexedSession(db, {
      projectDirName: "-Users-test-alpha",
      projectName: "alpha",
      projectPath: "/Users/test/alpha",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-222222222222",
      chunkContent: "Alpha project content about deployment",
      embedding: new Float32Array(384).fill(0.9),
    });

    seedIndexedSession(db, {
      projectDirName: "-Users-test-beta",
      projectName: "beta",
      projectPath: "/Users/test/beta",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-333333333333",
      chunkContent: "Beta project content about deployment",
      embedding: new Float32Array(384).fill(0.85),
    });

    const response = await handleSearch(db, {
      query: "deployment",
      project: "alpha",
    });

    const parsed = JSON.parse(response.content[0].text);
    expect(parsed.status).toBe("ok");

    // All returned results should belong to project "alpha"
    for (const r of parsed.results) {
      expect(r.project).toContain("alpha");
    }
  });

  // ── 4. Limit is respected ───────────────────────────────────────────────

  it("respects the limit parameter", async () => {
    // Insert 5 sessions with varying embeddings
    for (let i = 0; i < 5; i++) {
      const val = 0.5 + i * 0.05; // 0.50, 0.55, 0.60, 0.65, 0.70
      seedIndexedSession(db, {
        projectDirName: `-Users-test-proj${i}`,
        projectName: `proj${i}`,
        projectPath: `/Users/test/proj${i}`,
        sessionUuid: `aaaaaaaa-bbbb-cccc-dddd-${String(i).padStart(12, "0")}`,
        chunkContent: `Content for session ${i}`,
        embedding: new Float32Array(384).fill(val),
      });
    }

    const response = await handleSearch(db, { query: "content", limit: 2 });

    const parsed = JSON.parse(response.content[0].text);
    expect(parsed.status).toBe("ok");
    expect(parsed.results.length).toBeLessThanOrEqual(2);
  });

  // ── 5. Query is required ────────────────────────────────────────────────

  it("returns error when query is missing", async () => {
    const response = await handleSearch(db, { query: "" });
    const result = JSON.parse(response.content[0].text);
    expect(result.error).toMatch(/query/i);
  });

  // ── 6. Limit is capped at searchMaxLimit ───────────────────────────────

  it("caps limit at CONFIG.searchMaxLimit (50)", async () => {
    seedIndexedSession(db, {
      projectDirName: "-Users-test-cap",
      projectName: "cap",
      projectPath: "/Users/test/cap",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-444444444444",
      chunkContent: "Content for limit cap test",
      embedding: new Float32Array(384).fill(0.7),
    });

    // Should not throw even with a huge limit
    const response = await handleSearch(db, { query: "content", limit: 9999 });
    const parsed = JSON.parse(response.content[0].text);
    expect(parsed.status).toBe("ok");
    // result_count <= 50 (only 1 session anyway, but cap logic is exercised)
    expect(parsed.result_count).toBeLessThanOrEqual(50);
  });

  // ── 7. Query is embedded with the DB's model ──────────────────────────

  it("embeds the query with the DB's model and prefix (legacy DB → e5 'query: ')", async () => {
    seedIndexedSession(db, {
      projectDirName: "-Users-test-legacy",
      projectName: "legacy",
      projectPath: "/Users/test/legacy",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-555555555555",
      chunkContent: "legacy content",
      embedding: new Float32Array(384).fill(0.9),
    });
    process.env.LORE_EMBED_MODEL = "granite-97m-r2";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.mocked(getEmbedder).mockClear();
      await handleSearch(db, { query: "legacy" });
      const embedder = await vi.mocked(getEmbedder).mock.results[0].value;
      expect(vi.mocked(getEmbedder).mock.calls[0][0]?.name).toBe("e5-small");
      expect(vi.mocked(embedder.embedBatch)).toHaveBeenLastCalledWith(["query: legacy"]);
    } finally {
      process.env.LORE_EMBED_MODEL = "e5-small";
      errSpy.mockRestore();
    }
  });

  it("uses granite with no prefix when the DB was built with it", async () => {
    setMeta(db, META_EMBEDDING_MODEL, "granite-97m-r2");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.mocked(getEmbedder).mockClear();
      await handleSearch(db, { query: "카톡 설정" });
      const embedder = await vi.mocked(getEmbedder).mock.results[0].value;
      expect(vi.mocked(getEmbedder).mock.calls[0][0]?.name).toBe("granite-97m-r2");
      expect(vi.mocked(embedder.embedBatch)).toHaveBeenLastCalledWith(["카톡 설정"]);
    } finally {
      errSpy.mockRestore();
    }
  });

  // ── 8. Hybrid mode indicator on normal search ───────────────────────────

  it("reports mode: hybrid when embedding succeeds", async () => {
    seedIndexedSession(db, {
      projectDirName: "-Users-test-hybrid-mode",
      projectName: "hybrid-mode",
      projectPath: "/Users/test/hybrid-mode",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-666666666666",
      chunkContent: "deployment rollout checklist",
      embedding: new Float32Array(384).fill(0.9),
    });

    const response = await handleSearch(db, { query: "deployment rollout" });
    const parsed = JSON.parse(response.content[0].text);
    expect(parsed.status).toBe("ok");
    expect(parsed.mode).toBe("hybrid");
    expect(parsed.warning).toBeUndefined();
  });

  // ── 9. FTS-only fallback when the embedder cannot initialize ────────────

  it("falls back to FTS5 search when the embedder fails to initialize", async () => {
    seedIndexedSession(db, {
      projectDirName: "-Users-test-fallback-init",
      projectName: "fallback-init",
      projectPath: "/Users/test/fallback-init",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-777777777777",
      chunkContent: "deployment pipeline rollout checklist",
      embedding: new Float32Array(384).fill(0.9),
    });
    vi.mocked(getEmbedder).mockRejectedValueOnce(new Error("model load failed"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await handleSearch(db, { query: "deployment pipeline rollout" });
      const parsed = JSON.parse(response.content[0].text);
      expect(parsed.status).toBe("ok");
      expect(parsed.mode).toBe("fts_fallback");
      expect(parsed.warning).toMatch(/keyword|FTS/i);
      expect(parsed.result_count).toBeGreaterThanOrEqual(1);
      expect(parsed.results[0].content).toContain("deployment pipeline rollout");
    } finally {
      errSpy.mockRestore();
    }
  });

  // ── 10. FTS-only fallback when embedding throws ─────────────────────────

  it("falls back to FTS5 search when embedding throws", async () => {
    seedIndexedSession(db, {
      projectDirName: "-Users-test-fallback-throw",
      projectName: "fallback-throw",
      projectPath: "/Users/test/fallback-throw",
      sessionUuid: "aaaaaaaa-bbbb-cccc-dddd-888888888888",
      chunkContent: "retry queue backoff checkpoint",
      embedding: new Float32Array(384).fill(0.9),
    });
    vi.mocked(getEmbedder).mockResolvedValueOnce({
      embedBatch: vi.fn().mockRejectedValue(new Error("onnx runtime failure")),
    } as any);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await handleSearch(db, { query: "retry queue backoff" });
      const parsed = JSON.parse(response.content[0].text);
      expect(parsed.status).toBe("ok");
      expect(parsed.mode).toBe("fts_fallback");
      expect(parsed.result_count).toBe(1);
      expect(parsed.results[0].content).toContain("retry queue backoff");
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("several wordings and excerpts", () => {
  const passage = (id: number, chunkContent: string) => ({
    projectDirName: "-p", projectName: "/p", projectPath: "/p", sessionUuid: `s${id}`, chunkContent,
    embedding: new Float32Array(384).fill(0.1),
  });

  it("searches all wordings at once, each once, and returns one list", async () => {
    const db = makeDb();
    try {
      seedIndexedSession(db, passage(1, "the payment webhook arrives twice"));
      seedIndexedSession(db, passage(2, "duplicate delivery of events"));
      for (let i = 3; i < 60; i++) seedIndexedSession(db, passage(i, `something else ${i}`)); // by meaning all are alike
      vi.mocked(getEmbedder).mockClear();
      const { results } = JSON.parse(
        (await handleSearch(db, { query: "webhook", other_queries: ["duplicate delivery", " webhook ", ""], limit: 3 })).content[0].text
      );
      const sessions = results.map((r: { session_id: string }) => r.session_id);
      expect(sessions).toEqual(expect.arrayContaining(["s1", "s2"]));
      expect(sessions).toHaveLength(3);
      const embedder = await vi.mocked(getEmbedder).mock.results[0].value;
      expect(vi.mocked(embedder.embedBatch)).toHaveBeenLastCalledWith(["query: webhook", "query: duplicate delivery"]);
    } finally {
      db.close();
    }
  });

  it("shows the part that fits, with more room for the two best", async () => {
    const db = makeDb();
    try {
      for (let i = 1; i <= 3; i++) seedIndexedSession(db, passage(i, `${"filler text ".repeat(200)}hugepages here, case ${i} ${"more of it ".repeat(200)}`));
      const { results } = JSON.parse((await handleSearch(db, { query: "hugepages" })).content[0].text);
      const lengths = results.map((r: { content: string }) => r.content.length);
      for (const r of results) expect(r.content).toContain("hugepages here");
      expect(lengths[0]).toBeGreaterThan(850);
      expect(lengths[1]).toBeGreaterThan(850);
      expect(lengths[2]).toBeLessThan(460);
    } finally {
      db.close();
    }
  });

  it("shows a part that several passages have in common once, and fills the list with others", async () => {
    const db = makeDb();
    try {
      const skill = `hugepages guide ${"the same instructions ".repeat(100)}`;
      for (let i = 1; i <= 5; i++) seedIndexedSession(db, passage(i, `${skill} request number ${i} about topic${i}`));
      for (let i = 6; i <= 8; i++) seedIndexedSession(db, passage(i, `another passage ${i}`));
      const found = async (query: string) =>
        JSON.parse((await handleSearch(db, { query, limit: 4 })).content[0].text).results.map((r: { session_id: string }) => r.session_id);
      const common = await found("hugepages guide");
      expect(common).toHaveLength(4);
      expect(common.filter((id: string) => Number(id.slice(1)) <= 5)).toHaveLength(1);
      expect((await found("topic3"))[0]).toBe("s3"); // what differs is found
    } finally {
      db.close();
    }
  });
});

describe("date filters", () => {
  const search = async (filter: { after?: string; before?: string }) => {
    const db = makeDb();
    try {
      seedIndexedSession(db, {
        projectDirName: "-p", projectName: "p", projectPath: "/p", sessionUuid: "s",
        chunkContent: "redis cache", embedding: new Float32Array(384).fill(0.1), timestamp: "2026-03-28T20:00:00.000Z",
      });
      return JSON.parse((await handleSearch(db, { query: "redis cache", ...filter })).content[0].text);
    } finally {
      db.close();
    }
  };

  it.each([
    [{ after: "2026-03-29T00:00:00+09:00" }, 1], // 15:00 UTC on the 28th
    [{ before: "2026-03-29T04:00:00+09:00" }, 0], // 19:00 UTC on the 28th
    [{ after: "2026-03-28" }, 1],
    [{ after: "2026-03-29" }, 0],
    [{ before: "2026-03-28" }, 0],
    [{ after: "2026-03-28T19:00", before: "2026-03-28 21:00:00" }, 1], // UTC
  ])("%j finds %i", async (filter, count) => {
    expect((await search(filter)).result_count).toBe(count);
  });

  it.each(["yesterday", "March 28", "2026-13-01"])("%s is an error", async (value) => {
    expect((await search({ after: value })).error).toContain("after must be a date");
    expect((await search({ before: value })).error).toContain("before must be a date");
  });
});
