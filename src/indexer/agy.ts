/**
 * Google Antigravity CLI (`agy`) support.
 *
 * agy keeps each conversation in its own SQLite file:
 *   ~/.gemini/antigravity-cli/conversations/<conversation-id>.db
 * with one row per step in the `steps` table. `step_payload` is a protobuf
 * message (no public schema), so this module decodes the few fields lore needs
 * with a minimal wire-format reader:
 *   - step_type 14 (user input):  payload.19.2  = user text
 *   - step_type 15 (model reply): payload.20.1  = reply text
 *                                 payload.20.3  = thinking text
 *                                 payload.20.7  = tool calls { 2: name, 3: JSON args }
 *   - metadata.1 = { 1: seconds, 2: nanos } step creation time
 * The workspace folder of each conversation comes from
 *   ~/.gemini/antigravity-cli/conversation_summaries.db (workspace_uris).
 *
 * lore never writes to agy's files; see withAgyDb for how databases are opened.
 */
import { readdirSync, statSync, existsSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import type { ParsedRecord } from "./parser.js";
import type { ProjectInfo, SessionInfo } from "./scanner.js";
import { pathToDirName } from "../utils/path.js";

export const AGY_STEP_USER_INPUT = 14;
export const AGY_STEP_MODEL_REPLY = 15;

// ── Minimal protobuf wire-format reader ─────────────────────────────────────

export type ProtoValue = number | Buffer;
export type ProtoMessage = Map<number, ProtoValue[]>;

function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  while (pos < buf.length) {
    const byte = buf[pos++];
    // Multiplication instead of << keeps values above 2^31 correct (up to 2^53).
    result += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [result, pos];
    shift += 7;
    if (shift > 63) break;
  }
  throw new Error("truncated varint");
}

/** Decode one protobuf message into field number → values. Throws on malformed input. */
export function decodeProto(buf: Buffer): ProtoMessage {
  const fields: ProtoMessage = new Map();
  let pos = 0;
  while (pos < buf.length) {
    let key: number;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 0) throw new Error("field number 0");
    let value: ProtoValue;
    switch (wire) {
      case 0:
        [value, pos] = readVarint(buf, pos);
        break;
      case 1:
        if (pos + 8 > buf.length) throw new Error("truncated fixed64");
        value = buf.subarray(pos, pos + 8);
        pos += 8;
        break;
      case 2: {
        let len: number;
        [len, pos] = readVarint(buf, pos);
        if (pos + len > buf.length) throw new Error("truncated bytes");
        value = buf.subarray(pos, pos + len);
        pos += len;
        break;
      }
      case 5:
        if (pos + 4 > buf.length) throw new Error("truncated fixed32");
        value = buf.subarray(pos, pos + 4);
        pos += 4;
        break;
      default:
        throw new Error(`unsupported wire type ${wire}`);
    }
    const list = fields.get(field);
    if (list) list.push(value);
    else fields.set(field, [value]);
  }
  return fields;
}

function subMessages(msg: ProtoMessage | null, field: number): ProtoMessage[] {
  if (!msg) return [];
  const out: ProtoMessage[] = [];
  for (const v of msg.get(field) ?? []) {
    if (!Buffer.isBuffer(v)) continue;
    try {
      out.push(decodeProto(v));
    } catch { /* not a message */ }
  }
  return out;
}

function subMessage(msg: ProtoMessage | null, field: number): ProtoMessage | null {
  return subMessages(msg, field)[0] ?? null;
}

function str(msg: ProtoMessage | null, field: number): string {
  const v = msg?.get(field)?.[0];
  return Buffer.isBuffer(v) ? v.toString("utf-8") : "";
}

function num(msg: ProtoMessage | null, field: number): number | null {
  const v = msg?.get(field)?.[0];
  return typeof v === "number" ? v : null;
}

// ── Step decoding ───────────────────────────────────────────────────────────

/** Step creation time from the `metadata` blob (field 1 = Timestamp). */
export function agyStepTimestamp(metadata: Buffer | null): string {
  if (!metadata) return "";
  try {
    const ts = subMessage(decodeProto(metadata), 1);
    const seconds = num(ts, 1);
    if (seconds === null) return "";
    const nanos = num(ts, 2) ?? 0;
    return new Date(seconds * 1000 + Math.floor(nanos / 1e6)).toISOString();
  } catch {
    return "";
  }
}

function summarizeAgyToolCall(call: ProtoMessage): string {
  const name = str(call, 2);
  if (!name) return "";
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(str(call, 3) || "{}");
    if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
  } catch { /* ignore */ }
  const target =
    args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.path ?? args.file_path ??
    args.CommandLine ?? args.command ?? args.Query ?? args.query ?? args.Url ?? args.url;
  if (typeof target === "string" && target) {
    return `[Tool: ${name} → ${target.split("\n")[0].slice(0, 100)}]`;
  }
  return `[Tool: ${name}]`;
}

/** Turn one agy step into a lore record, or null for steps lore does not index. */
export function parseAgyStep(
  stepType: number,
  payload: Buffer | null,
  metadata: Buffer | null
): ParsedRecord | null {
  if (!payload) return null;
  if (stepType !== AGY_STEP_USER_INPUT && stepType !== AGY_STEP_MODEL_REPLY) return null;

  let msg: ProtoMessage;
  try {
    msg = decodeProto(payload);
  } catch {
    return null;
  }
  const timestamp = agyStepTimestamp(metadata);

  if (stepType === AGY_STEP_USER_INPUT) {
    const input = subMessage(msg, 19);
    // 19.2 holds the text; some finished inputs only carry it in 19.3.1.
    const text = (str(input, 2) || str(subMessage(input, 3), 1)).trim();
    if (!text) return null;
    return { type: "user", text, sessionId: "", timestamp };
  }

  const reply = subMessage(msg, 20);
  if (!reply) return null;
  const parts: string[] = [];
  const response = str(reply, 1).trim();
  const thinking = str(reply, 3).trim();
  if (thinking) parts.push(thinking);
  if (response) parts.push(response);
  for (const call of subMessages(reply, 7)) {
    const summary = summarizeAgyToolCall(call);
    if (summary) parts.push(summary);
  }
  if (parts.length === 0) return null;
  return { type: "assistant", text: parts.join("\n\n"), sessionId: "", timestamp };
}

// ── Read-only database access ───────────────────────────────────────────────

type Row = Record<string, unknown>;
interface AgyDbReader {
  all(sql: string, ...params: unknown[]): Row[];
}

type NodeSqlite = {
  DatabaseSync: new (path: string | URL, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { all(...params: unknown[]): Row[] };
    close(): void;
  };
};

let nodeSqlite: NodeSqlite | null | undefined;
function getNodeSqlite(): NodeSqlite | null {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try {
    // Built into Node >= 22.5 (no flag from 22.13 / 23.4). Loaded synchronously.
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    nodeSqlite = (getBuiltin?.("node:sqlite") as NodeSqlite | undefined) ?? null;
  } catch {
    nodeSqlite = null;
  }
  return nodeSqlite;
}

function toBuffers(row: Row): Row {
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Uint8Array && !Buffer.isBuffer(v)) {
      row[k] = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    }
  }
  return row;
}

/**
 * Run `fn` against an agy database without changing anything in agy's folder.
 *
 * - If agy has the database open (its -wal and -shm files exist), a normal
 *   read-only connection is used: it sees the WAL and creates no files.
 * - Otherwise the main file holds everything. A read-only connection would
 *   create empty -wal/-shm files next to it, so the file is opened with
 *   SQLite's `immutable=1` URI through node:sqlite (Node >= 22.5), which
 *   creates nothing. Where that does not work, a temporary copy is read instead.
 */
export function withAgyDb<T>(dbPath: string, fn: (db: AgyDbReader) => T): T {
  if (!existsSync(dbPath)) throw new Error(`not found: ${dbPath}`);

  if (existsSync(dbPath + "-wal") && existsSync(dbPath + "-shm")) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      db.pragma("busy_timeout = 2000");
      return fn({ all: (sql, ...params) => db.prepare(sql).all(...params) as Row[] });
    } finally {
      db.close();
    }
  }

  const sqlite = getNodeSqlite();
  if (sqlite) {
    const url = pathToFileURL(dbPath);
    url.searchParams.set("mode", "ro");
    url.searchParams.set("immutable", "1");
    let db: InstanceType<NodeSqlite["DatabaseSync"]> | undefined;
    try {
      db = new sqlite.DatabaseSync(url, { readOnly: true });
    } catch { /* e.g. Node 22.13 takes no URL here: read a copy */ }
    if (db) {
      const opened = db;
      try {
        return fn({ all: (sql, ...params) => opened.prepare(sql).all(...params).map(toBuffers) });
      } finally {
        opened.close();
      }
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), "lore-agy-"));
  try {
    const copy = join(tmp, "conversation.db");
    copyFileSync(dbPath, copy);
    const db = new Database(copy, { readonly: true, fileMustExist: true });
    try {
      return fn({ all: (sql, ...params) => db.prepare(sql).all(...params) as Row[] });
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface AgyConversationRead {
  records: ParsedRecord[];
  /** Highest step index + 1 (the offset to resume from next time). */
  nextOffset: number;
}

/**
 * Read the steps of one conversation database starting at step index `fromIdx`.
 * Read-only (see withAgyDb). Throws if the database cannot be read.
 */
export function readAgyConversation(dbPath: string, fromIdx = 0): AgyConversationRead {
  return withAgyDb(dbPath, (db) => {
    const rows = db.all(
      "SELECT idx, step_type, metadata, step_payload FROM steps WHERE idx >= ? ORDER BY idx",
      fromIdx
    ) as Array<{ idx: number; step_type: number; metadata: Buffer | null; step_payload: Buffer | null }>;
    let nextOffset = fromIdx;
    const records: ParsedRecord[] = [];
    for (const row of rows) {
      nextOffset = Math.max(nextOffset, Number(row.idx) + 1);
      const rec = parseAgyStep(Number(row.step_type), row.step_payload, row.metadata);
      if (rec) records.push(rec);
    }
    return { records, nextOffset };
  });
}

/** Number of steps in a conversation (max idx + 1), or null if unreadable. */
export function agyStepCount(dbPath: string): number | null {
  try {
    return withAgyDb(dbPath, (db) => {
      const m = db.all("SELECT MAX(idx) AS m FROM steps")[0]?.m;
      return m === null || m === undefined ? 0 : Number(m) + 1;
    });
  } catch {
    return null;
  }
}

// ── Scanning ────────────────────────────────────────────────────────────────

interface AgySummary {
  workspace: string | null;
  isSubagent: boolean;
  /** agy is still working on it (running, or not fully idle). */
  isActive: boolean;
}

function workspaceFromUris(raw: string): string | null {
  try {
    const uris = JSON.parse(raw);
    if (!Array.isArray(uris) || uris.length === 0 || typeof uris[0] !== "string") return null;
    const first: string = uris[0];
    return first.startsWith("file://") ? fileURLToPath(first) : first;
  } catch {
    return null;
  }
}

/**
 * conversation id → workspace / subagent / activity, from conversation_summaries.db.
 * Returns null when the summaries database cannot be read.
 */
export function readAgySummaries(agyDir: string): Map<string, AgySummary> | null {
  try {
    return withAgyDb(join(agyDir, "conversation_summaries.db"), (db) => {
      const cols = new Set(db.all("PRAGMA table_info(conversation_summaries)").map((c) => String(c.name)));
      const optional = ["parent_conversation_id", "nesting_depth", "status", "not_fully_idle"].filter((c) => cols.has(c));
      const rows = db.all(
        `SELECT conversation_id, workspace_uris${optional.map((c) => ", " + c).join("")} FROM conversation_summaries`
      );
      const out = new Map<string, AgySummary>();
      for (const r of rows) {
        out.set(String(r.conversation_id), {
          workspace: workspaceFromUris(String(r.workspace_uris ?? "")),
          isSubagent: Boolean(r.parent_conversation_id) || Number(r.nesting_depth ?? 0) > 0,
          isActive: String(r.status ?? "").endsWith("_RUNNING") || Number(r.not_fully_idle ?? 0) === 1,
        });
      }
      return out;
    });
  } catch {
    return null;
  }
}

function fileSizeAndMtime(path: string): { size: number; mtime: number } | null {
  try {
    const s = statSync(path);
    let size = s.size;
    let mtime = s.mtimeMs;
    // agy writes in WAL mode: new steps can sit in the -wal file for a while.
    try {
      const w = statSync(path + "-wal");
      size += w.size;
      mtime = Math.max(mtime, w.mtimeMs);
    } catch { /* no wal */ }
    return { size, mtime };
  } catch {
    return null;
  }
}

/**
 * Scan the agy data directory and group conversations by workspace folder into
 * virtual projects named "agy-" + pathToDirName(workspace).
 *
 * Skipped (picked up by a later run once they qualify):
 * - subagent conversations (spawned by another conversation), like Claude Code sidechains;
 * - conversations agy is still working on;
 * - conversations with no row in conversation_summaries.db yet (just created).
 * Returns [] when conversation_summaries.db cannot be read.
 */
export function scanAgyProjectsAndSessions(agyDir: string): Array<{
  project: ProjectInfo;
  sessions: SessionInfo[];
}> {
  const convDir = join(agyDir, "conversations");
  let files: string[];
  try {
    files = readdirSync(convDir).filter((f) => f.endsWith(".db") && !f.startsWith("."));
  } catch {
    return [];
  }
  if (files.length === 0) return [];

  const summaries = readAgySummaries(agyDir);
  if (!summaries) return [];
  // By dirName, not by folder: /w/my-app and /w/my_app are one project in the index
  const byDirName = new Map<string, SessionInfo[]>();

  for (const file of files) {
    const conversationId = basename(file, ".db");
    const summary = summaries.get(conversationId);
    if (!summary || summary.isSubagent || summary.isActive) continue;
    const fullPath = join(convDir, file);
    const stat = fileSizeAndMtime(fullPath);
    if (!stat) continue;
    const dirName = "agy-" + pathToDirName(summary.workspace ?? "__unknown__");
    const list = byDirName.get(dirName) ?? [];
    list.push({
      sessionId: conversationId,
      jsonlPath: fullPath,
      size: stat.size,
      mtime: stat.mtime,
      format: "agy",
    });
    byDirName.set(dirName, list);
  }

  return Array.from(byDirName.entries()).map(([dirName, sessions]) => {
    const virtualPath = join(convDir, dirName);
    return {
      project: { dirName, dirPath: virtualPath, name: virtualPath },
      sessions,
    };
  });
}
