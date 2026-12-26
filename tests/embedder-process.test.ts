import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { EMBEDDING_PRESETS } from "../src/config.js";
import { EmbedderProcess } from "../src/embedder/client.js";

const preset = EMBEDDING_PRESETS["e5-small"];
const fake = pathToFileURL(join(import.meta.dirname, "helpers", "fake-embedder-process.mjs"));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const ended = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });

describe("EmbedderProcess", () => {
  it("uses one process while it is needed, ends it at rest and starts a new one", async () => {
    const embedder = await new EmbedderProcess(fake, 200).getEmbedder(preset);
    const [a, b] = await Promise.all([embedder.embed("a"), embedder.embed("b")]);
    expect(a).toBeInstanceOf(Float32Array);
    expect(a.buffer.byteLength).toBe(a.byteLength); // callers store the buffer
    expect(b[0]).toBe(a[0]);

    await ended(a[0]);
    const later = await embedder.embed("c");
    expect(later[0]).not.toBe(a[0]);
    await ended(later[0]);
  });

  it("does not end the process while it is still working", async () => {
    const embedder = await new EmbedderProcess(fake, 50).getEmbedder(preset);
    const [pid] = await embedder.embed("slow"); // takes longer than the 50 ms
    expect(pid).toBeGreaterThan(0);
    await ended(pid);
  });

  it("reports progress and returns one vector per text", async () => {
    const embedder = await new EmbedderProcess(fake, 50).getEmbedder(preset);
    const progress: number[] = [];
    const vectors = await embedder.embedBatch(["a", "b", "c"], (done) => progress.push(done));
    expect(vectors).toHaveLength(3);
    expect(progress).toEqual([1, 2, 3]);
  });

  it("fails the request when the model or the process fails, and recovers", async () => {
    const embedder = await new EmbedderProcess(fake, 50).getEmbedder(preset);
    await expect(embedder.embed("fail")).rejects.toThrow("no model");
    await expect(embedder.embed("crash")).rejects.toThrow("code 3");
    expect((await embedder.embed("a"))[0]).toBeGreaterThan(0);
  });

  it("rejects getEmbedder when the process cannot start", async () => {
    const missing = new EmbedderProcess(new URL("./missing.mjs", fake), 50);
    await expect(missing.getEmbedder(preset)).rejects.toThrow("embedding process failed");
  });
});

// Runs the built program (CI builds before it tests)
const dist = join(import.meta.dirname, "..", "dist", "index.js");

describe.skipIf(!process.env.CI && !existsSync(dist))("MCP server", () => {
  const childrenOf = (pid: number) =>
    new Promise<string>((resolve) => {
      let out = "";
      const ps = spawn("ps", ["-A", "-o", "pid=,ppid=,command="]);
      ps.stdout.on("data", (data) => (out += data));
      ps.on("close", () =>
        resolve(out.split("\n").filter((line) => line.trim().split(/\s+/)[1] === String(pid)).join("\n")));
    });

  it.skipIf(process.platform === "win32")("searches with the model in a process of its own, which ends with the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lore-server-"));
    const client = new Client({ name: "test", version: "0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [dist],
      env: { ...process.env, LORE_DIR: dir, LORE_DB: join(dir, "lore.db"), LORE_EMBED_MODEL: "e5-small" } as Record<string, string>,
    });
    try {
      await client.connect(transport);
      const server = transport.pid!;
      expect(await childrenOf(server)).not.toContain("embedder");

      const result = await client.callTool({ name: "search", arguments: { query: "hello" } });
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(JSON.parse(text).mode).toBe("hybrid");

      const child = await childrenOf(server);
      expect(child).toMatch(/embedder.process\.js/);
      process.kill(server, "SIGKILL");
      await ended(Number(child.trim().split(/\s+/)[0]));
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
