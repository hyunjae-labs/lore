import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { loadUserConfig, saveUserConfig } from "../src/config.js";
import { SCHEMA_SQL, VEC_TABLE_SQL } from "../src/db/schema.js";
import { getIndexProgress, handleIndex, waitForIndexComplete } from "../src/tools/index-tool.js";
import type { IndexParams } from "../src/tools/index-tool.js";
import { agyReplyPayload, agyUserPayload, writeAgyConversation, writeAgySummaries } from "./helpers/agy-fixture.js";

// These tests are about what stays in the index, so the vectors are fake.
const embedBatch = vi.hoisted(() => vi.fn());
vi.mock("../src/embedder/index.js", () => ({
  getEmbedder: async (preset: unknown) => ({ preset, embedBatch }),
}));

const PROJECT = "-Users-mina-shop";
let root: string;
let db: Database.Database;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-archive-test-"));
  process.env.LORE_DIR = join(root, "lore");
  process.env.CLAUDE_PROJECTS_DIR = join(root, "projects");
  process.env.CODEX_SESSIONS_DIR = join(root, "codex");
  process.env.AGY_DIR = join(root, "agy");
  mkdirSync(join(root, "projects", PROJECT), { recursive: true });
  saveUserConfig({ excluded_projects: [] });
  embedBatch.mockReset();
  embedBatch.mockImplementation(async (texts: string[]) => texts.map(() => new Float32Array(384).fill(0.1)));

  db = new Database(":memory:");
  sqliteVec.load(db);
  db.exec(SCHEMA_SQL);
  db.exec(VEC_TABLE_SQL);
});

afterEach(() => {
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  expect(count("vec_chunks")).toBe(count("chunks"));
  db.close();
  rmSync(root, { recursive: true, force: true });
  for (const name of ["LORE_DIR", "CLAUDE_PROJECTS_DIR", "CODEX_SESSIONS_DIR", "AGY_DIR"]) delete process.env[name];
});

const file = (id: string) => join(root, "projects", PROJECT, `${id}.jsonl`);

/** Two transcript lines: a question and its answer. */
function exchange(question: string, answer: string): string {
  const timestamp = "2026-01-01T10:00:00.000Z";
  return [
    { type: "user", timestamp, message: { role: "user", content: question } },
    { type: "assistant", timestamp, message: { role: "assistant", content: [{ type: "text", text: answer }] } },
  ].map((entry) => JSON.stringify(entry) + "\n").join("");
}

async function index(params: IndexParams = {}): Promise<void> {
  await handleIndex(db, params);
  await waitForIndexComplete();
}

/** Everything the index holds of a conversation. */
function stored(id: string): string {
  const rows = db
    .prepare("SELECT c.content FROM chunks c JOIN sessions s ON s.id = c.session_id WHERE s.session_id = ? ORDER BY c.chunk_index")
    .all(id) as Array<{ content: string }>;
  return rows.map((row) => row.content).join("\n");
}

describe("the index outlives the transcripts", () => {
  it("keeps a conversation whose transcript was deleted", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    writeFileSync(file("queue"), exchange("Which queue?", "We chose SQS."));
    await index();

    unlinkSync(file("cache"));
    await index();

    expect(stored("cache")).toContain("We chose Redis.");
    expect(stored("queue")).toContain("We chose SQS.");
  });

  it("keeps the conversations of a project whose folder is empty, and then gone", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    await index();

    unlinkSync(file("cache"));
    await index();
    rmSync(join(root, "projects"), { recursive: true });
    await index();

    expect(stored("cache")).toContain("We chose Redis.");
  });

  it("rebuild reads the transcripts on disk again and keeps the other conversations", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    writeFileSync(file("queue"), exchange("Which queue?", "We chose SQS."));
    await index();

    unlinkSync(file("cache"));
    db.prepare("UPDATE chunks SET content = 'damaged' WHERE session_id = (SELECT id FROM sessions WHERE session_id = 'queue')").run();
    await index({ mode: "rebuild" });

    expect(stored("cache")).toContain("We chose Redis.");
    expect(stored("queue")).toBe("User: Which queue?\n\nAssistant: We chose SQS.");
  });

  it("rebuild keeps agy conversations whose file is gone", async () => {
    const agyDir = join(root, "agy");
    for (const [id, text] of [["agy-cache", "We chose Redis."], ["agy-queue", "We chose SQS."]]) {
      writeAgyConversation(agyDir, id, [
        { type: 14, payload: agyUserPayload("Which one?") },
        { type: 15, payload: agyReplyPayload({ text }) },
      ]);
    }
    writeAgySummaries(agyDir, ["agy-cache", "agy-queue"].map((id) => ({ id, workspace: "/Users/mina/shop" })));
    await index();

    rmSync(join(agyDir, "conversations", "agy-cache.db"));
    await index({ mode: "rebuild" });

    expect(stored("agy-cache")).toContain("We chose Redis.");
    expect(stored("agy-queue")).toContain("We chose SQS.");
  });

  it("keeps a project excluded while its folder is gone", async () => {
    saveUserConfig({ excluded_projects: [PROJECT] });
    rmSync(join(root, "projects", PROJECT), { recursive: true });
    await index();
    expect(loadUserConfig().excluded_projects).toEqual([PROJECT]);

    mkdirSync(join(root, "projects", PROJECT));
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    await index();
    expect(stored("cache")).toBe("");
  });
});

it("a cancelled run does not cancel the next one", async () => {
  writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
  embedBatch.mockImplementationOnce(async (texts: string[]) => {
    await handleIndex(db, { mode: "cancel" }); // during the last conversation
    return texts.map(() => new Float32Array(384).fill(0.1));
  });
  await index();

  writeFileSync(file("queue"), exchange("Which queue?", "We chose SQS."));
  await index();
  expect(stored("queue")).toContain("We chose SQS.");
});

describe("a conversation is written completely or not at all", () => {
  it("keeps the stored content when a rebuild fails midway", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    await index();

    embedBatch.mockRejectedValueOnce(new Error("out of memory"));
    await index({ mode: "rebuild" });

    expect(stored("cache")).toContain("We chose Redis.");
    expect(getIndexProgress().error).toContain("out of memory");
  });

  it("goes on with the other conversations when one fails, and tries that one again", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    writeFileSync(file("queue"), exchange("Which queue?", "We chose SQS."));
    embedBatch.mockRejectedValueOnce(new Error("out of memory"));
    await index();
    expect([stored("cache"), stored("queue")].filter(Boolean)).toHaveLength(1);

    await index(); // the files have not changed
    expect(stored("cache")).toContain("We chose Redis.");
    expect(stored("queue")).toContain("We chose SQS.");
  });

  it("reads a transcript again that could not be read", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    chmodSync(file("cache"), 0o000);
    await index();
    expect(getIndexProgress().skipReasons.read_error).toBe(1);

    chmodSync(file("cache"), 0o600);
    await index();
    expect(stored("cache")).toContain("We chose Redis.");
  });

  it("finishes what an interrupted run of 0.5.3 or earlier left behind", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    writeFileSync(file("queue"), exchange("Which queue?", "We chose SQS."));
    await index();

    // Those versions recorded the new size first and the content at the end, so a
    // conversation could stay without any content ...
    const cacheId = (db.prepare("SELECT id FROM sessions WHERE session_id = 'cache'").get() as { id: number }).id;
    db.prepare("DELETE FROM vec_chunks WHERE rowid IN (SELECT id FROM chunks WHERE session_id = ?)").run(cacheId);
    db.prepare("DELETE FROM chunks WHERE session_id = ?").run(cacheId);
    db.prepare("UPDATE sessions SET indexed_offset = 0, indexed_at = NULL WHERE id = ?").run(cacheId);
    // ... or without what was added since the last complete run.
    appendFileSync(file("queue"), exchange("How many retries?", "Five."));
    const { size, mtimeMs } = statSync(file("queue"));
    db.prepare("UPDATE sessions SET jsonl_size = ?, jsonl_mtime = ? WHERE session_id = 'queue'").run(size, mtimeMs);

    await index();
    expect(stored("cache")).toContain("We chose Redis.");
    expect(stored("queue")).toContain("Five.");
  });

  it("leaves a line that is still being written for the next run", async () => {
    const text = exchange("Which cache?", "We chose Redis.");
    writeFileSync(file("cache"), text.slice(0, -20));
    await index();
    appendFileSync(file("cache"), text.slice(-20));
    await index();

    expect(stored("cache").match(/Which cache\?/g)).toHaveLength(1);
    expect(stored("cache")).toContain("We chose Redis.");
  });

  it("keeps one copy when a run catches the transcript in the middle of a rewrite", async () => {
    const text = exchange("Which cache?", "We chose Redis.");
    writeFileSync(file("cache"), text);
    await index();
    writeFileSync(file("cache"), text.slice(0, 20));
    await index();
    expect(stored("cache")).toContain("We chose Redis.");

    writeFileSync(file("cache"), text);
    await index();
    expect(stored("cache").match(/Which cache\?/g)).toHaveLength(1);
  });

  it("reads lines that are longer than one read", async () => {
    // 3 bytes per character, so that reads also end inside of characters
    const huge = JSON.stringify({ type: "progress", data: "가".repeat(14 * 1024 * 1024) }) + "\n";
    writeFileSync(file("cache"), exchange("어떤 캐시?", "레디스로 정했습니다.") + huge + exchange("어떤 큐?", "SQS로 정했습니다."));
    await index();

    expect(stored("cache")).toBe("User: 어떤 캐시?\n\nAssistant: 레디스로 정했습니다.\n\nUser: 어떤 큐?\n\nAssistant: SQS로 정했습니다.");
  });
});
