import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";

// ── Embedding model presets ───────────────────────────────────────────────

export interface EmbeddingPreset {
  /** Preset name (stored in the DB meta table and accepted by LORE_EMBED_MODEL). */
  name: string;
  /** Hugging Face model id loaded by transformers.js. */
  modelId: string;
  /** ONNX weight variant. */
  dtype: "fp32" | "q8";
  /** Pooling strategy (must match the model's sentence-transformers config). */
  pooling: "mean" | "cls";
  /** Prefix prepended to search queries before embedding. */
  queryPrefix: string;
  /** Prefix prepended to stored chunks before embedding. */
  passagePrefix: string;
  /** Embedding dimension (declared in the vec0 table). */
  dimensions: number;
  /** Max tokens the model reads; longer inputs are truncated by the tokenizer. */
  maxTokens: number;
  /** Target chunk size in estimated tokens (see estimateTokens). */
  chunkTokens: number;
  /** Texts per forward pass during indexing. */
  batchSize: number;
}

export const EMBEDDING_PRESETS: Record<string, EmbeddingPreset> = {
  // Legacy model used by lore <= 0.3.x. Settings are kept exactly as before.
  // Note: chunks (~1000 estimated tokens) are longer than the 512 tokens it reads.
  "e5-small": {
    name: "e5-small",
    modelId: "Xenova/multilingual-e5-small",
    dtype: "q8",
    pooling: "mean",
    queryPrefix: "query: ",
    passagePrefix: "passage: ",
    dimensions: 384,
    maxTokens: 512,
    chunkTokens: 1000,
    batchSize: 32,
  },
  // IBM Granite Embedding 97M multilingual R2 (ONNX export). The q8 export is
  // broken, so fp32 is used. Uses CLS pooling and no prefixes. Reads 2048 tokens,
  // which at batch size > 1 needs a lot of memory, so it embeds one text at a time.
  "granite-97m-r2": {
    name: "granite-97m-r2",
    modelId: "philipp-zettl/granite-embedding-97m-multilingual-r2-ONNX",
    dtype: "fp32",
    pooling: "cls",
    queryPrefix: "",
    passagePrefix: "",
    dimensions: 384,
    maxTokens: 2048,
    chunkTokens: 1000,
    batchSize: 1,
  },
};

/** Model used for new databases when nothing else is configured. */
export const DEFAULT_EMBEDDING_MODEL = "granite-97m-r2";
/** Model that built every database that has no embedding_model meta key. */
export const LEGACY_EMBEDDING_MODEL = "e5-small";

export function isEmbeddingPreset(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(EMBEDDING_PRESETS, name);
}

export function getEmbeddingPreset(name: string): EmbeddingPreset {
  if (!isEmbeddingPreset(name)) {
    throw new Error(
      `Unknown embedding model "${name}". Available: ${Object.keys(EMBEDDING_PRESETS).join(", ")}`
    );
  }
  return EMBEDDING_PRESETS[name];
}

/**
 * The model the user asks for: LORE_EMBED_MODEL env, then `embedding_model`
 * in ~/.lore/config.json, then DEFAULT_EMBEDDING_MODEL. Unknown names are
 * reported on stderr and ignored, and so is a config.json that cannot be read:
 * search must go on without it.
 */
export function resolveRequestedEmbeddingModel(): string {
  const fromEnv = process.env.LORE_EMBED_MODEL?.trim();
  if (fromEnv) {
    if (isEmbeddingPreset(fromEnv)) return fromEnv;
    console.error(
      `[lore] Ignoring unknown LORE_EMBED_MODEL="${fromEnv}". Available: ${Object.keys(EMBEDDING_PRESETS).join(", ")}`
    );
  }
  let fromConfig: string | undefined;
  try {
    fromConfig = loadUserConfig().embedding_model?.trim();
  } catch (err) {
    console.error(`[lore] ${err instanceof Error ? err.message : err}`);
  }
  if (fromConfig) {
    if (isEmbeddingPreset(fromConfig)) return fromConfig;
    console.error(
      `[lore] Ignoring unknown embedding_model="${fromConfig}" in config.json. Available: ${Object.keys(EMBEDDING_PRESETS).join(", ")}`
    );
  }
  return DEFAULT_EMBEDDING_MODEL;
}

export const CONFIG = {
  get loreDir() { return process.env.LORE_DIR || join(homedir(), ".lore"); },
  get dbPath() {
    if (process.env.LORE_DB) return process.env.LORE_DB;
    const inLoreDir = join(this.loreDir, "lore.db");
    // Up to 0.5.7 LORE_DIR did not move the database. One that was built that way
    // stays in use: it may hold conversations whose transcripts are gone.
    const inHome = join(homedir(), ".lore", "lore.db");
    return !existsSync(inLoreDir) && existsSync(inHome) ? inHome : inLoreDir;
  },
  get claudeProjectsDir() { return process.env.CLAUDE_PROJECTS_DIR || join(homedir(), ".claude", "projects"); },
  get codexSessionsDir() {
    return process.env.CODEX_SESSIONS_DIR || join(homedir(), ".codex", "sessions");
  },
  /** Google Antigravity CLI (agy) data directory (holds conversations/*.db). */
  get agyDir() {
    return process.env.AGY_DIR || join(homedir(), ".gemini", "antigravity-cli");
  },
  /** Upper bound for chunk size; presets may use a smaller chunkTokens. */
  maxChunkTokens: 1000,
  shortTurnThreshold: 50,
  searchDefaultLimit: 10,
  searchMaxLimit: 50,
  autoIndexThreshold: 20,
} as const;

// ── User config (persisted in ~/.lore/config.json) ───────────────────────

export interface UserConfig {
  excluded_projects: string[];
  /** Embedding preset for new databases and for `getlore reembed`. */
  embedding_model?: string;
}

const DEFAULT_USER_CONFIG: UserConfig = {
  excluded_projects: [],
};

function getConfigPath(): string {
  return join(CONFIG.loreDir, "config.json");
}

/**
 * Throws when config.json is there but cannot be read: taking that for "nothing is
 * excluded" would index the excluded projects, and the next save would lose the list.
 */
export function loadUserConfig(): UserConfig {
  try {
    const raw = readFileSync(getConfigPath(), "utf-8");
    const parsed = JSON.parse(raw);
    const excluded = parsed.excluded_projects ?? [];
    if (!Array.isArray(excluded)) throw new Error("excluded_projects is not a list");
    const config: UserConfig = { excluded_projects: excluded };
    if (typeof parsed.embedding_model === "string") {
      config.embedding_model = parsed.embedding_model;
    }
    return config;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_USER_CONFIG, excluded_projects: [] };
    throw new Error(`Cannot read ${getConfigPath()}: ${err instanceof Error ? err.message : err}. Correct the file and try again.`);
  }
}

export function saveUserConfig(config: UserConfig): void {
  const dir = CONFIG.loreDir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written next to it and renamed, so that a crash cannot leave half a file
  let path = getConfigPath();
  try { path = realpathSync(path); } catch { /* not there yet */ }
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}
