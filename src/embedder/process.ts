// The process that holds the embedding model for the MCP server (see client.ts).
import { getEmbeddingPreset } from "../config.js";
import type { EmbedReply, EmbedRequest } from "./client.js";
import { CutOffModelError, getEmbedder } from "./index.js";

// For when the server is gone. SIGKILL because a normal exit aborts in onnxruntime's teardown.
const quit = (): void => {
  process.kill(process.pid, "SIGKILL");
};

const reply = (message: EmbedReply): void => {
  process.send?.(message, undefined, undefined, (err) => {
    // After a failed load, transformers.js fails every later one in this process, so the next request gets a new one
    if (err || "error" in message) quit();
  });
};

process.on("message", async ({ id, preset, texts }: EmbedRequest) => {
  try {
    const embedder = await getEmbedder(getEmbeddingPreset(preset));
    reply({ id, vectors: await embedder.embedBatch(texts, (done) => reply({ id, done })) });
  } catch (err) {
    if (err instanceof CutOffModelError) return quit(); // the server sends the request to a new process
    reply({ id, error: err instanceof Error ? err.message : String(err) });
  }
});

process.on("disconnect", quit);
