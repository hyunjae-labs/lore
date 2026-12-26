import { fork, type ChildProcess, type ForkOptions, type SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { EmbeddingPreset } from "../config.js";
import type { Embedder } from "./index.js";

/** Sent to the process in process.ts. No texts: only load the model. */
export interface EmbedRequest {
  id: number;
  preset: string;
  texts: string[];
}

/** Sent back: any number of `done` counts, then `vectors` or `error`. */
export type EmbedReply =
  | { id: number; done: number }
  | { id: number; vectors: Float32Array[] }
  | { id: number; error: string };

interface Pending {
  resolve(vectors: Float32Array[]): void;
  reject(err: Error): void;
  onProgress?: (done: number) => void;
}

const IDLE_MS = 5 * 60_000;

/**
 * Runs the embedding model in a child process that is ended when nothing was
 * embedded for a while, and started again by the next request.
 *
 * The MCP server lives as long as its Claude Code session, often for days, and
 * the loaded model takes 0.8 GB or more. Ending the process is the only way to
 * give that back: after pipeline.dispose() the memory stays with the process.
 */
export class EmbedderProcess {
  private child: ChildProcess | null = null;
  private readonly pending = new Map<number, Pending>();
  private lastId = 0;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly script: URL,
    private readonly idleMs: number = IDLE_MS,
  ) {}

  /** Rejects when the model cannot be loaded, as the in-process embedder does. */
  async getEmbedder(preset: EmbeddingPreset): Promise<Embedder> {
    await this.request(preset, []);
    return {
      preset,
      embed: async (text) => (await this.request(preset, [text]))[0],
      embedBatch: (texts, onProgress) => this.request(preset, texts, onProgress),
    };
  }

  private request(
    preset: EmbeddingPreset,
    texts: string[],
    onProgress?: (done: number) => void,
  ): Promise<Float32Array[]> {
    return new Promise((resolve, reject) => {
      const child = (this.child ??= this.start());
      const id = ++this.lastId;
      this.pending.set(id, { resolve, reject, onProgress });
      this.pendingChanged(child);
      child.send({ id, preset: preset.name, texts } satisfies EmbedRequest, (err) => {
        if (err) this.ended(child, err.message);
      });
    });
  }

  private start(): ChildProcess {
    const options: ForkOptions & Pick<SpawnOptions, "windowsHide"> = {
      serialization: "advanced", // passes Float32Array as it is
      // The server's stdout carries the MCP protocol, so nothing else may write to it
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      execArgv: [],
      windowsHide: true,
    };
    const child = fork(fileURLToPath(this.script), options);
    child.on("message", (reply) => this.receive(child, reply as EmbedReply));
    child.on("error", (err) => this.ended(child, err.message));
    child.on("exit", (code, signal) => this.ended(child, `it ended with ${signal ?? `code ${code}`}`));
    return child;
  }

  private receive(child: ChildProcess, reply: EmbedReply): void {
    const request = this.pending.get(reply.id);
    if (!request) return;
    if ("done" in reply) {
      request.onProgress?.(reply.done);
      return;
    }
    this.pending.delete(reply.id);
    this.pendingChanged(child);
    if ("error" in reply) request.reject(new Error(reply.error));
    // They arrive as views into one larger buffer. Copied, since callers store vector.buffer.
    else request.resolve(reply.vectors.map((vector) => new Float32Array(vector)));
  }

  /** The process is gone: fail what waits for it; the next request starts a new one. */
  private ended(child: ChildProcess, reason: string): void {
    if (this.child !== child) return; // stopped by the idle timer, or handled already
    clearTimeout(this.idleTimer);
    this.child = null;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const request of waiting) request.reject(new Error(`The embedding process failed: ${reason}`));
  }

  private pendingChanged(child: ChildProcess): void {
    clearTimeout(this.idleTimer);
    if (this.pending.size > 0) {
      child.ref();
      child.channel?.ref();
      return;
    }
    // At rest the process must not keep the server alive
    child.unref();
    child.channel?.unref();
    this.idleTimer = setTimeout(() => {
      this.child = null;
      child.kill("SIGKILL"); // it holds no state, and a normal exit aborts in onnxruntime's teardown
    }, this.idleMs).unref();
  }
}
