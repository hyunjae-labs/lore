// The process that holds the embedding model for the MCP server (see client.ts).
import { getEmbeddingPreset } from "../config.js";
import type { EmbedReply, EmbedRequest } from "./client.js";
import { getEmbedder } from "./index.js";

const reply = (message: EmbedReply): void => {
  process.send?.(message);
};

process.on("message", async ({ id, preset, texts }: EmbedRequest) => {
  try {
    const embedder = await getEmbedder(getEmbeddingPreset(preset));
    reply({ id, vectors: await embedder.embedBatch(texts, (done) => reply({ id, done })) });
  } catch (err) {
    reply({ id, error: err instanceof Error ? err.message : String(err) });
  }
});

// The server is gone. SIGKILL because a normal exit aborts in onnxruntime's teardown.
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
