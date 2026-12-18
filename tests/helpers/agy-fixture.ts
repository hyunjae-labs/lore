import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

// ── Tiny protobuf encoder (enough to build agy step payloads) ──────────────

function varint(n: number): Buffer {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return Buffer.from(out);
}

export function pbVarint(field: number, value: number): Buffer {
  return Buffer.concat([varint(field * 8 + 0), varint(value)]);
}

export function pbBytes(field: number, value: Buffer | string): Buffer {
  const b = typeof value === "string" ? Buffer.from(value, "utf-8") : value;
  return Buffer.concat([varint(field * 8 + 2), varint(b.length), b]);
}

export function pbMsg(field: number, ...parts: Buffer[]): Buffer {
  return pbBytes(field, Buffer.concat(parts));
}

export function agyMetadata(seconds: number): Buffer {
  return pbMsg(1, pbVarint(1, seconds), pbVarint(2, 0));
}

export function agyUserPayload(text: string): Buffer {
  return Buffer.concat([pbVarint(1, 14), pbMsg(19, pbBytes(2, text), pbMsg(3, pbBytes(1, text)))]);
}

export function agyReplyPayload(opts: { text?: string; thinking?: string; tools?: Array<{ name: string; args: string }> }): Buffer {
  const parts: Buffer[] = [];
  if (opts.text) parts.push(pbBytes(1, opts.text));
  if (opts.thinking) parts.push(pbBytes(3, opts.thinking));
  for (const t of opts.tools ?? []) parts.push(pbMsg(7, pbBytes(1, "call_1"), pbBytes(2, t.name), pbBytes(3, t.args)));
  parts.push(pbVarint(12, 2));
  return Buffer.concat([pbVarint(1, 15), pbMsg(20, ...parts)]);
}

export interface AgyStep {
  type: number;
  payload: Buffer;
  seconds?: number;
}

/** Create (or extend) an agy conversation database with the given steps. */
export function writeAgyConversation(agyDir: string, conversationId: string, steps: AgyStep[], startIdx = 0): string {
  const convDir = join(agyDir, "conversations");
  mkdirSync(convDir, { recursive: true });
  const path = join(convDir, `${conversationId}.db`);
  const db = new Database(path);
  db.exec(
    "CREATE TABLE IF NOT EXISTS steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob, PRIMARY KEY (idx))"
  );
  const insert = db.prepare("INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)");
  steps.forEach((s, i) => insert.run(startIdx + i, s.type, agyMetadata(s.seconds ?? 1797585849 + i), s.payload));
  db.close();
  return path;
}

/** Create the summaries DB that maps conversations to workspaces. */
export function writeAgySummaries(
  agyDir: string,
  rows: Array<{ id: string; workspace: string; parent?: string; depth?: number; status?: string; notFullyIdle?: boolean }>
): void {
  mkdirSync(agyDir, { recursive: true });
  const db = new Database(join(agyDir, "conversation_summaries.db"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0, status text NOT NULL DEFAULT '', not_fully_idle numeric NOT NULL DEFAULT false)"
  );
  const insert = db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)");
  for (const r of rows) {
    insert.run(
      r.id, JSON.stringify([`file://${r.workspace}`]), r.parent ?? "", r.depth ?? 0,
      r.status ?? "CASCADE_RUN_STATUS_IDLE", r.notFullyIdle ? 1 : 0
    );
  }
  db.close();
}
