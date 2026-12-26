import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fork, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { EMBEDDING_PRESETS } from "../src/config.js";
import { EmbedderProcess } from "../src/embedder/client.js";
import { removeCutOffModel } from "../src/embedder/index.js";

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

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lore-embedder-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 })); // Windows keeps files of an ending process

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

  it("sends what was waiting to a new process when one ends by itself", async () => {
    const embedder = await new EmbedderProcess(fake, 200).getEmbedder(preset);
    const [before] = await embedder.embed("a");
    const [first, second] = await Promise.all([embedder.embed("slow"), embedder.embed(`crash:${join(dir, "once")}`)]);
    expect(first[0]).not.toBe(before);
    expect(second[0]).toBe(first[0]);
  });

  it("replaces a process that no longer answers", async () => {
    const embedder = await new EmbedderProcess(fake, 200, 300).getEmbedder(preset);
    const [before] = await embedder.embed("a");
    const [after] = await embedder.embed(`hang:${join(dir, "once")}`);
    expect(after).not.toBe(before);
    expect(alive(before)).toBe(false);
  });

  it("gives up after the second time, and answers the next request", async () => {
    const embedder = await new EmbedderProcess(fake, 200, 300).getEmbedder(preset);
    await expect(embedder.embed("crash")).rejects.toThrow("code 3");
    expect((await embedder.embed("a"))[0]).toBeGreaterThan(0);
  });

  it("passes on an error of the model", async () => {
    const embedder = await new EmbedderProcess(fake, 50).getEmbedder(preset);
    await expect(embedder.embed("fail")).rejects.toThrow("no model");
  });

  it("sets no limit for loading a model, which may download it first", async () => {
    const slow = new EmbedderProcess(fake, 50, 100).getEmbedder({ ...preset, name: "slow-to-load" });
    await expect(slow).resolves.toBeDefined();
  });

  it("rejects getEmbedder when the process cannot start", async () => {
    const missing = new EmbedderProcess(new URL("./missing.mjs", fake), 50);
    await expect(missing.getEmbedder(preset)).rejects.toThrow("embedding process failed");
  });
});

describe("removeCutOffModel", () => {
  const model = () => {
    const modelDir = join(dir, "org", "model");
    mkdirSync(join(modelDir, "onnx"), { recursive: true });
    writeFileSync(join(modelDir, "onnx", "model.onnx"), "short");
    return modelDir;
  };

  it("removes the cached model so that it is downloaded again", () => {
    const modelDir = model();
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(join(modelDir, "onnx", "model.onnx"), old, old);
    expect(removeCutOffModel(modelDir)).toBe(true);
    expect(existsSync(modelDir)).toBe(false);
  });

  it("leaves a model that another session may still be downloading", () => {
    const modelDir = model();
    expect(removeCutOffModel(modelDir)).toBe(false);
    expect(existsSync(join(modelDir, "onnx", "model.onnx"))).toBe(true);
  });

  it("does nothing without a cached model", () => {
    expect(removeCutOffModel(join(dir, "none"))).toBe(false);
  });
});

// Runs the built program (CI builds before it tests)
const dist = join(import.meta.dirname, "..", "dist");

describe.skipIf(!process.env.CI && !existsSync(dist))("the built program", () => {
  const childrenOf = (pid: number) =>
    new Promise<string>((resolve) => {
      let out = "";
      const ps =
        process.platform === "win32"
          ? spawn("powershell", ["-NoProfile", "-Command",
              'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }'])
          : spawn("ps", ["-A", "-o", "pid=,ppid=,command="]);
      ps.stdout.on("data", (data) => (out += data));
      ps.on("close", () =>
        resolve(out.split("\n").filter((line) => line.trim().split(/\s+/)[1] === String(pid)).join("\n")));
    });

  it("ends the embedding process after an error, since loading would fail in it from then on", async () => {
    const child = fork(join(dist, "embedder", "process.js"), { serialization: "advanced" });
    const replies: unknown[] = [];
    child.on("message", (reply) => replies.push(reply));
    const exit = new Promise((resolve) => child.on("exit", resolve));
    child.send({ id: 1, preset: "no such model", texts: [] });
    await exit;
    expect(replies).toEqual([{ id: 1, error: expect.stringContaining("no such model") }]);
  }, 20_000);

  it("searches with the model in a process of its own, which ends with the server", async () => {
    const client = new Client({ name: "test", version: "0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(dist, "index.js")],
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
    }
  }, 60_000);
});
