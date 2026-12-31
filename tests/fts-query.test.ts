import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { queryWords } from "../src/db/queries.js";
import { createCjkIndex, fillCjkIndex } from "../src/db/cjk.js";
import { FTS_TABLE_SQL } from "../src/db/schema.js";

async function makeFtsDb(contents: string[]): Promise<Database.Database> {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE chunks (id INTEGER PRIMARY KEY, content TEXT NOT NULL)");
  db.exec(FTS_TABLE_SQL);
  createCjkIndex(db);
  const insert = db.prepare("INSERT INTO chunks (content) VALUES (?)");
  for (const c of contents) insert.run(c);
  await fillCjkIndex(db);
  return db;
}

/** The chunks that hold at least one word of the query. */
function match(db: Database.Database, query: string, cjk = true): number[] {
  const ids = queryWords(query, cjk).flatMap(({ table, match }) =>
    (db.prepare(`SELECT rowid AS id FROM ${table} WHERE ${table} MATCH ?`).all(match) as { id: number }[]).map((r) => r.id));
  return [...new Set(ids)].sort();
}

const matches = (query: string, cjk: boolean) => queryWords(query, cjk).map((word) => word.match);

describe("queryWords", () => {
  it("looks up words of text without spaces as pairs of letters, and the others from their start", () => {
    expect(queryWords("카톡 CLI에서 읽기명령", true)).toEqual([
      { table: "chunks_cjk", match: '"카톡"', text: "카톡" },
      { table: "chunks_fts", match: '"cli"*', text: "cli" },
      { table: "chunks_cjk", match: '"에서"', text: "에서" },
      { table: "chunks_cjk", match: '"읽기 기명 명령"', text: "읽기명령" },
    ]);
  });

  it("looks everything up in chunks_fts while the other index is being filled", () => {
    expect(matches("카톡 CLI에서 읽기명령 3월 둔", false)).toEqual(['"카톡"*', '"cli에서"*', '"읽기명령"*', '"3월"*']);
  });

  it("keeps a number or a single letter with the word it belongs to", () => {
    expect(matches("3월 2단계 A안", true)).toEqual(['"3월"*', '"2단계"*', '"단계"', '"a안"*']);
    expect(matches("API키 B2B용", true)).toEqual(['"api"*', '"키"*', '"b2b"*', '"용"*']);
  });

  it("drops single Latin letters and duplicates (case-insensitive)", () => {
    expect(matches("a b JWT jwt 7 토큰", true)).toEqual(['"jwt"*', '"토큰"']);
  });

  it("splits on FTS5 syntax characters", () => {
    expect(matches('foo:bar "quoted" -neg ab* (group) NEAR(x y) a+b^c', true)).toEqual(
      ['"foo"*', '"bar"*', '"quoted"*', '"neg"*', '"ab"*', '"group"*', '"near"*']
    );
  });

  it("treats FTS5 operators as plain words", () => {
    expect(matches("cats AND dogs OR NOT birds", true)).toEqual(['"cats"*', '"and"*', '"dogs"*', '"or"*', '"not"*', '"birds"*']);
  });

  it("returns nothing when nothing usable remains", () => {
    for (const query of ["", "   ", ':"-*() a b']) expect(queryWords(query, true)).toEqual([]);
  });

  it("caps the number of words", () => {
    const words = Array.from({ length: 50 }, (_, i) => `word${i}`).join(" ");
    expect(queryWords(words, true)).toHaveLength(32);
  });

  it("produces valid FTS5 for hostile input", async () => {
    const db = await makeFtsDb(["foo bar", "something else"]);
    const inputs = [
      'foo:bar', '"unterminated', 'a"b"c', '-foo', 'foo*', '(foo', 'foo)', 'NEAR(foo bar)',
      '^foo', 'foo + bar', "it's", "{col}: foo", "\u0000foo", "설정\u0000", "설정\"*", "\ud800설정",
    ];
    for (const q of inputs) {
      expect(() => match(db, q), q).not.toThrow();
    }
    expect(match(db, "foo:bar")).toEqual([1]);
  });

  it("finds a Korean word whatever is written before and after it", async () => {
    const db = await makeFtsDb(["초기설정을 바꿨습니다", "점심 메뉴 추천", "설정이 없어서"]);
    expect(match(db, "설정")).toEqual([1, 3]);
    expect(match(db, "설정", false)).toEqual([3]); // what chunks_fts alone finds
  });

  it("finds a word of one letter with its endings", async () => {
    const db = await makeFtsDb(["앱을 다시 켰다", "API키를 바꿨다", "API 키가 샜다", "3월에 배포", "5월에 배포"]);
    expect(match(db, "앱")).toEqual([1]);
    expect(match(db, "API키")).toEqual([2, 3]);
    expect(match(db, "3월")).toEqual([4]);
    expect(match(db, "3월", false)).toEqual([4]);
  });

  it("finds words of Chinese, Japanese and Thai text", async () => {
    const db = await makeFtsDb(["我们把数据库迁移到新服务器", "データベースの移行を延期した", "ย้ายฐานข้อมูลไปเซิร์ฟเวอร์ใหม่"]);
    expect(match(db, "数据库")).toEqual([1]);
    expect(match(db, "数据库是什么时候迁移的")).toEqual([1]); // a sentence: by the pairs of its letters
    expect(matches("数据库迁移", true)).toEqual(['"数据"', '"据库"', '"库迁"', '"迁移"']);
    expect(match(db, "移行")).toEqual([2]);
    expect(match(await makeFtsDb(["人々の声", "人の声"]), "人々")).toEqual([1]);
    expect(match(db, "ข้อมูล")).toEqual([3]);
  });

  it("finds text that is stored in parts of letters, as macOS writes file names", async () => {
    const db = await makeFtsDb(["보고서_최종.pdf".normalize("NFD")]);
    expect(match(db, "보고서")).toEqual([1]);
  });

  it("finds special forms of letters as they were typed", async () => {
    const db = await makeFtsDb(["ＡＰＩ の設定", "面積は 12 m² です", "Claude™ Code", "ﾌｧｲﾙ名"]);
    expect(match(db, "ＡＰＩ")).toEqual([1]);
    expect(match(db, "m²")).toEqual([2]);
    expect(match(db, "Claude™")).toEqual([3]);
    expect(match(db, "ファイル")).toEqual([4]);
    expect(match(db, "ﾌｧｲﾙ")).toEqual([4]);
  });

  it("prefix-matches longer words", async () => {
    const db = await makeFtsDb(["authentication middleware", "unrelated"]);
    expect(match(db, "auth")).toEqual([1]);
  });
});
