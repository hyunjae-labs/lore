import type { FeatureExtractionPipeline } from "@huggingface/transformers";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { EMBEDDING_PRESETS, LEGACY_EMBEDDING_MODEL, type EmbeddingPreset } from "../config.js";
import { EmbedderProcess } from "./client.js";

// One pipeline per preset, created lazily and shared.
const initPromises = new Map<string, Promise<FeatureExtractionPipeline>>();

/**
 * A download that was cut off leaves a short file in the model cache, and every
 * later load fails on it. Removes the cached model so that it is downloaded
 * again, unless a file is so new that another session may still be writing it.
 */
export function removeCutOffModel(modelDir: string): boolean {
  if (!existsSync(modelDir)) return false;
  const files = readdirSync(modelDir, { recursive: true, encoding: "utf-8" }).map((name) => statSync(join(modelDir, name)));
  if (files.some((file) => file.isFile() && file.mtimeMs > Date.now() - 60_000)) return false;
  rmSync(modelDir, { recursive: true, force: true });
  return true;
}

/** The errors for a JSON file and for a model file that end too early. */
function isCutOff(err: unknown): boolean {
  return err instanceof Error && (err.name === "SyntaxError" || /protobuf parsing failed/i.test(err.message));
}

/** The cached model was cut off and is removed: a new process downloads it again. */
export class CutOffModelError extends Error {
  constructor() {
    super("The download of the search model was cut off earlier. It is downloaded again on the next run.");
  }
}

async function createPipeline(preset: EmbeddingPreset, device: string): Promise<FeatureExtractionPipeline> {
  // Loaded here so that the MCP server, which embeds in another process, never loads it
  const { env, pipeline } = await import("@huggingface/transformers");
  // Cast keeps tsc from expanding pipeline()'s huge overload union (TS2590)
  const load = (): Promise<FeatureExtractionPipeline> =>
    (pipeline as any)("feature-extraction", preset.modelId, { dtype: preset.dtype, device });
  const p = await load().catch((err) => {
    if (!isCutOff(err) || !env.cacheDir || !removeCutOffModel(join(env.cacheDir, preset.modelId))) throw err;
    // Not loaded again here: after a failed load, transformers.js fails every later one in this process
    throw new CutOffModelError();
  });
  // Tokenizer truncation length. For e5-small this matches its own config (512).
  // The granite tokenizer config allows 32768 tokens; capping at 2048 keeps
  // memory and time per chunk bounded.
  if (p.tokenizer) {
    (p.tokenizer as any).model_max_length = preset.maxTokens;
  }
  return p;
}

export interface DeviceProbe {
  platform: NodeJS.Platform;
  arch: string;
  /** NVIDIA kernel driver loaded (Linux: /proc/driver/nvidia/version exists). */
  hasNvidiaDriver: boolean;
  /** CUDA 12 runtime libraries that onnxruntime's CUDA provider needs can be found. */
  hasCudaLibs: boolean;
}

const CUDA_LIBS = ["libcublasLt.so.12", "libcudart.so.12", "libcudnn.so.9"];

function findLibrary(name: string): boolean {
  const dirs = [
    ...(process.env.LD_LIBRARY_PATH ?? "").split(":"),
    "/usr/lib/x86_64-linux-gnu",
    "/usr/lib64",
    "/usr/lib",
    "/usr/local/lib",
    "/usr/local/cuda/lib64",
    "/usr/local/cuda/targets/x86_64-linux/lib",
  ].filter(Boolean);
  if (dirs.some((d) => existsSync(join(d, name)))) return true;
  try {
    // The dynamic linker cache covers libraries installed in other places.
    return execFileSync("ldconfig", ["-p"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).includes(name);
  } catch {
    return false;
  }
}

export function probeDevice(): DeviceProbe {
  const isLinuxX64 = process.platform === "linux" && process.arch === "x64";
  const hasNvidiaDriver = isLinuxX64 && existsSync("/proc/driver/nvidia/version");
  return {
    platform: process.platform,
    arch: process.arch,
    hasNvidiaDriver,
    hasCudaLibs: hasNvidiaDriver && CUDA_LIBS.every(findLibrary),
  };
}

/**
 * Device to ask transformers.js for.
 *
 * - LORE_DEVICE set to anything but "auto": used as given.
 * - Otherwise CUDA only when an NVIDIA driver and the CUDA 12 libraries are
 *   both present, else CPU. transformers.js's own "auto" tries CUDA first on
 *   every Linux x64 machine, and after that fails every later session in the
 *   process fails with the same error, so a CPU fallback cannot recover.
 */
export function resolveDevice(requested: string | undefined, probe: DeviceProbe): { device: string; warning?: string } {
  const want = requested?.trim().toLowerCase();
  if (want && want !== "auto") return { device: want };
  if (probe.hasNvidiaDriver && probe.hasCudaLibs) return { device: "cuda" };
  if (probe.hasNvidiaDriver) {
    return {
      device: "cpu",
      warning: [
        "[lore] NVIDIA driver found, but the CUDA 12 libraries onnxruntime needs (libcublasLt.so.12, libcudart.so.12, libcudnn.so.9) are not, so lore uses the CPU (slower indexing).",
        "To use the GPU: pip install nvidia-cublas-cu12 nvidia-cudnn-cu12 nvidia-cuda-runtime-cu12, add their lib folders to LD_LIBRARY_PATH, then set LORE_DEVICE=cuda.",
        "To hide this message: LORE_DEVICE=cpu",
      ].join("\n"),
    };
  }
  return { device: "cpu" };
}

async function initPipeline(preset: EmbeddingPreset): Promise<FeatureExtractionPipeline> {
  const cached = initPromises.get(preset.name);
  if (cached) return cached;

  const { device, warning } = resolveDevice(process.env.LORE_DEVICE, probeDevice());
  if (warning) console.error(warning);

  const promise = (async () => {
    try {
      return await createPipeline(preset, device);
    } catch (err) {
      const msg = String(err);
      if (device !== "cpu" && /cuda|cublas|cudnn|cudart|provider/i.test(msg)) {
        throw new Error(
          `${msg}\n[lore] Could not start the "${device}" device. Set LORE_DEVICE=cpu to use the CPU.`
        );
      }
      throw err;
    }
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

let embedderProcess: EmbedderProcess | null = null;

/**
 * From now on getEmbedder() runs the model in a process of its own, which ends
 * when it is not used. For the MCP server; the CLI commands end by themselves.
 */
export function embedInOwnProcess(): void {
  embedderProcess ??= new EmbedderProcess(new URL("./process.js", import.meta.url));
}

/**
 * Returns an embedder for the given preset. Inputs are embedded as given:
 * callers are responsible for adding the preset's query/passage prefix.
 */
export async function getEmbedder(
  preset: EmbeddingPreset = EMBEDDING_PRESETS[LEGACY_EMBEDDING_MODEL]
): Promise<Embedder> {
  if (embedderProcess) return embedderProcess.getEmbedder(preset);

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
