import type Database from "better-sqlite3";

/**
 * Word search in text without spaces between the words (Chinese, Japanese, Thai, ...)
 * and in Korean, where endings stick to them.
 *
 * chunks_fts splits text at spaces only, so there it finds a word at the start of such a
 * run of letters but not inside: "설정" is in "설정을", yet not in "초기설정을". chunks_cjk
 * holds these runs, and nothing else, as their overlapping pairs of characters; a word is
 * then the phrase of its pairs. For a history without such text it stays empty.
 */

const LETTERS =
  "\\u0e00-\\u0eff\\u1000-\\u109f\\u1100-\\u11ff\\u1780-\\u17ff\\u3005-\\u3007\\u3040-\\u309f\\u30a1-\\u30fa\\u30fc-\\u30ff\\u3130-\\u318f" +
  "\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff";
const RUN = new RegExp(`[${LETTERS}]+`, "g");

/** The runs of such letters in a text. macOS writes Korean file names in parts of letters: NFKC joins them. */
export function cjkRuns(text: string): string[] {
  return text.normalize("NFKC").match(RUN) ?? [];
}

/** "초기설정" → 초기 기설 설정; a single letter stays as it is. */
export function pairs(run: string): string[] {
  if (run.length === 1) return [run];
  return Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2));
}

const TABLE = "chunks_cjk";
const TODO = "chunks_cjk_todo";

// SQL cannot make the pairs, so the triggers only note which chunks changed. They are part of
// the DB: a session that still runs an older lore on the same DB fires them as well.
// `ascii` takes every letter above 127 as part of a word, also the vowel signs of Thai.
const SCHEMA = `
CREATE VIRTUAL TABLE ${TABLE} USING fts5(pairs, content='', contentless_delete=1, tokenize='ascii');
CREATE TABLE ${TODO} (id INTEGER PRIMARY KEY);
CREATE TRIGGER chunks_cjk_ai AFTER INSERT ON chunks BEGIN
  INSERT OR IGNORE INTO ${TODO} VALUES (new.id);
END;
CREATE TRIGGER chunks_cjk_ad AFTER DELETE ON chunks BEGIN
  INSERT OR IGNORE INTO ${TODO} VALUES (old.id);
END;
CREATE TRIGGER chunks_cjk_au AFTER UPDATE OF content ON chunks BEGIN
  INSERT OR IGNORE INTO ${TODO} VALUES (new.id);
END;
INSERT INTO ${TODO} SELECT id FROM chunks;
`;

function exists(db: Database.Database): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(TODO) !== undefined;
}

/** Adds the index to a DB that has none. What is in the DB already waits for fillCjkIndex(). */
export function createCjkIndex(db: Database.Database): void {
  if (exists(db)) return;
  db.transaction(() => {
    if (!exists(db)) db.exec(SCHEMA); // another process may have been first
  }).immediate();
}

const BATCH = 500; // about 0.1 s
/** Milliseconds between two batches, for other processes that want to write. */
const PAUSE = 20;

/** Indexes up to BATCH waiting chunks, newest first. Returns how many there were. */
function fillBatch(db: Database.Database): number {
  return db.transaction(() => {
    const waiting = db.prepare(`SELECT id FROM ${TODO} ORDER BY id DESC LIMIT ?`).pluck().all(BATCH) as number[];
    const content = db.prepare("SELECT content FROM chunks WHERE id = ?").pluck();
    const remove = db.prepare(`DELETE FROM ${TABLE} WHERE rowid = ?`);
    const insert = db.prepare(`INSERT INTO ${TABLE} (rowid, pairs) VALUES (?, ?)`);
    const done = db.prepare(`DELETE FROM ${TODO} WHERE id = ?`);
    for (const id of waiting) {
      remove.run(id);
      const words = cjkRuns((content.get(id) as string | undefined) ?? "").flatMap(pairs);
      if (words.length > 0) insert.run(id, words.join(" "));
      done.run(id);
    }
    return waiting.length;
  }).immediate();
}

/** Runs `write` without waiting for other processes for long: meanwhile this one could not answer. */
function briefly<T>(db: Database.Database, write: () => T): T {
  const timeout = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma("busy_timeout = 200");
  try {
    return write();
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

const filling = new WeakMap<Database.Database, Promise<void>>();

/**
 * Indexes everything that waits. Lets the process answer requests after every batch. Does not
 * fail: what could not be indexed now goes on waiting, for the next call or the next search.
 */
export function fillCjkIndex(db: Database.Database): Promise<void> {
  let run = filling.get(db);
  if (!run) {
    run = fill(db).finally(() => filling.delete(db));
    filling.set(db, run);
  }
  return run;
}

const MAX_REFUSALS = 50; // about 15 s

async function fill(db: Database.Database): Promise<void> {
  let refused = 0;
  for (let pause = 0; ; pause = PAUSE) {
    await new Promise((resolve) => setTimeout(resolve, pause));
    try {
      if (!db.open || !exists(db) || briefly(db, () => fillBatch(db)) < BATCH) return;
      refused = 0;
    } catch (err) {
      const busy = (err as { code?: string }).code?.startsWith("SQLITE_BUSY");
      if (busy && ++refused < MAX_REFUSALS) continue;
      console.error(`[lore] The word index for text without spaces is not complete yet: ${err instanceof Error ? err.message : err}`);
      return;
    }
  }
}

/**
 * Whether the index can be searched. The few chunks that another process has just written
 * are added here. While many wait (after an update of lore, or when an older version has
 * indexed a lot) it is not complete enough: then they are indexed in the background.
 */
export function cjkIndexReady(db: Database.Database): boolean {
  if (!exists(db)) return false;
  const waiting = db.prepare(`SELECT COUNT(*) FROM (SELECT 1 FROM ${TODO} LIMIT ${BATCH})`).pluck().get() as number;
  if (waiting === 0) return true;
  if (waiting === BATCH) {
    void fillCjkIndex(db);
    return false;
  }
  try {
    briefly(db, () => fillBatch(db));
    return true;
  } catch {
    return false; // another process writes; chunks_fts has the newest chunks
  }
}
