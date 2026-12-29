import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { loadUserConfig, saveUserConfig } from "../src/config.js";
import { SCHEMA_SQL, VEC_TABLE_SQL } from "../src/db/schema.js";
import { getIndexProgress, handleIndex, waitForIndexComplete } from "../src/tools/index-tool.js";
import { handleStatus } from "../src/tools/status.js";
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

describe("a transcript that has another path than before", () => {
  const OTHER = "-Users-mina-store";
  const other = (id: string) => join(root, "projects", OTHER, `${id}.jsonl`);
  const session = (id: string) =>
    db.prepare("SELECT p.dir_name, s.jsonl_path FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.session_id = ?").get(id);

  it("moves to the new project when the folder was renamed, without embedding again", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    await index();
    embedBatch.mockClear();

    renameSync(join(root, "projects", PROJECT), join(root, "projects", OTHER));
    await index();

    expect(session("cache")).toEqual({ dir_name: OTHER, jsonl_path: other("cache") });
    expect(stored("cache")).toContain("We chose Redis.");
    expect(embedBatch.mock.calls.flatMap(([texts]) => texts)).toEqual([]);
  });

  it("holds one of two different files with the same name, the longer one", async () => {
    mkdirSync(join(root, "projects", OTHER));
    writeFileSync(file("dup"), exchange("Which cache?", "We chose Redis."));
    writeFileSync(other("dup"), exchange("Which queue?", "We chose SQS.") + exchange("How many retries?", "Five."));
    await index();
    await index();

    expect(session("dup")).toMatchObject({ dir_name: OTHER });
    expect(stored("dup")).toBe("User: Which queue?\n\nAssistant: We chose SQS.\n\nUser: How many retries?\n\nAssistant: Five.");

    appendFileSync(file("dup"), exchange("Which region?", "Seoul.") + exchange("Which plan?", "The small one."));
    await index();
    expect(stored("dup")).toMatch(/^User: Which cache\?/);
    expect(stored("dup")).toContain("The small one.");
    expect(stored("dup")).not.toContain("SQS");
  });

  it("reads a moved file from the start when its content is not the stored one", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
    await index();
    rmSync(join(root, "projects", PROJECT), { recursive: true });
    mkdirSync(join(root, "projects", OTHER));
    writeFileSync(other("cache"), exchange("Which queue?", "We chose SQS.") + exchange("How many retries?", "Five."));

    embedBatch.mockRejectedValueOnce(new Error("out of memory")); // also when the first try fails
    await index();
    await index();
    expect(stored("cache")).toContain("We chose SQS.");
    expect(stored("cache")).not.toContain("Redis");
  });
});

describe("turn numbers of a conversation indexed in several runs", () => {
  const session = (id: string) => db.prepare("SELECT turn_count FROM sessions WHERE session_id = ?").get(id);
  const turns = () => db.prepare("SELECT turn_start, turn_end FROM chunks ORDER BY id").all();

  it("go on from the last run", async () => {
    writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis.") + exchange("Which queue?", "We chose SQS."));
    await index();
    appendFileSync(file("cache"), exchange("How many retries?", "Five."));
    await index();

    expect(turns()).toEqual([{ turn_start: 0, turn_end: 1 }, { turn_start: 2, turn_end: 2 }]);
    expect(session("cache")).toEqual({ turn_count: 3 });
  });

  it("stay with the same turn when the run was in the middle of a tool call", async () => {
    const line = (type: string, content: unknown) => JSON.stringify({ type, message: { role: type, content } }) + "\n";
    writeFileSync(file("cache"), line("user", "Index it") + line("assistant", [{ type: "tool_use", name: "index", input: {} }]));
    await index();
    appendFileSync(
      file("cache"),
      line("user", [{ type: "tool_result", content: "started" }]) + line("assistant", [{ type: "text", text: "It is running." }]),
    );
    await index();

    expect(turns()).toEqual([{ turn_start: 0, turn_end: 0 }, { turn_start: 0, turn_end: 0 }]);
    expect(session("cache")).toEqual({ turn_count: 1 });
  });
});

it("indexes nothing while config.json cannot be read, and lets go of the lock", async () => {
  writeFileSync(file("cache"), exchange("Which cache?", "We chose Redis."));
  writeFileSync(join(root, "lore", "config.json"), `{ "excluded_projects": ["${PROJECT}"], }`);
  await expect(handleIndex(db, {})).rejects.toThrow(/config\.json/);
  expect(stored("cache")).toBe("");

  saveUserConfig({ excluded_projects: [] });
  await index();
  expect(stored("cache")).toContain("We chose Redis.");
});

it("finds a project by a folder path with a space", async () => {
  mkdirSync(join(root, "projects", "-Users-mina-my-app"));
  writeFileSync(join(root, "projects", "-Users-mina-my-app", "cache.jsonl"), exchange("Which cache?", "We chose Redis."));
  await index({ project: "/Users/mina/my app" });
  expect(stored("cache")).toContain("We chose Redis.");
});

it("says how many sessions are done, not only how many had something new", async () => {
  writeFileSync(file("a"), exchange("Which cache?", "We chose Redis."));
  await index();
  writeFileSync(file("b"), exchange("Which queue?", "We chose SQS."));
  let running = "";
  let again = "";
  embedBatch.mockImplementationOnce(async (texts: string[]) => {
    running = JSON.parse((await handleStatus(db)).content[0].text).indexing.progress;
    again = JSON.parse((await handleIndex(db, {})).content[0].text).message;
    return texts.map(() => new Float32Array(384).fill(0.1));
  });
  await index();
  expect(running).toBe("1/2 sessions");
  expect(again).toContain("1/2 sessions");
});
