import type Database from "better-sqlite3";
import {
  getEmbeddingPreset,
  isEmbeddingPreset,
  resolveRequestedEmbeddingModel,
  LEGACY_EMBEDDING_MODEL,
  type EmbeddingPreset,
} from "../config.js";

export const META_EMBEDDING_MODEL = "embedding_model";

const META_SQL = "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";

function ensureMetaTable(db: Database.Database): void {
  db.exec(META_SQL);
}

export function getMeta(db: Database.Database, key: string): string | null {
  ensureMetaTable(db);
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Database.Database, key: string, value: string): void {
  ensureMetaTable(db);
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

export function deleteMeta(db: Database.Database, key: string): void {
  ensureMetaTable(db);
  db.prepare("DELETE FROM meta WHERE key = ?").run(key);
}

const warnedMismatch = new Set<string>();

/**
 * The embedding preset this DB's vectors were built with. Search and
 * incremental indexing must use it, whatever the config asks for.
 *
 * - meta key present → that model
 * - no key, DB already has chunks → built by lore <= 0.3.x → e5-small
 * - no key, empty DB → a new install: adopt the requested model
 *
 * The answer is written back to the meta table. If the requested model differs
 * from the DB's model, a one-time hint to run `getlore reembed` goes to stderr.
 */
export function getDbEmbeddingPreset(
  db: Database.Database,
  opts: { warnOnMismatch?: boolean } = {}
): EmbeddingPreset {
  const requested = resolveRequestedEmbeddingModel();
  let stored = getMeta(db, META_EMBEDDING_MODEL);

  if (stored === null) {
    const hasChunks = db.prepare("SELECT 1 FROM chunks LIMIT 1").get() !== undefined;
    stored = hasChunks ? LEGACY_EMBEDDING_MODEL : requested;
    setMeta(db, META_EMBEDDING_MODEL, stored);
  }

  if (!isEmbeddingPreset(stored)) {
    throw new Error(
      `This lore DB was built with unknown embedding model "${stored}". ` +
      `Upgrade getlore, or run \`getlore reembed --model ${requested}\`.`
    );
  }

  if (stored !== requested && opts.warnOnMismatch !== false) {
    const key = `${stored}->${requested}`;
    if (!warnedMismatch.has(key)) {
      warnedMismatch.add(key);
      console.error(
        `[lore] Embedding model "${requested}" is configured, but this DB was built with "${stored}". ` +
        `Still using "${stored}". To switch, run: getlore reembed --model ${requested}`
      );
    }
  }

  return getEmbeddingPreset(stored);
}
