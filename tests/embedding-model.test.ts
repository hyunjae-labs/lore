import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { SCHEMA_SQL, VEC_TABLE_SQL } from "../src/db/schema.js";
import {
  CONFIG,
  EMBEDDING_PRESETS,
  DEFAULT_EMBEDDING_MODEL,
  LEGACY_EMBEDDING_MODEL,
  getEmbeddingPreset,
  resolveRequestedEmbeddingModel,
  loadUserConfig,
  saveUserConfig,
} from "../src/config.js";
import { getDbEmbeddingPreset, getMeta, setMeta, META_EMBEDDING_MODEL } from "../src/db/meta.js";
import { upsertProject, upsertSession, insertChunkWithVector } from "../src/db/queries.js";

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  sqliteVec.load(db);
  db.exec(SCHEMA_SQL);
  db.exec(VEC_TABLE_SQL);
  return db;
}

/** A DB shaped like one built by lore <= 0.3.x: chunks, no meta table at all. */
function makeLegacyDb(): Database.Database {
  const db = makeDb();
  db.exec("DROP TABLE meta");
  const projectId = upsertProject(db, { dir_name: "-p", path: "/p", name: "p" });
  const sessionId = upsertSession(db, { project_id: projectId, session_id: "s1", jsonl_path: "/p/s1.jsonl" });
  insertChunkWithVector(db, {
    session_id: sessionId, chunk_index: 0, role: "turn", content: "hello",
    embedding: new Float32Array(384).fill(0.1),
  });
  return db;
}

let tempDir: string;
let savedEnv: string | undefined;

beforeEach(() => {
  tempDir = join(tmpdir(), `lore-embed-model-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tempDir, { recursive: true });
  process.env.LORE_DIR = tempDir;
  savedEnv = process.env.LORE_EMBED_MODEL;
  delete process.env.LORE_EMBED_MODEL;
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.LORE_DIR;
  if (savedEnv === undefined) delete process.env.LORE_EMBED_MODEL;
  else process.env.LORE_EMBED_MODEL = savedEnv;
  vi.restoreAllMocks();
});

describe("embedding presets", () => {
  it("keeps e5-small exactly as lore 0.3.x used it", () => {
    expect(EMBEDDING_PRESETS["e5-small"]).toMatchObject({
      modelId: "Xenova/multilingual-e5-small",
      dtype: "q8",
      pooling: "mean",
      queryPrefix: "query: ",
      passagePrefix: "passage: ",
      dimensions: 384,
      chunkTokens: 1000,
      batchSize: 32,
    });
  });

  it("defines granite-97m-r2 with fp32, CLS pooling, no prefixes, 2048 tokens, batch 1", () => {
    expect(EMBEDDING_PRESETS["granite-97m-r2"]).toMatchObject({
      modelId: "philipp-zettl/granite-embedding-97m-multilingual-r2-ONNX",
      dtype: "fp32",
      pooling: "cls",
      queryPrefix: "",
      passagePrefix: "",
      dimensions: 384,
      maxTokens: 2048,
      batchSize: 1,
    });
  });

  it("rejects unknown presets", () => {
    expect(() => getEmbeddingPreset("nope")).toThrow(/Unknown embedding model/);
  });
});

describe("resolveRequestedEmbeddingModel", () => {
  it("defaults to granite-97m-r2", () => {
    expect(DEFAULT_EMBEDDING_MODEL).toBe("granite-97m-r2");
    expect(resolveRequestedEmbeddingModel()).toBe("granite-97m-r2");
  });

  it("reads embedding_model from config.json", () => {
    saveUserConfig({ excluded_projects: [], embedding_model: "e5-small" });
    expect(resolveRequestedEmbeddingModel()).toBe("e5-small");
  });

  it("LORE_EMBED_MODEL overrides config.json", () => {
    saveUserConfig({ excluded_projects: [], embedding_model: "e5-small" });
    process.env.LORE_EMBED_MODEL = "granite-97m-r2";
    expect(resolveRequestedEmbeddingModel()).toBe("granite-97m-r2");
  });

  it("ignores unknown names with a stderr note", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.LORE_EMBED_MODEL = "bogus";
    saveUserConfig({ excluded_projects: [], embedding_model: "e5-small" });
    expect(resolveRequestedEmbeddingModel()).toBe("e5-small");
    expect(err.mock.calls.flat().join(" ")).toMatch(/bogus/);
  });

  it("config round-trip keeps embedding_model next to excluded_projects", () => {
    writeFileSync(join(tempDir, "config.json"), JSON.stringify({ excluded_projects: ["-x"], embedding_model: "e5-small" }));
    const cfg = loadUserConfig();
    cfg.excluded_projects.push("-y");
    saveUserConfig(cfg);
    expect(JSON.parse(readFileSync(join(tempDir, "config.json"), "utf-8"))).toEqual({
      excluded_projects: ["-x", "-y"],
      embedding_model: "e5-small",
    });
  });
});

describe("getDbEmbeddingPreset", () => {
  it("a legacy DB (chunks, no meta key) is e5-small even when granite is requested", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeLegacyDb();
    expect(getDbEmbeddingPreset(db).name).toBe(LEGACY_EMBEDDING_MODEL);
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("e5-small");
    // Mismatch hint points at the reembed command
    expect(err.mock.calls.flat().join(" ")).toMatch(/getlore reembed --model granite-97m-r2/);
  });

  it("a new, empty DB adopts the requested model", () => {
    const db = makeDb();
    expect(getDbEmbeddingPreset(db).name).toBe("granite-97m-r2");
    expect(getMeta(db, META_EMBEDDING_MODEL)).toBe("granite-97m-r2");
  });

  it("a new DB honours LORE_EMBED_MODEL", () => {
    process.env.LORE_EMBED_MODEL = "e5-small";
    const db = makeDb();
    expect(getDbEmbeddingPreset(db).name).toBe("e5-small");
  });

  it("the stored model wins over a different requested model, without failing", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeDb();
    setMeta(db, META_EMBEDDING_MODEL, "granite-97m-r2");
    process.env.LORE_EMBED_MODEL = "e5-small";
    expect(getDbEmbeddingPreset(db).name).toBe("granite-97m-r2");
    expect(err.mock.calls.flat().join(" ")).toMatch(/getlore reembed --model e5-small/);
  });

  it("once the DB has a model, later chunks do not change it", () => {
    const db = makeDb();
    expect(getDbEmbeddingPreset(db).name).toBe("granite-97m-r2");
    process.env.LORE_EMBED_MODEL = "e5-small";
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(getDbEmbeddingPreset(db).name).toBe("granite-97m-r2");
  });

  it("throws on an unknown stored model", () => {
    const db = makeDb();
    setMeta(db, META_EMBEDDING_MODEL, "future-model");
    expect(() => getDbEmbeddingPreset(db)).toThrow(/unknown embedding model "future-model"/);
  });
});

describe("the database path", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "lore-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("LORE_DB", undefined);
    vi.stubEnv("LORE_DIR", join(home, "data"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("is in LORE_DIR", () => {
    expect(CONFIG.dbPath).toBe(join(home, "data", "lore.db"));
  });

  it("stays where an earlier version put it", () => {
    mkdirSync(join(home, ".lore"));
    writeFileSync(join(home, ".lore", "lore.db"), "");
    expect(CONFIG.dbPath).toBe(join(home, ".lore", "lore.db"));

    mkdirSync(join(home, "data"));
    writeFileSync(join(home, "data", "lore.db"), "");
    expect(CONFIG.dbPath).toBe(join(home, "data", "lore.db"));
  });
});
