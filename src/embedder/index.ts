import { pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { EMBEDDING_PRESETS, LEGACY_EMBEDDING_MODEL, type EmbeddingPreset } from "../config.js";

// One pipeline per preset, created lazily and shared.
const initPromises = new Map<string, Promise<FeatureExtractionPipeline>>();

async function createPipeline(preset: EmbeddingPreset, device: string): Promise<FeatureExtractionPipeline> {
  // Cast keeps tsc from expanding pipeline()'s huge overload union (TS2590)
  const p = (await (pipeline as any)("feature-extraction", preset.modelId, {
    dtype: preset.dtype,
    device,
  })) as FeatureExtractionPipeline;
  // Tokenizer truncation length. For e5-small this matches its own config (512).
  // The granite tokenizer config allows 32768 tokens; capping at 2048 keeps
  // memory and time per chunk bounded.
  if (p.tokenizer) {
    (p.tokenizer as any).model_max_length = preset.maxTokens;
  }
  return p;
}

async function initPipeline(preset: EmbeddingPreset): Promise<FeatureExtractionPipeline> {
  const cached = initPromises.get(preset.name);
  if (cached) return cached;

  const device = process.env.LORE_DEVICE || "auto";

  const promise = (async () => {
    if (device === "auto") {
      try {
        return await createPipeline(preset, "auto");
      } catch (err) {
        const msg = String(err);
        const isCudaMissing = msg.includes("libcublasLt") || msg.includes("libcudart") ||
          msg.includes("providers_cuda") || msg.includes("CUDA");

        if (isCudaMissing) {
          // GPU exists but CUDA libraries not found — guide user to fix
          console.error([
            "[lore] NVIDIA GPU detected but required CUDA libraries are missing.",
            "Without GPU acceleration, indexing will be extremely slow (CPU only).",
            "",
            "Quick fix (pip):",
            "  pip install nvidia-cublas-cu12 nvidia-cudnn-cu12",
            '  export LD_LIBRARY_PATH=$(python3 -c "import nvidia.cublas.lib, nvidia.cudnn.lib; print(nvidia.cublas.lib.__path__[0]+\\\":\\\"+nvidia.cudnn.lib.__path__[0])"):$LD_LIBRARY_PATH',
            "",
            "Or force CPU mode: LORE_DEVICE=cpu",
            "Falling back to CPU for now...",
          ].join("\n"));
        } else {
          console.error("[lore] Auto device failed, falling back to CPU:", msg.slice(0, 200));
        }

        // Fallback to CPU — slow but functional
        return await createPipeline(preset, "cpu");
      }
    }

    // Explicit device from env var (cpu, cuda, coreml, etc.)
    return await createPipeline(preset, device);
  })();

  initPromises.set(preset.name, promise);
  // Allow a retry after a failed load (e.g. network error while downloading)
  promise.catch(() => initPromises.delete(preset.name));
  return promise;
}

export interface Embedder {
  /** The preset this embedder was built for. Callers add queryPrefix / passagePrefix. */
  readonly preset: EmbeddingPreset;
  embed(text: string): Promise<Float32Array>;
  embedBatch(texts: string[], onProgress?: (done: number) => void): Promise<Float32Array[]>;
}

/**
 * Returns an embedder for the given preset. Inputs are embedded as given:
 * callers are responsible for adding the preset's query/passage prefix.
 */
export async function getEmbedder(
  preset: EmbeddingPreset = EMBEDDING_PRESETS[LEGACY_EMBEDDING_MODEL]
): Promise<Embedder> {
  const pipe = await initPipeline(preset);
  const opts = { pooling: preset.pooling, normalize: true } as const;

  return {
    preset,

    async embed(text: string): Promise<Float32Array> {
      const output = await pipe(text, opts);
      // tolist() returns [[...dims values...]] (shape [1, dims]), so flatten one level
      const nested = output.tolist() as number[][];
      const flat = nested[0] ?? (nested as unknown as number[]);
      return new Float32Array(flat);
    },

    async embedBatch(texts: string[], onProgress?: (done: number) => void): Promise<Float32Array[]> {
      const results: Float32Array[] = [];
      const batchSize = Math.max(1, preset.batchSize);
      for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const output = await pipe(batch, opts);
        const nested = output.tolist() as number[][];
        for (const vec of nested) {
          results.push(new Float32Array(vec));
        }
        onProgress?.(results.length);
      }
      return results;
    },
  };
}
