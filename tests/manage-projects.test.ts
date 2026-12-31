import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { getSessionCount, upsertProject, upsertSession } from "../src/db/queries.js";
import { SCHEMA_SQL, VEC_TABLE_SQL, FTS_TABLE_SQL } from "../src/db/schema.js";
import { createCjkIndex, fillCjkIndex } from "../src/db/cjk.js";
import { handleManageProjects } from "../src/tools/manage-projects.js";
import { loadUserConfig, saveUserConfig } from "../src/config.js";

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  sqliteVec.load(db);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA_SQL);
  db.exec(VEC_TABLE_SQL);
  db.exec(FTS_TABLE_SQL);
  createCjkIndex(db);
  return db;
}

/** Put a project with conversations into the index. */
function addIndexed(db: Database.Database, dirName: string, ...sessionIds: string[]): void {
  const project_id = upsertProject(db, { dir_name: dirName, path: dirName, name: dirName });
  for (const session_id of sessionIds) upsertSession(db, { project_id, session_id, jsonl_path: `${session_id}.jsonl` });
}

const DUMMY_LINE = JSON.stringify({
  type: "user", sessionId: "dummy", timestamp: "2024-01-01T00:00:00Z",
  message: { role: "user", content: "test" },
}) + "\n";

let tempDir: string;
let projectsDir: string;
let loreDir: string;

beforeEach(() => {
  const ts = Date.now();
  tempDir = join(tmpdir(), `lore-manage-test-${ts}`);
  projectsDir = join(tempDir, "projects");
  loreDir = join(tempDir, "lore");

  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(loreDir, { recursive: true });

  // Create projects with sessions
  mkdirSync(join(projectsDir, "-Users-test-alpha"), { recursive: true });
  mkdirSync(join(projectsDir, "-Users-test-beta"), { recursive: true });
  mkdirSync(join(projectsDir, "-Users-test-temp-workspace"), { recursive: true });
  mkdirSync(join(projectsDir, "-Users-test-empty-project"), { recursive: true }); // no sessions

  writeFileSync(join(projectsDir, "-Users-test-alpha", "s1.jsonl"), DUMMY_LINE);
  writeFileSync(join(projectsDir, "-Users-test-beta", "s2.jsonl"), DUMMY_LINE);
  writeFileSync(join(projectsDir, "-Users-test-temp-workspace", "s3.jsonl"), DUMMY_LINE);

  process.env.CLAUDE_PROJECTS_DIR = projectsDir;
  process.env.LORE_DIR = loreDir;
  // Point CODEX_SESSIONS_DIR at an empty dir so real ~/.codex/sessions don't leak in
  process.env.CODEX_SESSIONS_DIR = join(tempDir, "codex-empty");
  mkdirSync(join(tempDir, "codex-empty"), { recursive: true });
  // Same for agy (Google Antigravity CLI) conversations
  process.env.AGY_DIR = join(tempDir, "agy-empty");

  // Reset config each test
  saveUserConfig({ excluded_projects: [] });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.CLAUDE_PROJECTS_DIR;
  delete process.env.LORE_DIR;
  delete process.env.CODEX_SESSIONS_DIR;
  delete process.env.AGY_DIR;
});

describe("manage_projects", () => {
  it("list shows projects with sessions, hides empty ones", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, { action: "list" });
    const result = JSON.parse(response.content[0].text);

    // 3 with sessions shown, 1 empty hidden
    expect(result.total_projects).toBe(3);
    expect(result.hidden_empty).toBe("1 projects with 0 sessions hidden");
    expect(result.excluded_count).toBe(0);
    db.close();
  });

  it("list shows all projects as indexed by default (opt-out model)", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, { action: "list" });
    const result = JSON.parse(response.content[0].text);

    // All visible projects should not be excluded by default (opt-out model)
    for (const p of result.projects) {
      expect(p.excluded).toBe(false);
    }
    db.close();
  });

  it("exclude adds a project to excluded_projects and cleans DB data", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] });
    const result = JSON.parse(response.content[0].text);

    expect(result.status).toBe("ok");
    expect(result.excluded).toContain("-Users-test-alpha");

    const config = loadUserConfig();
    expect(config.excluded_projects).toContain("-Users-test-alpha");
    db.close();
  });

  it("exclude takes the conversations out of the word index too", async () => {
    const db = makeDb();
    addIndexed(db, "-Users-test-alpha", "a1");
    db.exec("INSERT INTO chunks (session_id, chunk_index, role, content) SELECT id, 0, 'turn', '초기설정을' FROM sessions");
    await fillCjkIndex(db);
    const indexed = () => db.prepare("SELECT COUNT(*) FROM chunks_cjk_docsize").pluck().get();
    expect(indexed()).toBe(1);
    await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] });
    await vi.waitFor(() => expect(indexed()).toBe(0));
    db.close();
  });

  it("exclude returns not_found when path doesn't match any project", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, {
      action: "exclude",
      projects: ["/nonexistent/path"],
    });
    const result = JSON.parse(response.content[0].text);
    expect(result.not_found).toContain("/nonexistent/path");
    db.close();
  });

  it("exclude skips already-excluded projects", async () => {
    const db = makeDb();
    saveUserConfig({ excluded_projects: ["-Users-test-alpha"] });

    const response = await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] });
    const result = JSON.parse(response.content[0].text);

    expect(result.status).toBe("ok");
    expect(result.skipped).toContain("-Users-test-alpha");
    expect(result.excluded.length).toBe(0);
    db.close();
  });

  it("exclude deletes what was indexed on request after the exclusion", async () => {
    const db = makeDb();
    await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] });
    addIndexed(db, "-Users-test-alpha", "s1");

    const result = JSON.parse((await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] })).content[0].text);
    expect(result.sessions_deleted).toBe(1);
    expect(loadUserConfig().excluded_projects).toEqual(["-Users-test-alpha"]);
    db.close();
  });

  it("exclude is refused while another process is indexing", async () => {
    const db = makeDb();
    addIndexed(db, "-Users-test-alpha", "s1");
    writeFileSync(join(loreDir, "index.lock"), String(process.ppid));

    const result = await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] });
    expect(result.content[0].text).toContain("indexing is in progress");
    expect(loadUserConfig().excluded_projects).toEqual([]);
    expect(getSessionCount(db)).toBe(1);
    db.close();
  });

  it("list shows excluded status after exclude", async () => {
    const db = makeDb();
    await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] });

    const response = await handleManageProjects(db, { action: "list" });
    const result = JSON.parse(response.content[0].text);

    expect(result.excluded_count).toBe(1);
    const alpha = result.projects.find((p: any) => p.dir_name === "-Users-test-alpha");
    expect(alpha.excluded).toBe(true);
    db.close();
  });

  it("include removes a project from excluded_projects", async () => {
    const db = makeDb();
    saveUserConfig({ excluded_projects: ["-Users-test-alpha", "-Users-test-beta"] });

    const response = await handleManageProjects(db, { action: "include", projects: ["-Users-test-alpha"] });
    const result = JSON.parse(response.content[0].text);

    expect(result.status).toBe("ok");
    expect(result.included).toContain("-Users-test-alpha");

    const config = loadUserConfig();
    expect(config.excluded_projects).not.toContain("-Users-test-alpha");
    expect(config.excluded_projects).toContain("-Users-test-beta");
    db.close();
  });

  it("include returns not_found when path doesn't match excluded project", async () => {
    const db = makeDb();
    saveUserConfig({ excluded_projects: ["-Users-test-alpha"] });
    const response = await handleManageProjects(db, {
      action: "include",
      projects: ["/nonexistent/path"],
    });
    const result = JSON.parse(response.content[0].text);
    expect(result.not_found).toContain("/nonexistent/path");
    db.close();
  });

  it("exclude requires projects param", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, { action: "exclude" });
    const result = JSON.parse(response.content[0].text);
    expect(result.error).toBeDefined();
    db.close();
  });

  it("include requires projects param", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, { action: "include" });
    const result = JSON.parse(response.content[0].text);
    expect(result.error).toBeDefined();
    db.close();
  });

  it("projects are sorted: indexed first, excluded last, then by session count", async () => {
    const db = makeDb();
    saveUserConfig({ excluded_projects: ["-Users-test-beta"] });

    const response = await handleManageProjects(db, { action: "list" });
    const result = JSON.parse(response.content[0].text);

    // Excluded project should be last
    const lastProject = result.projects[result.projects.length - 1];
    expect(lastProject.dir_name).toBe("-Users-test-beta");
    expect(lastProject.excluded).toBe(true);
    db.close();
  });

  it("exclude accepts full path and converts to dirName", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, {
      action: "exclude",
      projects: ["/Users/test/alpha"],
    });
    const result = JSON.parse(response.content[0].text);
    expect(result.excluded).toContain("-Users-test-alpha");
    db.close();
  });

  it("exclude accepts dirName directly", async () => {
    const db = makeDb();
    const response = await handleManageProjects(db, {
      action: "exclude",
      projects: ["-Users-test-alpha"],
    });
    const result = JSON.parse(response.content[0].text);
    expect(result.excluded).toContain("-Users-test-alpha");
    db.close();
  });

  it("exclude uses exact match and does not exclude prefix-matching projects", async () => {
    const db = makeDb();
    // alpha is a prefix of alpha-extra (simulated via dir names)
    mkdirSync(join(projectsDir, "-Users-test-alpha-extra"), { recursive: true });
    writeFileSync(join(projectsDir, "-Users-test-alpha-extra", "s4.jsonl"), DUMMY_LINE);

    // Exact match on dir_name — should only exclude alpha
    const response = await handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] });
    const result = JSON.parse(response.content[0].text);

    expect(result.status).toBe("ok");
    expect(result.excluded.length).toBe(1);

    const config = loadUserConfig();
    expect(config.excluded_projects).toContain("-Users-test-alpha");
    expect(config.excluded_projects).not.toContain("-Users-test-alpha-extra");
    db.close();
  });

  it("list includes codex projects when CODEX_SESSIONS_DIR is set", async () => {
    const codexDir = join(tempDir, "codex-sessions");
    mkdirSync(join(codexDir, "2026", "01", "01"), { recursive: true });
    writeFileSync(
      join(codexDir, "2026", "01", "01", "rollout-2026-01-01T00-00-00-aaa-bbb-ccc-ddd-eee.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "x", cwd: "/Users/test/myproject" } }) + "\n"
    );

    process.env.CODEX_SESSIONS_DIR = codexDir;
    process.env.CLAUDE_PROJECTS_DIR = join(tempDir, "claude-empty");
    mkdirSync(join(tempDir, "claude-empty"), { recursive: true });

    const db = makeDb();
    const result = await handleManageProjects(db, { action: "list" });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.projects.some((p: any) => p.dir_name?.includes("codex-"))).toBe(true);

    delete process.env.CODEX_SESSIONS_DIR;
    delete process.env.CLAUDE_PROJECTS_DIR;
    db.close();
  });

  it("counts and excludes a project whose transcripts are gone but still in the index", async () => {
    const db = makeDb();
    addIndexed(db, "-Users-test-old", "old-1");

    const list = JSON.parse((await handleManageProjects(db, { action: "list" })).content[0].text);
    expect(list.only_in_index).toMatch(/^1 more project/);
    expect(list.projects.map((p: any) => p.dir_name)).not.toContain("-Users-test-old");

    const result = JSON.parse((await handleManageProjects(db, { action: "exclude", projects: ["/Users/test/old"] })).content[0].text);
    expect(result).toMatchObject({ excluded: ["-Users-test-old"], sessions_deleted: 1 });
    expect(loadUserConfig().excluded_projects).toEqual(["-Users-test-old"]);
    db.close();
  });

  it("counts conversations on disk and in the index once", async () => {
    const db = makeDb();
    addIndexed(db, "-Users-test-alpha", "s1", "old-1"); // s1 is also on disk
    const list = JSON.parse((await handleManageProjects(db, { action: "list" })).content[0].text);
    expect(list.projects.find((p: any) => p.dir_name === "-Users-test-alpha").session_count).toBe(2);
    db.close();
  });

  it("list shows an exclusion whose folder is gone, and include undoes it", async () => {
    saveUserConfig({ excluded_projects: ["-Users-test-gone"] });
    const db = makeDb();
    const list = JSON.parse((await handleManageProjects(db, { action: "list" })).content[0].text);
    expect(list.projects).toContainEqual({ dir_name: "-Users-test-gone", name: "-Users-test-gone", session_count: 0, excluded: true });

    await handleManageProjects(db, { action: "include", projects: ["/Users/test/gone"] });
    expect(loadUserConfig().excluded_projects).toEqual([]);
    db.close();
  });

  it("list, exclude and include agy projects", async () => {
    const { writeAgyConversation, writeAgySummaries, agyUserPayload } = await import("./helpers/agy-fixture.js");
    const agyDir = join(tempDir, "agy");
    writeAgyConversation(agyDir, "agy-conv-1", [{ type: 14, payload: agyUserPayload("hello") }]);
    writeAgySummaries(agyDir, [{ id: "agy-conv-1", workspace: "/Users/test/web_app" }]);
    process.env.AGY_DIR = agyDir;

    const db = makeDb();
    const list = JSON.parse((await handleManageProjects(db, { action: "list" })).content[0].text);
    expect(list.projects.some((p: any) => p.dir_name === "agy--Users-test-web-app" && p.session_count === 1)).toBe(true);

    const ex = JSON.parse((await handleManageProjects(db, { action: "exclude", projects: ["agy--Users-test-web-app"] })).content[0].text);
    expect(ex.excluded).toEqual(["agy--Users-test-web-app"]);

    const inc = JSON.parse((await handleManageProjects(db, { action: "include", projects: ["agy--Users-test-web-app"] })).content[0].text);
    expect(inc.included).toEqual(["agy--Users-test-web-app"]);
    db.close();
  });
});

it("excludes a project by a folder path with a space", async () => {
  mkdirSync(join(projectsDir, "-Users-test-my-app"));
  const db = makeDb();
  const response = await handleManageProjects(db, { action: "exclude", projects: ["/Users/test/my app"] });
  expect(JSON.parse(response.content[0].text).excluded).toEqual(["-Users-test-my-app"]);
  db.close();
});

it("does not overwrite a config.json that cannot be read", async () => {
  const path = join(loreDir, "config.json");
  const broken = '{ "excluded_projects": ["-Users-test-beta"], }';
  writeFileSync(path, broken);
  const db = makeDb();
  await expect(handleManageProjects(db, { action: "exclude", projects: ["-Users-test-alpha"] })).rejects.toThrow(/config\.json/);
  expect(readFileSync(path, "utf-8")).toBe(broken);
  db.close();
});
