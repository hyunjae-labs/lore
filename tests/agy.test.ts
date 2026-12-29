import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import Database from "better-sqlite3";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  decodeProto,
  parseAgyStep,
  readAgyConversation,
  scanAgyProjectsAndSessions,
  agyStepTimestamp,
  agyStepCount,
} from "../src/indexer/agy.js";
import { CONFIG } from "../src/config.js";
import {
  agyMetadata,
  agyReplyPayload,
  agyUserPayload,
  pbBytes,
  pbMsg,
  pbVarint,
  writeAgyConversation,
  writeAgySummaries,
} from "./helpers/agy-fixture.js";

let tempDir: string;

beforeEach(() => {
  tempDir = join(tmpdir(), `lore-agy-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tempDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("CONFIG.agyDir", () => {
  it("defaults to ~/.gemini/antigravity-cli", () => {
    delete process.env.AGY_DIR;
    expect(CONFIG.agyDir).toContain(join(".gemini", "antigravity-cli"));
  });

  it("respects AGY_DIR env var", () => {
    process.env.AGY_DIR = "/tmp/test-agy";
    expect(CONFIG.agyDir).toBe("/tmp/test-agy");
    delete process.env.AGY_DIR;
  });
});

describe("decodeProto", () => {
  it("decodes varint and length-delimited fields, keeping repeats", () => {
    const buf = Buffer.concat([pbVarint(1, 300), pbBytes(2, "a"), pbBytes(2, "한글")]);
    const msg = decodeProto(buf);
    expect(msg.get(1)).toEqual([300]);
    expect((msg.get(2) as Buffer[]).map((b) => b.toString("utf-8"))).toEqual(["a", "한글"]);
  });

  it("decodes varints above 2^31", () => {
    const msg = decodeProto(pbVarint(1, 2 ** 40 + 5));
    expect(msg.get(1)).toEqual([2 ** 40 + 5]);
  });

  it("throws on truncated input", () => {
    expect(() => decodeProto(Buffer.from([0x12, 0x05, 0x61]))).toThrow();
  });
});

describe("parseAgyStep", () => {
  it("extracts user text and timestamp", () => {
    const rec = parseAgyStep(14, agyUserPayload("배포 스크립트 고쳐줘"), agyMetadata(1797585849));
    expect(rec).toMatchObject({ type: "user", text: "배포 스크립트 고쳐줘" });
    expect(rec!.timestamp).toBe(new Date(1797585849 * 1000).toISOString());
  });

  it("joins thinking, reply text and tool summaries", () => {
    const rec = parseAgyStep(
      15,
      agyReplyPayload({
        thinking: "Checking the config first.",
        text: "Fixed the deploy script.",
        tools: [
          { name: "read_file", args: JSON.stringify({ Path: "/repo/deploy.sh" }) },
          { name: "run_command", args: JSON.stringify({ CommandLine: "bash deploy.sh\nsecond line" }) },
          { name: "list_dir", args: "not json" },
        ],
      }),
      agyMetadata(1797585850)
    );
    expect(rec!.type).toBe("assistant");
    expect(rec!.text).toBe(
      "Checking the config first.\n\nFixed the deploy script.\n\n[Tool: read_file → /repo/deploy.sh]\n\n[Tool: run_command → bash deploy.sh]\n\n[Tool: list_dir]"
    );
  });

  it("falls back to 19.3.1 when 19.2 is empty", () => {
    const payload = Buffer.concat([pbVarint(1, 14), pbMsg(19, pbBytes(2, ""), pbMsg(3, pbBytes(1, "휴대폰에서 보낸 질문")))]);
    expect(parseAgyStep(14, payload, null)?.text).toBe("휴대폰에서 보낸 질문");
  });

  it("ignores other step types, empty and malformed payloads", () => {
    expect(parseAgyStep(132, agyUserPayload("x"), null)).toBeNull();
    expect(parseAgyStep(14, null, null)).toBeNull();
    expect(parseAgyStep(14, agyUserPayload("   "), null)).toBeNull();
    expect(parseAgyStep(15, Buffer.from([0xff, 0xff]), null)).toBeNull();
  });

  it("returns an empty timestamp when metadata is missing or malformed", () => {
    expect(agyStepTimestamp(null)).toBe("");
    expect(agyStepTimestamp(Buffer.from([0xff]))).toBe("");
  });
});

describe("readAgyConversation", () => {
  it("reads records from a step offset and reports the next offset", () => {
    const path = writeAgyConversation(tempDir, "conv-1", [
      { type: 14, payload: agyUserPayload("first question") },
      { type: 15, payload: agyReplyPayload({ text: "first answer" }) },
      { type: 132, payload: Buffer.from("tool step") },
      { type: 14, payload: agyUserPayload("second question") },
      { type: 15, payload: agyReplyPayload({ text: "second answer" }) },
    ]);

    const all = readAgyConversation(path, 0);
    expect(all.records.map((r) => r.text)).toEqual([
      "first question", "first answer", "second question", "second answer",
    ]);
    expect(all.nextOffset).toBe(5);

    const tail = readAgyConversation(path, 3);
    expect(tail.records.map((r) => r.text)).toEqual(["second question", "second answer"]);
    expect(tail.nextOffset).toBe(5);

    expect(readAgyConversation(path, 5)).toEqual({ records: [], nextOffset: 5 });
    expect(agyStepCount(path)).toBe(5);
  });

  it("creates no -wal/-shm files next to a database agy does not have open", () => {
    const path = writeAgyConversation(tempDir, "conv-ro", [{ type: 14, payload: agyUserPayload("hello") }]);
    expect(existsSync(path + "-wal")).toBe(false);
    readAgyConversation(path, 0);
    agyStepCount(path);
    expect(existsSync(path + "-wal")).toBe(false);
    expect(existsSync(path + "-shm")).toBe(false);
  });

  it("reads a WAL database that agy has open, including unchecked-pointed steps", () => {
    const path = writeAgyConversation(tempDir, "conv-wal", [{ type: 14, payload: agyUserPayload("first") }]);
    const writer = new Database(path);
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    writer.prepare("INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)")
      .run(1, 15, agyMetadata(1797585900), agyReplyPayload({ text: "second, only in the WAL" }));
    try {
      expect(existsSync(path + "-wal")).toBe(true);
      const read = readAgyConversation(path, 0);
      expect(read.records.map((r) => r.text)).toEqual(["first", "second, only in the WAL"]);
    } finally {
      writer.close();
    }
  });

  it("throws for a missing database", () => {
    expect(() => readAgyConversation(join(tempDir, "nope.db"))).toThrow();
    expect(agyStepCount(join(tempDir, "nope.db"))).toBeNull();
  });
});

describe("scanAgyProjectsAndSessions", () => {
  it("returns [] when the directory does not exist", () => {
    expect(scanAgyProjectsAndSessions(join(tempDir, "missing"))).toEqual([]);
  });

  it("groups conversations by workspace; skips subagent, active and unlisted conversations", () => {
    const step = [{ type: 14, payload: agyUserPayload("hi") }];
    for (const id of ["conv-a", "conv-b", "conv-sub", "conv-running", "conv-busy", "conv-unlisted", "conv-other"]) {
      writeAgyConversation(tempDir, id, step);
    }
    writeAgySummaries(tempDir, [
      { id: "conv-a", workspace: "/Users/test/my_app" },
      { id: "conv-b", workspace: "/Users/test/my_app" },
      { id: "conv-sub", workspace: "/Users/test/my_app", parent: "conv-a", depth: 1 },
      { id: "conv-running", workspace: "/Users/test/my_app", status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: true },
      { id: "conv-busy", workspace: "/Users/test/my_app", notFullyIdle: true },
      { id: "conv-other", workspace: "/Users/test/other", status: "" },
    ]);

    const result = scanAgyProjectsAndSessions(tempDir);
    const byName = new Map(result.map((r) => [r.project.dirName, r.sessions.map((s) => s.sessionId).sort()]));
    expect(byName.get("agy--Users-test-my-app")).toEqual(["conv-a", "conv-b"]);
    expect(byName.get("agy--Users-test-other")).toEqual(["conv-other"]);
    expect(byName.size).toBe(2);
    expect(result.every((r) => r.sessions.every((s) => s.format === "agy"))).toBe(true);
  });

  it("returns [] when conversation_summaries.db is missing", () => {
    writeAgyConversation(tempDir, "conv-a", [{ type: 14, payload: agyUserPayload("hi") }]);
    expect(scanAgyProjectsAndSessions(tempDir)).toEqual([]);
  });
});

it("puts agy folders with the same dirName into one project", () => {
  const dir = mkdtempSync(join(tmpdir(), "lore-agy-test-"));
  try {
    for (const id of ["a", "b"]) writeAgyConversation(dir, id, [{ type: 14, payload: agyUserPayload("Which one?") }]);
    writeAgySummaries(dir, [{ id: "a", workspace: "/w/my-app" }, { id: "b", workspace: "/w/my_app" }]);
    const found = scanAgyProjectsAndSessions(dir);
    expect(found.map(({ project, sessions }) => [project.dirName, sessions.length])).toEqual([["agy--w-my-app", 2]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reads a copy when node:sqlite does not take a URL (Node 22.13)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lore-agy-test-"));
  const process_ = process as unknown as { getBuiltinModule?: unknown };
  const original = process_.getBuiltinModule;
  process_.getBuiltinModule = () => ({
    DatabaseSync: class { constructor() { throw new TypeError('The "path" argument must be a string'); } },
  });
  vi.resetModules();
  try {
    const agy = await import("../src/indexer/agy.js");
    writeAgyConversation(dir, "a", [{ type: 14, payload: agyUserPayload("Which one?") }]);
    writeAgySummaries(dir, [{ id: "a", workspace: "/w/app" }]);
    expect(agy.scanAgyProjectsAndSessions(dir)).toHaveLength(1);
    expect(agy.readAgyConversation(join(dir, "conversations", "a.db")).records[0].text).toBe("Which one?");
  } finally {
    process_.getBuiltinModule = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
