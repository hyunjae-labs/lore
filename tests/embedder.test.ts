import { describe, it, expect } from "vitest";
import { getEmbedder } from "../src/embedder/index.js";

describe("Embedder", () => {
  it("embeds a single text and returns 384d vector", async () => {
    const embedder = await getEmbedder();
    const result = await embedder.embed("passage: Hello world");
    expect(result).toBeInstanceOf(Float32Array);
    expect(result.length).toBe(384);
  }, 60000);

  it("embeds a batch of texts", async () => {
    const embedder = await getEmbedder();
    const results = await embedder.embedBatch([
      "passage: First text",
      "passage: Second text"
    ]);
    expect(results.length).toBe(2);
    expect(results[0].length).toBe(384);
    expect(results[1].length).toBe(384);
  }, 60000);

  it("produces different vectors for different semantic content", async () => {
    const embedder = await getEmbedder();
    const a = await embedder.embed("query: authentication middleware");
    const b = await embedder.embed("query: banana bread recipe");
    // Cosine similarity should be low for unrelated content
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i]; normA += a[i] * a[i]; normB += b[i] * b[i];
    }
    const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
    expect(similarity).toBeLessThan(0.8);
  }, 60000);

  it("produces similar vectors for related content", async () => {
    const embedder = await getEmbedder();
    const a = await embedder.embed("query: fix authentication bug");
    const b = await embedder.embed("query: repair auth issue");
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i]; normA += a[i] * a[i]; normB += b[i] * b[i];
    }
    const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
    expect(similarity).toBeGreaterThan(0.7);
  }, 60000);
});

import { resolveDevice, type DeviceProbe } from "../src/embedder/index.js";

describe("resolveDevice", () => {
  const linux = (hasNvidiaDriver: boolean, hasCudaLibs: boolean): DeviceProbe => ({
    platform: "linux", arch: "x64", hasNvidiaDriver, hasCudaLibs,
  });

  it("uses CPU on Linux without an NVIDIA driver (no CUDA attempt)", () => {
    expect(resolveDevice(undefined, linux(false, false))).toEqual({ device: "cpu" });
    expect(resolveDevice("auto", linux(false, false))).toEqual({ device: "cpu" });
  });

  it("uses CPU with a hint when the driver is there but CUDA libraries are missing", () => {
    const r = resolveDevice(undefined, linux(true, false));
    expect(r.device).toBe("cpu");
    expect(r.warning).toContain("LORE_DEVICE=cuda");
  });

  it("uses CUDA when driver and libraries are present", () => {
    expect(resolveDevice(undefined, linux(true, true))).toEqual({ device: "cuda" });
  });

  it("uses CPU on macOS", () => {
    expect(resolveDevice(undefined, { platform: "darwin", arch: "arm64", hasNvidiaDriver: false, hasCudaLibs: false }))
      .toEqual({ device: "cpu" });
  });

  it("honours an explicit LORE_DEVICE", () => {
    expect(resolveDevice("cuda", linux(false, false))).toEqual({ device: "cuda" });
    expect(resolveDevice(" CPU ", linux(true, true))).toEqual({ device: "cpu" });
  });
});
