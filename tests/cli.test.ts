import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const transport = vi.hoisted(() => ({ server: undefined as unknown }));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class { constructor() { return transport.server as object; } },
}));
vi.mock("../src/embedder/index.js", () => ({
  embedInOwnProcess: () => {},
  getEmbedder: async () => { throw new Error("no model"); },
}));

const { argv } = process;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-cli-test-"));
  vi.stubEnv("LORE_DIR", join(root, "lore"));
  vi.stubEnv("LORE_DB", join(root, "lore", "lore.db"));
  vi.stubEnv("CLAUDE_PROJECTS_DIR", join(root, "projects"));
  vi.stubEnv("CODEX_SESSIONS_DIR", join(root, "codex"));
  vi.stubEnv("AGY_DIR", join(root, "agy"));
  mkdirSync(join(root, "lore"));
  mkdirSync(join(root, "projects", "-w-app"), { recursive: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.resetModules();
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the exit code of `getlore index`", () => {
  const run = async (...args: string[]) => {
    process.argv = [argv[0], "getlore", "index", ...args];
    await import("../src/index.js");
    return process.exitCode;
  };

  it("is 1 for a project that is not there", async () => {
    expect(await run("--project", "/nope")).toBe(1);
  });

  it("is 1 while another run holds the lock", async () => {
    writeFileSync(join(root, "lore", "index.lock"), String(process.ppid));
    expect(await run()).toBe(1);
  });

  it("is 1 when the run ends with an error", async () => {
    expect(await run()).toBe(1); // the model does not load
  });

  it("is 1 when config.json cannot be read", async () => {
    writeFileSync(join(root, "lore", "config.json"), "{");
    expect(await run()).toBe(1);
  });

  it("is 0 otherwise", async () => {
    expect(await run("--mode", "cancel")).toBe(0);
  });
});

it("the MCP tools refuse a limit or count that is not a positive whole number", async () => {
  const [client, server] = InMemoryTransport.createLinkedPair();
  transport.server = server;
  await (await import("../src/server.js")).startServer();
  const lore = new Client({ name: "test", version: "0" });
  await lore.connect(client);
  try {
    for (const value of [2.5, -1, 0]) {
      for (const [name, args] of [
        ["search", { query: "x", limit: value }],
        ["list_sessions", { limit: value }],
        ["get_context", { chunk_id: 1, count: value }],
      ] as const) {
        const answer = await lore.callTool({ name, arguments: args }).catch((err) => ({ isError: true, content: String(err) }));
        expect(answer.isError, `${name} ${value}`).toBe(true);
        expect(JSON.stringify(answer.content)).toMatch(/validation/i);
      }
    }
    expect((await lore.callTool({ name: "list_sessions", arguments: { limit: 5 } })).isError).toBeFalsy();
  } finally {
    await lore.close();
    (await import("../src/db/index.js")).closeDb();
  }
});
