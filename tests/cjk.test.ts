import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { cjkIndexReady, cjkRuns, createCjkIndex, fillCjkIndex, pairs } from "../src/db/cjk.js";
import { FTS_TABLE_SQL, SCHEMA_SQL } from "../src/db/schema.js";

describe("cjkRuns and pairs", () => {
  it.each([
    ["Flow에서 720p로 받기", ["에서", "로", "받기"]],
    ["数据库 backup 移行した", ["数据库", "移行した"]],
    ["plain English, déjà vu", []],
    ["설정".normalize("NFD"), ["설정"]],
    ["日・韓の人々", ["日", "韓の人々"]],
    ["ﾌｧｲﾙ", ["ファイル"]],
    ["", []],
  ])("%s", (text, runs) => {
    expect(cjkRuns(text)).toEqual(runs);
  });

  it("cuts a run into its overlapping pairs", () => {
    expect(pairs("초기설정")).toEqual(["초기", "기설", "설정"]);
    expect(pairs("앱")).toEqual(["앱"]);
  });
});

describe("chunks_cjk", () => {
  let dir: string;
  let path: string;
  let db: Database.Database;

  const open = () => {
    const opened = new Database(path);
    opened.pragma("journal_mode = WAL");
    return opened;
  };
  /** A DB as lore 0.5.8 leaves it: chunks and chunks_fts with its triggers, nothing of the new index. */
  const oldDb = () => {
    db.exec(SCHEMA_SQL);
    db.exec(FTS_TABLE_SQL);
    db.exec("INSERT INTO projects (id, dir_name, path, name) VALUES (1, 'p', '/p', 'p')");
    db.exec("INSERT INTO sessions (id, project_id, session_id, jsonl_path) VALUES (1, 1, 's', '/p/s.jsonl')");
  };
  const add = (content: string, on = db) =>
    Number(on.prepare("INSERT INTO chunks (session_id, chunk_index, role, content) VALUES (1, 0, 'turn', ?)").run(content).lastInsertRowid);
  const find = (word: string) =>
    (db.prepare("SELECT rowid AS id FROM chunks_cjk WHERE chunks_cjk MATCH ?").all(`"${pairs(word).join(" ")}"`) as { id: number }[])
      .map((row) => row.id);
  const waiting = () => (db.prepare("SELECT COUNT(*) AS n FROM chunks_cjk_todo").get() as { n: number }).n;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lore-cjk-"));
    path = join(dir, "lore.db");
    db = open();
    oldDb();
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes over what an older version has stored, and changes nothing of it", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => add(`대화 ${i} 초기설정`));
    const before = db.prepare("SELECT * FROM chunks").all();
    createCjkIndex(db);
    createCjkIndex(db); // every start calls it
    expect(waiting()).toBe(1200);
    await fillCjkIndex(db);
    expect(waiting()).toBe(0);
    expect(find("설정")).toEqual(ids);
    expect(db.prepare("SELECT * FROM chunks").all()).toEqual(before);
  });

  it("is not searched before it is complete", async () => {
    for (let i = 0; i < 700; i++) add(`대화 ${i}`);
    expect(cjkIndexReady(db)).toBe(false); // not there
    createCjkIndex(db);
    expect(cjkIndexReady(db)).toBe(false);
    await fillCjkIndex(db);
    expect(cjkIndexReady(db)).toBe(true);
  });

  it("holds nothing for text in Latin letters", async () => {
    add("plain English");
    createCjkIndex(db);
    await fillCjkIndex(db);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chunks_cjk_docsize").get()).toEqual({ n: 0 });
  });

  it("follows what other processes write, also older versions, when it is searched", async () => {
    createCjkIndex(db);
    await fillCjkIndex(db);
    const other = open(); // knows only the tables, as an older lore does
    const id = add("결제 웹훅이 두 번", other);
    expect(cjkIndexReady(db)).toBe(true);
    expect(find("웹훅")).toEqual([id]);
    other.prepare("UPDATE chunks SET content = '환불 처리' WHERE id = ?").run(id);
    cjkIndexReady(db);
    expect([find("웹훅"), find("환불")]).toEqual([[], [id]]);
    other.prepare("DELETE FROM chunks WHERE id = ?").run(id);
    expect(add("새 대화", other)).toBe(id); // SQLite gives the id again
    cjkIndexReady(db);
    expect([find("환불"), find("대화")]).toEqual([[], [id]]);
    other.prepare("DELETE FROM chunks WHERE id = ?").run(id);
    cjkIndexReady(db);
    expect(find("대화")).toEqual([]);
    other.close();
  });

  it("is not used, and nobody waits for it, while another process writes and something is missing", async () => {
    createCjkIndex(db);
    await fillCjkIndex(db);
    db.pragma("busy_timeout = 5000");
    const other = open();
    other.exec("BEGIN IMMEDIATE");
    expect(cjkIndexReady(db)).toBe(true); // nothing is missing
    other.exec("ROLLBACK");
    add("환불 웹훅");
    other.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    expect(cjkIndexReady(db)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    other.exec("ROLLBACK");
    other.close();
    expect(cjkIndexReady(db)).toBe(true);
  });

  it("goes on where an interrupted run stopped", async () => {
    for (let i = 0; i < 1100; i++) add(`대화 ${i}`);
    createCjkIndex(db);
    const run = fillCjkIndex(db);
    await vi.waitFor(() => expect(waiting()).toBe(600), { interval: 1 });
    db.close();
    await run;
    db = open();
    await fillCjkIndex(db);
    expect(find("대화")).toHaveLength(1100);
  });

  it("is filled in the background by a search when much has changed", async () => {
    createCjkIndex(db);
    await fillCjkIndex(db);
    for (let i = 0; i < 1100; i++) add(`대화 ${i}`); // by another process; a project that is taken out does the same
    expect(cjkIndexReady(db)).toBe(false);
    await vi.waitFor(() => expect(waiting()).toBe(0));
    expect(cjkIndexReady(db)).toBe(true);
    expect(find("대화")).toHaveLength(1100);
  });

  it("is filled by one run at a time", async () => {
    createCjkIndex(db);
    const run = fillCjkIndex(db);
    expect(fillCjkIndex(db)).toBe(run);
    await run;
    expect(fillCjkIndex(db)).not.toBe(run);
  });

  it("tries again while another process keeps the DB locked", async () => {
    createCjkIndex(db);
    const id = add("결제 웹훅");
    const other = open();
    other.exec("BEGIN IMMEDIATE");
    const run = fillCjkIndex(db);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(waiting()).toBe(1);
    other.exec("ROLLBACK");
    other.close();
    await run;
    expect(find("웹훅")).toEqual([id]);
  });

  it("does not fail when it cannot be written", async () => {
    createCjkIndex(db);
    add("결제 웹훅");
    db.pragma("query_only = 1");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await fillCjkIndex(db);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("not complete yet"));
    errors.mockRestore();
    expect(cjkIndexReady(db)).toBe(false);
  });
});
