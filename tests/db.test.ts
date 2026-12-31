import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getDb, closeDb } from "../src/db/index.js";
import {
  upsertProject,
  upsertSession,
  insertChunkWithVector,
  getAdjacentChunks,
  deleteSessionChunks,
  searchChunks,
} from "../src/db/queries.js";
import { cjkIndexReady, fillCjkIndex } from "../src/db/cjk.js";
import Database from "better-sqlite3";

describe("Database", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
  });

  afterEach(() => {
    closeDb();
  });

  it("creates all tables", () => {
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("projects");
    expect(names).toContain("sessions");
    expect(names).toContain("chunks");
  });

  it("creates vec_chunks virtual table", () => {
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='vec_chunks'"
    ).all();
    expect(tables.length).toBe(1);
  });

  it("sets WAL journal mode or acknowledges memory mode", () => {
    const result = db.pragma("journal_mode") as { journal_mode: string }[];
    // :memory: databases may use "memory" journal mode instead of "wal"
    expect(["wal", "memory"]).toContain(result[0].journal_mode);
  });

  describe("upsertProject", () => {
    it("creates and returns id", () => {
      const id = upsertProject(db, {
        dir_name: "my-project",
        path: "/home/user/my-project",
        name: "My Project",
      });
      expect(typeof id).toBe("number");
      expect(id).toBeGreaterThan(0);
    });

    it("updates on conflict and returns same id", () => {
      const id1 = upsertProject(db, {
        dir_name: "my-project",
        path: "/home/user/my-project",
        name: "My Project",
      });
      const id2 = upsertProject(db, {
        dir_name: "my-project",
        path: "/home/user/my-project-updated",
        name: "My Project Updated",
      });
      expect(id1).toBe(id2);

      const row = db
        .prepare("SELECT * FROM projects WHERE id = ?")
        .get(id1) as { path: string; name: string };
      expect(row.path).toBe("/home/user/my-project-updated");
      expect(row.name).toBe("My Project Updated");
    });
  });

  describe("upsertSession", () => {
    let projectId: number;

    beforeEach(() => {
      projectId = upsertProject(db, {
        dir_name: "test-project",
        path: "/home/user/test-project",
        name: "Test Project",
      });
    });

    it("creates and returns id", () => {
      const id = upsertSession(db, {
        project_id: projectId,
        session_id: "abc-123-uuid",
        jsonl_path: "/path/to/session.jsonl",
      });
      expect(typeof id).toBe("number");
      expect(id).toBeGreaterThan(0);
    });

    it("updates on conflict and returns same id", () => {
      const id1 = upsertSession(db, {
        project_id: projectId,
        session_id: "abc-123-uuid",
        jsonl_path: "/path/to/session.jsonl",
        branch: "main",
      });
      const id2 = upsertSession(db, {
        project_id: projectId,
        session_id: "abc-123-uuid",
        jsonl_path: "/path/to/session.jsonl",
        model: "claude-3-5-sonnet",
      });
      expect(id1).toBe(id2);
    });
  });

  describe("insertChunkWithVector", () => {
    let projectId: number;
    let sessionId: number;

    beforeEach(() => {
      projectId = upsertProject(db, {
        dir_name: "test-project",
        path: "/home/user/test-project",
        name: "Test Project",
      });
      sessionId = upsertSession(db, {
        project_id: projectId,
        session_id: "chunk-test-session",
        jsonl_path: "/path/to/session.jsonl",
      });
    });

    it("stores chunk and vector atomically", () => {
      const embedding = new Float32Array(384).fill(0.1);
      const chunkId = insertChunkWithVector(db, {
        session_id: sessionId,
        chunk_index: 0,
        role: "user",
        content: "Hello, how are you?",
        embedding,
      });

      expect(typeof chunkId).toBe("number");
      expect(chunkId).toBeGreaterThan(0);

      // Verify chunk exists in DB
      const chunk = db
        .prepare("SELECT * FROM chunks WHERE id = ?")
        .get(chunkId) as { content: string; role: string };
      expect(chunk).toBeDefined();
      expect(chunk.content).toBe("Hello, how are you?");
      expect(chunk.role).toBe("user");

      // Verify vector exists in vec_chunks with same rowid
      const vecRow = db
        .prepare("SELECT rowid FROM vec_chunks WHERE rowid = ?")
        .get(chunkId) as { rowid: number } | undefined;
      expect(vecRow).toBeDefined();
      expect(vecRow?.rowid).toBe(chunkId);
    });

    it("stores multiple chunks with aligned rowids", () => {
      const embedding1 = new Float32Array(384).fill(0.1);
      const embedding2 = new Float32Array(384).fill(0.2);

      const id1 = insertChunkWithVector(db, {
        session_id: sessionId,
        chunk_index: 0,
        role: "user",
        content: "First chunk",
        embedding: embedding1,
      });

      const id2 = insertChunkWithVector(db, {
        session_id: sessionId,
        chunk_index: 1,
        role: "assistant",
        content: "Second chunk",
        embedding: embedding2,
      });

      expect(id2).toBeGreaterThan(id1);

      // Both rowids should align
      const vec1 = db.prepare("SELECT rowid FROM vec_chunks WHERE rowid = ?").get(id1);
      const vec2 = db.prepare("SELECT rowid FROM vec_chunks WHERE rowid = ?").get(id2);
      expect(vec1).toBeDefined();
      expect(vec2).toBeDefined();
    });
  });

  describe("getAdjacentChunks", () => {
    let projectId: number;
    let sessionId: number;

    beforeEach(() => {
      projectId = upsertProject(db, {
        dir_name: "adjacent-test",
        path: "/home/user/adjacent-test",
        name: "Adjacent Test",
      });
      sessionId = upsertSession(db, {
        project_id: projectId,
        session_id: "adjacent-session",
        jsonl_path: "/path/to/session.jsonl",
      });

      // Insert 5 chunks
      for (let i = 0; i < 5; i++) {
        insertChunkWithVector(db, {
          session_id: sessionId,
          chunk_index: i,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Chunk ${i}`,
          embedding: new Float32Array(384).fill(i * 0.1),
        });
      }
    });

    it("returns before and after chunks", () => {
      const result = getAdjacentChunks(db, {
        session_id: sessionId,
        chunk_index: 2,
        before: 2,
        after: 2,
      });

      expect(result.before.length).toBe(2);
      expect(result.after.length).toBe(2);

      // Before chunks should be ordered ascending (closest to the chunk first)
      expect(result.before[0].chunk_index).toBe(0);
      expect(result.before[1].chunk_index).toBe(1);

      // After chunks should be ordered ascending
      expect(result.after[0].chunk_index).toBe(3);
      expect(result.after[1].chunk_index).toBe(4);
    });

    it("returns empty arrays when no adjacent chunks exist", () => {
      const result = getAdjacentChunks(db, {
        session_id: sessionId,
        chunk_index: 0,
        before: 2,
        after: 0,
      });

      expect(result.before.length).toBe(0);
    });
  });

  describe("deleteSessionChunks", () => {
    let projectId: number;
    let sessionId: number;

    beforeEach(() => {
      projectId = upsertProject(db, {
        dir_name: "delete-test",
        path: "/home/user/delete-test",
        name: "Delete Test",
      });
      sessionId = upsertSession(db, {
        project_id: projectId,
        session_id: "delete-session",
        jsonl_path: "/path/to/session.jsonl",
      });

      for (let i = 0; i < 3; i++) {
        insertChunkWithVector(db, {
          session_id: sessionId,
          chunk_index: i,
          role: "user",
          content: `Chunk to delete ${i}`,
          embedding: new Float32Array(384).fill(0.5),
        });
      }
    });

    it("removes chunks and vectors", () => {
      // Verify chunks exist before deletion
      const beforeChunks = db
        .prepare("SELECT COUNT(*) as count FROM chunks WHERE session_id = ?")
        .get(sessionId) as { count: number };
      expect(beforeChunks.count).toBe(3);

      deleteSessionChunks(db, sessionId);

      // Verify chunks are gone
      const afterChunks = db
        .prepare("SELECT COUNT(*) as count FROM chunks WHERE session_id = ?")
        .get(sessionId) as { count: number };
      expect(afterChunks.count).toBe(0);

      // Verify vectors are gone
      const afterVecs = db
        .prepare("SELECT COUNT(*) as count FROM vec_chunks")
        .get() as { count: number };
      expect(afterVecs.count).toBe(0);
    });
  });

  describe("searchChunks", () => {
    let projectId: number;
    let sessionId: number;

    beforeEach(() => {
      projectId = upsertProject(db, {
        dir_name: "search-test",
        path: "/home/user/search-test",
        name: "Search Test",
      });
      sessionId = upsertSession(db, {
        project_id: projectId,
        session_id: "search-session",
        jsonl_path: "/path/to/session.jsonl",
        branch: "main",
        model: "claude-3-5-sonnet",
      });

      const vectors = [
        new Float32Array(384).fill(0.9),
        new Float32Array(384).fill(0.5),
        new Float32Array(384).fill(0.1),
      ];

      for (let i = 0; i < 3; i++) {
        insertChunkWithVector(db, {
          session_id: sessionId,
          chunk_index: i,
          role: "user",
          content: `Search chunk ${i}`,
          embedding: vectors[i],
          timestamp: `2024-01-0${i + 1}T00:00:00Z`,
        });
      }
    });

    it("returns results sorted by score descending", () => {
      const query = new Float32Array(384).fill(0.9);
      const results = searchChunks(db, { queries: [{ text: "", embedding: query }], limit: 3 }).results;

      expect(results.length).toBeGreaterThan(0);
      // Results should be sorted by score descending
      for (let i = 1; i < results.length; i++) {
        expect(results[i - 1].score).toBeGreaterThanOrEqual(results[i].score);
      }
    });

    it("respects limit", () => {
      const query = new Float32Array(384).fill(0.5);
      const results = searchChunks(db, { queries: [{ text: "", embedding: query }], limit: 1 }).results;
      expect(results.length).toBeLessThanOrEqual(1);
    });

    it("includes project and session metadata", () => {
      const query = new Float32Array(384).fill(0.9);
      const results = searchChunks(db, { queries: [{ text: "", embedding: query }], limit: 3 }).results;

      if (results.length > 0) {
        expect(results[0].project_name).toBe("Search Test");
        expect(results[0].project_path).toBe("/home/user/search-test");
        expect(results[0].session_uuid).toBe("search-session");
        expect(results[0].branch).toBe("main");
      }
    });

    it("includes has_more_before and has_more_after flags", () => {
      const query = new Float32Array(384).fill(0.5);
      const results = searchChunks(db, { queries: [{ text: "", embedding: query }], limit: 3 }).results;

      if (results.length > 0) {
        expect(typeof results[0].has_more_before).toBe("boolean");
        expect(typeof results[0].has_more_after).toBe("boolean");
      }
    });

    it("includes turn_range string", () => {
      const query = new Float32Array(384).fill(0.9);
      const results = searchChunks(db, { queries: [{ text: "", embedding: query }], limit: 3 }).results;

      if (results.length > 0) {
        expect(typeof results[0].turn_range).toBe("string");
      }
    });

    it("returns a project-filtered match that lies outside the global top limit*5", () => {
      const decoyProject = upsertProject(db, {
        dir_name: "filter-decoy-project",
        path: "/home/user/filter-decoy-project",
        name: "Filter Decoy Project",
      });
      const decoySession = upsertSession(db, {
        project_id: decoyProject,
        session_id: "filter-decoy-session",
        jsonl_path: "/path/to/filter-decoy.jsonl",
      });
      // 12 chunks close to the query vector — they fill the global top limit*5 window.
      for (let i = 0; i < 12; i++) {
        insertChunkWithVector(db, {
          session_id: decoySession,
          chunk_index: i,
          role: "user",
          content: `decoy chunk ${i}`,
          embedding: new Float32Array(384).fill(0.95),
        });
      }

      const targetProject = upsertProject(db, {
        dir_name: "filter-target-project",
        path: "/home/user/filter-target-project",
        name: "Filter Target Project",
      });
      const targetSession = upsertSession(db, {
        project_id: targetProject,
        session_id: "filter-target-session",
        jsonl_path: "/path/to/filter-target.jsonl",
      });
      const targetId = insertChunkWithVector(db, {
        session_id: targetSession,
        chunk_index: 0,
        role: "user",
        content: "target chunk only in the filtered project",
        embedding: new Float32Array(384).fill(0.05),
      });

      const query = new Float32Array(384).fill(0.95);
      // limit 1 -> global window is the top 5, which contains only decoys.
      const { results } = searchChunks(db, {
        queries: [{ text: "zzzz-no-fts-match", embedding: query }],
        limit: 1,
        projectName: "Filter Target Project",
      });

      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(targetId);
    });

    it("filters by the folder path of a project", () => {
      for (const dir of ["-Users-mina-work-shop-api", "-Users-mina-work-blog"]) {
        const path = `/Users/mina/.claude/projects/${dir}`;
        const project_id = upsertProject(db, { dir_name: dir, path, name: path });
        const session_id = upsertSession(db, { project_id, session_id: dir, jsonl_path: `${path}/1.jsonl` });
        insertChunkWithVector(db, { session_id, chunk_index: 0, role: "user", content: dir, embedding: new Float32Array(384).fill(0.5) });
      }

      const { results } = searchChunks(db, {
        queries: [{ text: "zzzz-no-fts-match", embedding: new Float32Array(384).fill(0.5) }],
        limit: 5,
        projectName: "/Users/mina/work/shop_api",
      });
      expect(results.map((r) => r.content)).toEqual(["-Users-mina-work-shop-api"]);
    });

    it("applies session, branch and after filters before candidate truncation", () => {
      const filterProject = upsertProject(db, {
        dir_name: "filter-meta-project",
        path: "/home/user/filter-meta-project",
        name: "Filter Meta Project",
      });
      const decoySession = upsertSession(db, {
        project_id: filterProject,
        session_id: "meta-decoy-session",
        jsonl_path: "/path/to/meta-decoy.jsonl",
        branch: "main",
      });
      for (let i = 0; i < 12; i++) {
        insertChunkWithVector(db, {
          session_id: decoySession,
          chunk_index: i,
          role: "user",
          content: `meta decoy ${i}`,
          embedding: new Float32Array(384).fill(0.95),
          timestamp: "2024-01-01T00:00:00Z",
        });
      }

      const targetSession = upsertSession(db, {
        project_id: filterProject,
        session_id: "meta-target-session",
        jsonl_path: "/path/to/meta-target.jsonl",
        branch: "feature/target",
      });
      const targetId = insertChunkWithVector(db, {
        session_id: targetSession,
        chunk_index: 0,
        role: "user",
        content: "meta target chunk",
        embedding: new Float32Array(384).fill(0.05),
        timestamp: "2024-06-01T00:00:00Z",
      });

      const query = new Float32Array(384).fill(0.95);
      const first = (filter: { sessionId?: string; branch?: string; after?: string }) =>
        searchChunks(db, { queries: [{ text: "zzzz-no-fts-match", embedding: query }], limit: 1, ...filter }).results[0].id;

      expect(first({ sessionId: "meta-target-session" })).toBe(targetId);
      expect(first({ branch: "feature/target" })).toBe(targetId);
      expect(first({ after: "2024-05-01" })).toBe(targetId);
    });

    it("applies a before filter before candidate truncation", () => {
      const filterProject = upsertProject(db, {
        dir_name: "filter-before-project",
        path: "/home/user/filter-before-project",
        name: "Filter Before Project",
      });
      const decoySession = upsertSession(db, {
        project_id: filterProject,
        session_id: "before-decoy-session",
        jsonl_path: "/path/to/before-decoy.jsonl",
      });
      for (let i = 0; i < 12; i++) {
        insertChunkWithVector(db, {
          session_id: decoySession,
          chunk_index: i,
          role: "user",
          content: `before decoy ${i}`,
          embedding: new Float32Array(384).fill(0.97),
          timestamp: "2024-12-01T00:00:00Z",
        });
      }

      const targetSession = upsertSession(db, {
        project_id: filterProject,
        session_id: "before-target-session",
        jsonl_path: "/path/to/before-target.jsonl",
      });
      const targetId = insertChunkWithVector(db, {
        session_id: targetSession,
        chunk_index: 0,
        role: "user",
        content: "before target chunk",
        embedding: new Float32Array(384).fill(0.92),
        timestamp: "2024-06-01T00:00:00Z",
      });

      const { results } = searchChunks(db, {
        queries: [{ text: "zzzz-no-fts-match", embedding: new Float32Array(384).fill(0.95) }],
        limit: 1,
        before: "2024-07-01",
      });

      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(targetId);
    });

    describe("one list for several queries", () => {
      const vector = (...values: number[]) => {
        const v = new Float32Array(384);
        v.set(values);
        return v;
      };
      const add = (content: string, index: number, embedding = vector(1), timestamp?: string) =>
        insertChunkWithVector(db, { session_id: sessionId, chunk_index: index, role: "turn", content, embedding, timestamp });

      it("a passage that several wordings find comes before one that a single wording finds", () => {
        const single = add("payment webhook arrives", 10);
        const both = add("결제 웹훅 duplicate delivery", 11);
        const { results } = searchChunks(db, {
          queries: [{ text: "webhook payment duplicate" }, { text: "결제 웹훅" }, { text: "duplicate delivery" }],
          limit: 5,
        });
        expect(results.map((r) => r.id).slice(0, 2)).toEqual([both, single]);
      });

      it("copies of a passage take one place, however many there are", () => {
        const text = `the retry limit of the export ${"and so on ".repeat(60)}`;
        for (let i = 0; i < 80; i++) add(i % 2 ? text : `${text}\n\nUser: go on`, 100 + i, vector(1, 0.001)); // half of them go on
        const other = add("another passage about something else", 300, vector(1, 0.5));
        const { results } = searchChunks(db, { queries: [{ text: "", embedding: vector(1) }], limit: 20 });
        expect(results.filter((r) => r.content.startsWith("the retry limit"))).toHaveLength(1);
        expect(results.map((r) => r.id)).toContain(other); // behind 80 nearer ones
      });

      it("the longest copy stands for all: it has what was said later", () => {
        const start = "User: which queue do we take?\n\nAssistant: number 2, a Postgres table";
        const original = add(start, 305, vector(1));
        const resumed = add(`${start}\n\nUser: go on\n\nAssistant: settled on BullMQ`, 306, vector(0, 1));
        const { results } = searchChunks(db, { queries: [{ text: "which queue", embedding: vector(1) }], limit: 5 });
        expect(results.map((r) => r.id)).toContain(resumed);
        expect(results.map((r) => r.id)).not.toContain(original);
      });

      it("a chunk with words of both indexes is found though many have one of them more often", async () => {
        const rest = "다른 이야기와 other words ".repeat(5);
        for (let i = 0; i < 450; i++) add(`redis redis redis ${rest} ${i}`, 600 + i);
        for (let i = 0; i < 450; i++) add(`캐시 캐시 캐시 ${rest} ${i}`, 1100 + i);
        const both = add(`redis 캐시 ${rest}`, 1600);
        await fillCjkIndex(db);
        const { results } = searchChunks(db, { queries: [{ text: "redis 캐시" }], limit: 1 });
        expect(results[0].id).toBe(both);
      });

      it("each wording goes with its own vector, and the filter applies to words and vectors", () => {
        const byWord = add("ledger export", 1700, vector(0, 0, 1));
        const byMeaning = add("completely different text", 1701, vector(0, 1));
        const otherSession = upsertSession(db, { project_id: projectId, session_id: "other-session", jsonl_path: "/o" });
        insertChunkWithVector(db, { session_id: otherSession, chunk_index: 0, role: "turn", content: "ledger export elsewhere", embedding: vector(0, 1) });
        const errors = vi.spyOn(console, "error");
        const { results } = searchChunks(db, {
          queries: [{ text: "ledger", embedding: vector(0, 0, 1) }, { text: "nowhere", embedding: vector(0, 1) }],
          limit: 2,
          sessionId: "search-session",
        });
        expect(results.map((r) => r.id)).toEqual([byWord, byMeaning]);
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
      });

      it("the same long request with two answers is two passages", () => {
        const asked = `User: ${"the same long bug report ".repeat(40)}\n\nAssistant: `;
        const failed = add(`${asked}A Redis lock did not help.`, 310);
        const solved = add(`${asked}The idempotency_key in PostgreSQL solved it.`, 311);
        const { results } = searchChunks(db, { queries: [{ text: "bug report" }, { text: "idempotency_key PostgreSQL" }], limit: 5 });
        expect(results.map((r) => r.id)).toEqual([solved, failed]);
      });

      it("chunks that are gone but still in the word index take no places", () => {
        const gone = Array.from({ length: 70 }, (_, i) => add(`결제 웹훅 ${i}`, 320 + i));
        const kept = [add("결제 웹훅 재시도, 그리고 다른 여러 가지 이야기", 390), add("환불 웹훅 이야기와 다른 여러 가지", 391)];
        expect(cjkIndexReady(db)).toBe(true);
        for (const id of gone) db.prepare("DELETE FROM chunks WHERE id = ?").run(id);
        db.exec("DELETE FROM chunks_cjk_todo"); // as if the DB were locked, so that they cannot be taken out
        const { results, words } = searchChunks(db, { queries: [{ text: "결제 웹훅" }], limit: 2 });
        expect(results.map((r) => [r.id, r.score])).toEqual([[kept[0], 1], [kept[1], expect.any(Number)]]);
        for (const weight of words.values()) expect(weight).toBeGreaterThan(0);
      });

      it("goes on by meaning when the word index is damaged", () => {
        const id = add("ledger export", 480, vector(1));
        db.exec("DROP TABLE chunks_fts");
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        const { results } = searchChunks(db, { queries: [{ text: "ledger", embedding: vector(1) }], limit: 10 });
        expect(results.map((r) => r.id)).toContain(id);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("Word search failed"));
        errors.mockRestore();
      });

      it("returns the weight of each word that occurs, the rare one with more", () => {
        for (let i = 0; i < 20; i++) add(`common words ${i}`, 400 + i);
        add("common hugepages", 450);
        const { words } = searchChunks(db, { queries: [{ text: "common hugepages nowhere" }], limit: 5 });
        expect([...words.keys()].sort()).toEqual(["common", "hugepages"]);
        expect(words.get("hugepages")!).toBeGreaterThan(words.get("common")!);
      });

      it("prefers the newer of two equal passages", () => {
        // The newer one is behind in every ranking (its id is lower), but only by a place
        const recent = add("ledger export runs nightly, second version", 501, vector(0, 1), "2024-12-01T00:00:00Z");
        const old = add("ledger export runs nightly, first version", 500, vector(0, 1), "2023-01-01T00:00:00Z");
        const ids = (recencyBoost?: number) =>
          searchChunks(db, { queries: [{ text: "ledger export" }], limit: 2, recencyBoost }).results.map((r) => r.id);
        expect(ids(0)).toEqual([old, recent]);
        expect(ids(0.06)).toEqual([recent, old]);
      });
    });

    describe("keyword weighting", () => {
      let sessionId: number;
      let nextIndex: number;
      const add = (content: string, fill: number[]) => {
        const embedding = new Float32Array(384);
        embedding.set(fill);
        return insertChunkWithVector(db, {
          session_id: sessionId,
          chunk_index: nextIndex++,
          role: "user",
          content,
          embedding,
        });
      };

      beforeEach(() => {
        nextIndex = 0;
        const project = upsertProject(db, {
          dir_name: "fts-weight-project",
          path: "/home/user/fts-weight-project",
          name: "FTS Weight Project",
        });
        sessionId = upsertSession(db, {
          project_id: project,
          session_id: "fts-weight-session",
          jsonl_path: "/path/to/fts-weight.jsonl",
        });
        // Filler chunks: closest to the query vector, full of common words.
        for (let i = 0; i < 60; i++) add(`지난번에 관련해서 어떻게 했었지 잡담 ${i}`, [1, i / 1000]);
      });

      const query = "지난번에 hugepages 관련해서 어떻게 했었지";
      const queryVector = () => {
        const v = new Float32Array(384);
        v[0] = 1;
        return v;
      };

      const search = (text: string, limit: number, embedding: Float32Array | null = queryVector()) =>
        searchChunks(db, { queries: [{ text, embedding }], limit, recencyBoost: 0 }).results.map((r) => r.id);

      it("finds the chunk with the one rare word of a conversational question", () => {
        const target = add("hugepages 설정을 2MB로 바꿈", [0, 0, 1]);
        expect(search(query, 5)).toContain(target);
        expect(search(query, 5, null)[0]).toBe(target); // by its words alone it comes first
      });

      it("puts hits that match only a common word behind", () => {
        const target = add("hugepages 설정을 2MB로 바꿈", [0, 0, 1]);
        const noise = add("어떻게", [0, 0, 1]);
        const found = search(query, 10);
        expect(found).toContain(target);
        expect(found).not.toContain(noise);
      });

      it("a long chunk with the rare word comes before a short one with two common words", () => {
        for (let i = 0; i < 160; i++) add(`unrelated text number ${i} ${"about something else ".repeat(6)}`, [0, 1]);
        for (let i = 0; i < 40; i++) add(`alpha beta number ${i} ${"about something else ".repeat(6)}`, [0, 1]);
        const short = add("alpha beta", [0, 1]);
        const target = add(`hugepages ${"and a longer explanation ".repeat(6)}`, [0, 1]);
        const found = search("alpha beta hugepages", 10, null);
        expect(found.slice(0, 2)).toEqual([target, short]);
      });

      it("keeps weak matches in keyword-only search (without an embedding)", () => {
        const target = add("retry only unrelated words", [0, 0, 1]);
        expect(search("retry 지난번에 관련해서 잡담 어떻게 했었지", 100, null)).toContain(target);
      });
    });
  });
});
