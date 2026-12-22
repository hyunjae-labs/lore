import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { buildFtsQuery } from "../src/db/queries.js";
import { FTS_TABLE_SQL } from "../src/db/schema.js";

function makeFtsDb(contents: string[]): Database.Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE chunks (id INTEGER PRIMARY KEY, content TEXT NOT NULL)");
  db.exec(FTS_TABLE_SQL);
  const insert = db.prepare("INSERT INTO chunks (content) VALUES (?)");
  for (const c of contents) insert.run(c);
  return db;
}

function match(db: Database.Database, query: string): number[] {
  const expr = buildFtsQuery(query);
  if (!expr) return [];
  return (db.prepare("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank").all(expr) as { rowid: number }[])
    .map((r) => r.rowid);
}

describe("buildFtsQuery", () => {
  it("ORs quoted prefix tokens of a Korean sentence", () => {
    expect(buildFtsQuery("카톡 CLI에서 보내기는 빼고 읽기 명령만 허용 목록에 넣어 둔 설정")).toBe(
      '"카톡"* OR "CLI에서"* OR "보내기는"* OR "빼고"* OR "읽기"* OR "명령만"* OR "허용"* OR "목록에"* OR "넣어"* OR "설정"*'
    );
  });

  it("drops 1-character tokens and duplicates (case-insensitive)", () => {
    expect(buildFtsQuery("a b 둔 JWT jwt 토큰")).toBe('"JWT"* OR "토큰"*');
  });

  it("splits on FTS5 syntax characters", () => {
    expect(buildFtsQuery('foo:bar "quoted" -neg ab* (group) NEAR(x y) a+b^c')).toBe(
      '"foo"* OR "bar"* OR "quoted"* OR "neg"* OR "ab"* OR "group"* OR "NEAR"*'
    );
  });

  it("treats FTS5 operators as plain words", () => {
    expect(buildFtsQuery("cats AND dogs OR NOT birds")).toBe(
      '"cats"* OR "AND"* OR "dogs"* OR "OR"* OR "NOT"* OR "birds"*'
    );
  });

  it("returns null when nothing usable remains", () => {
    expect(buildFtsQuery("")).toBeNull();
    expect(buildFtsQuery("   ")).toBeNull();
    expect(buildFtsQuery(':"-*() a b')).toBeNull();
    expect(buildFtsQuery(undefined)).toBeNull();
  });

  it("caps the number of tokens", () => {
    const words = Array.from({ length: 50 }, (_, i) => `word${i}`).join(" ");
    expect(buildFtsQuery(words)!.split(" OR ")).toHaveLength(32);
  });

  it("produces valid FTS5 for hostile input", () => {
    const db = makeFtsDb(["foo bar", "something else"]);
    const inputs = [
      'foo:bar', '"unterminated', 'a"b"c', '-foo', 'foo*', '(foo', 'foo)', 'NEAR(foo bar)',
      '^foo', 'foo + bar', "it's", "{col}: foo", "\u0000foo",
    ];
    for (const q of inputs) {
      expect(() => match(db, q), q).not.toThrow();
    }
    expect(match(db, "foo:bar")).toEqual([1]);
  });

  it("matches a natural Korean sentence that the raw query would AND to nothing", () => {
    const db = makeFtsDb([
      "kmsg 읽기 명령만 허용 목록에 넣었습니다",
      "점심 메뉴 추천",
      "카톡 보내기는 막아 두기",
    ]);
    const raw = "카톡 CLI에서 보내기는 빼고 읽기 명령만 허용 목록에 넣어 둔 설정";
    // Raw query: implicit AND of every word → no rows
    expect(db.prepare("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?").all(raw)).toEqual([]);
    const ids = match(db, raw);
    expect(ids).toContain(1);
    expect(ids).toContain(3);
    expect(ids).not.toContain(2);
    // The chunk sharing the most words ranks first
    expect(ids[0]).toBe(1);
  });

  it("prefix-matches longer words", () => {
    const db = makeFtsDb(["authentication middleware", "unrelated"]);
    expect(match(db, "auth")).toEqual([1]);
  });
});
