import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { SCHEMA_SQL, VEC_TABLE_SQL, FTS_TABLE_SQL } from "../src/db/schema.js";
import { EMBEDDING_PRESETS, type EmbeddingPreset } from "../src/config.js";
import { getMeta, setMeta, META_EMBEDDING_MODEL } from "../src/db/meta.js";
import { deleteSessionChunks, upsertProject, upsertSession, insertChunkWithVector, searchChunks, updateSessionMetadata } from "../src/db/queries.js";
import { reembed, REEMBED_TABLE, META_REEMBED_TARGET } from "../src/tools/reembed.js";
import type { Embedder } from "../src/embedder/index.js";

const N_CHUNKS = 7;

let tempDir: string;
let dbPath: string;

function openDb(path: string): Database.Database {
  const db = new Database(path);
  sqliteVec.load(db);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA_SQL);
  db.exec(VEC_TABLE_SQL);
  db.exec(FTS_TABLE_SQL);
  return db;
}

/** Legacy-style DB: N chunks with e5 vectors (all 0.5), no meta key. */
function seed(db: Database.Database): void {
  const projectId = upsertProject(db, { dir_name: "-p", path: "/p", name: "p" });
  const sessionId = upsertSession(db, { project_id: projectId, session_id: "s1", jsonl_path: "/gone/s1.jsonl" });
  for (let i = 0; i < N_CHUNKS; i++) {
    insertChunkWithVector(db, {
      session_id: sessionId, chunk_index: i, role: "turn", content: `chunk number ${i}`,
      embedding: new Float32Array(384).fill(0.5),
    });
  }
  updateSessionMetadata(db, { session_id: sessionId, indexed_offset: 1, indexed_at: "2026-01-01" });
}

/** Deterministic fake vector: one-hot on the chunk number found in the text. */
function fakeVector(text: string, dims: number): Float32Array {
  const v = new Float32Array(dims);
  const m = text.match(/(\d+)/);
  v[m ? Number(m[1]) % dims : 0] = 1;
  return v;
}

function fakeEmbedderFactory(opts: { failAfter?: number; seen?: string[] } = {}) {
  let calls = 0;
  return async (preset: EmbeddingPreset): Promise<Embedder> => ({
    preset,
    async embed(text) { return fakeVector(text, preset.dimensions); },
    async embedBatch(texts) {
      const out: Float32Array[] = [];
      for (const t of texts) {
        if (opts.failAfter !== undefined && calls >= opts.failAfter) throw new Error("simulated crash");
        calls++;
        opts.seen?.push(t);
        out.push(fakeVector(t, preset.dimensions));
      }
      return out;
    },
  });
}

function readVec(db: Database.Database, table: string, rowid: number): number[] {
  const row = db.prepare(`SELECT embedding FROM ${table} WHERE rowid = ?`).get(BigInt(rowid)) as { embedding: Buffer };
  return Array.from(new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4));
}

beforeEach(() => {
  tempDir = join(tmpdir(), `lore-reembed-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tempDir, { recursive: true });
  dbPath = join(tempDir, "lore.db");
  process.env.LORE_DIR = tempDir;
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.LORE_DIR;
  delete EMBEDDING_PRESETS["test-8d"];
  vi.restoreAllMocks();
});

describe("reembed", () => {
  it("re-embeds every chunk, swaps the vec table and records the model", async () => {
    const db = openDb(dbPath);
    seed(db);
    const seen: string[] = [];
    const lines: string[] = [];

    const result = await reembed(db, {
      model: "granite-97m-r2",
      dbPath,
      getEmbedder: fakeEmbedderFactory({ seen }),
      log: (l) => lines.push(l),
      pageSize: 3,
    });

    expect(result).toMatchObject({ model: "granite-97m-r2", previousModel: "e5-small", total: N_CHUNKS, embedded: N_CHUNKS, resumed: 0 });
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("granite-97m-r2");
    expect(getMeta(db, META_REEMBED_TARGET)).toBeNull();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(REEMBED_TABLE)).toBeUndefined();

    // Embedded from chunks.content with granite's (empty) passage prefix
    expect(seen).toEqual(Array.from({ length: N_CHUNKS }, (_, i) => `chunk number ${i}`));

    // New vectors are live and searchable
    const ids = (db.prepare("SELECT id FROM chunks ORDER BY id").all() as { id: number }[]).map((r) => r.id);
    expect(readVec(db, "vec_chunks", ids[3])[3]).toBe(1);
    expect((db.prepare("SELECT COUNT(*) c FROM vec_chunks").get() as { c: number }).c).toBe(N_CHUNKS);
    const hits = searchChunks(db, { queries: [{ text: "", embedding: fakeVector("4", 384) }], limit: 1 }).results;
    expect(hits[0].id).toBe(ids[4]);

    // Sessions and chunks untouched
    expect((db.prepare("SELECT COUNT(*) c FROM chunks").get() as { c: number }).c).toBe(N_CHUNKS);
    expect((db.prepare("SELECT COUNT(*) c FROM sessions").get() as { c: number }).c).toBe(1);

    // Progress lines on stdout-style log
    expect(lines.some((l) => /7\/7 \(100\.0%\)/.test(l))).toBe(true);
    expect(lines.some((l) => /ETA/.test(l))).toBe(true);
    db.close();
  });

  it("backs up the DB first, including WAL contents", async () => {
    const db = openDb(dbPath);
    seed(db); // stays in the WAL (no checkpoint)
    const result = await reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory(), log: () => {} });

    expect(result.backupPath).toMatch(/lore\.db\.bak-reembed-\d{8}-\d{6}$/);
    expect(existsSync(result.backupPath!)).toBe(true);
    const backup = new Database(result.backupPath!, { readonly: true });
    sqliteVec.load(backup);
    expect((backup.prepare("SELECT COUNT(*) c FROM chunks").get() as { c: number }).c).toBe(N_CHUNKS);
    // Backup still has the old vectors and no model key
    const firstId = (backup.prepare("SELECT MIN(id) id FROM chunks").get() as { id: number }).id;
    expect(readVec(backup, "vec_chunks", firstId)[0]).toBeCloseTo(0.5);
    backup.close();
    db.close();
  });

  it("an interrupted run leaves the old index live, and a re-run resumes", async () => {
    const db = openDb(dbPath);
    seed(db);

    await expect(
      reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory({ failAfter: 4 }), log: () => {}, pageSize: 2 })
    ).rejects.toThrow("simulated crash");

    // Old vectors and model still in place
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("e5-small");
    const firstId = (db.prepare("SELECT MIN(id) id FROM chunks").get() as { id: number }).id;
    expect(readVec(db, "vec_chunks", firstId)[0]).toBeCloseTo(0.5);
    expect((db.prepare("SELECT COUNT(*) c FROM vec_chunks").get() as { c: number }).c).toBe(N_CHUNKS);
    // Partial progress kept in the staging table
    expect((db.prepare(`SELECT COUNT(*) c FROM ${REEMBED_TABLE}`).get() as { c: number }).c).toBe(4);
    expect(getMeta(db, META_REEMBED_TARGET)).toBe("granite-97m-r2");

    const seen: string[] = [];
    const result = await reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory({ seen }), log: () => {} });
    expect(result.resumed).toBe(4);
    expect(result.embedded).toBe(N_CHUNKS - 4);
    expect(seen).toEqual(["chunk number 4", "chunk number 5", "chunk number 6"]);
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("granite-97m-r2");
    expect((db.prepare("SELECT COUNT(*) c FROM vec_chunks").get() as { c: number }).c).toBe(N_CHUNKS);
    db.close();
  });

  it("does not resume a staging table built for another model", async () => {
    const db = openDb(dbPath);
    seed(db);
    await expect(
      reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory({ failAfter: 3 }), log: () => {} })
    ).rejects.toThrow();

    const seen: string[] = [];
    const result = await reembed(db, { model: "e5-small", dbPath, getEmbedder: fakeEmbedderFactory({ seen }), log: () => {} });
    expect(result.resumed).toBe(0);
    expect(result.embedded).toBe(N_CHUNKS);
    // e5 passage prefix applied
    expect(seen[0]).toBe("passage: chunk number 0");
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("e5-small");
    db.close();
  });

  it("recreates vec_chunks with the target model's dimension", async () => {
    EMBEDDING_PRESETS["test-8d"] = { ...EMBEDDING_PRESETS["granite-97m-r2"], name: "test-8d", dimensions: 8 };
    const db = openDb(dbPath);
    seed(db);
    await reembed(db, { model: "test-8d", dbPath, getEmbedder: fakeEmbedderFactory(), log: () => {} });
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_chunks'").get() as { sql: string }).sql;
    expect(sql).toMatch(/FLOAT\[8\]/);
    const firstId = (db.prepare("SELECT MIN(id) id FROM chunks").get() as { id: number }).id;
    expect(readVec(db, "vec_chunks", firstId)).toHaveLength(8);
    db.close();
  });

  it("is safe to re-run after it finished", async () => {
    const db = openDb(dbPath);
    seed(db);
    await reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory(), log: () => {} });
    const again = await reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory(), log: () => {} });
    expect(again).toMatchObject({ previousModel: "granite-97m-r2", total: N_CHUNKS, embedded: N_CHUNKS, resumed: 0 });
    expect((db.prepare("SELECT COUNT(*) c FROM vec_chunks").get() as { c: number }).c).toBe(N_CHUNKS);
    expect(readdirSync(tempDir).filter((f) => f.includes(".bak-reembed-")).length).toBeGreaterThanOrEqual(1);
    db.close();
  });

  it("works on a DB that already records a model", async () => {
    const db = openDb(dbPath);
    seed(db);
    setMeta(db, META_EMBEDDING_MODEL, "granite-97m-r2");
    const result = await reembed(db, { model: "e5-small", dbPath: ":memory:", getEmbedder: fakeEmbedderFactory(), log: () => {} });
    expect(result.previousModel).toBe("granite-97m-r2");
    expect(result.backupPath).toBeNull();
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("e5-small");
    db.close();
  });

  it("does not give a new chunk the vector of a deleted one after an interruption", async () => {
    const db = openDb(dbPath);
    seed(db);
    await expect(
      reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory({ failAfter: N_CHUNKS - 1 }), log: () => {} })
    ).rejects.toThrow();

    const { id: sessionId } = db.prepare("SELECT id FROM sessions").get() as { id: number };
    deleteSessionChunks(db, sessionId);
    const reused = insertChunkWithVector(db, {
      session_id: sessionId, chunk_index: 0, role: "turn", content: "chunk number 50", embedding: new Float32Array(384).fill(0.5),
    });
    expect(reused).toBe(1);

    const result = await reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory(), log: () => {} });
    expect(result).toMatchObject({ resumed: 0, embedded: 1 });
    expect(readVec(db, "vec_chunks", reused)[50]).toBe(1);
    db.close();
  });

  it("replaces a model that this version does not know", async () => {
    const db = openDb(dbPath);
    seed(db);
    setMeta(db, META_EMBEDDING_MODEL, "future-model");
    const result = await reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory(), log: () => {} });
    expect(result.previousModel).toBe("future-model");
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("granite-97m-r2");
    db.close();
  });

  it("keeps one backup however often it is interrupted, and every backup of a finished run", async () => {
    const db = openDb(dbPath);
    seed(db);
    const backups = () => readdirSync(tempDir).filter((f) => f.includes(".bak-reembed-"));
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    try {
      const run = (failAfter?: number) => {
        vi.setSystemTime(Date.now() + 60_000); // the name of a backup has its time
        return reembed(db, { model: "granite-97m-r2", dbPath, getEmbedder: fakeEmbedderFactory({ failAfter }), log: () => {} });
      };
      await expect(run(2)).rejects.toThrow();
      await expect(run(2)).rejects.toThrow();
      expect(backups()).toHaveLength(1);
      const done = await run();
      expect(backups().map((f) => join(tempDir, f))).toEqual([done.backupPath]);
      await run();
      expect(backups()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });
});
