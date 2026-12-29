#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync, spawn } from "node:child_process";
import { startServer } from "./server.js";
import { CONFIG } from "./config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8"));
const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v") || args.includes("version")) {
  console.log(`getlore v${pkg.version}`);
  process.exit(0);
}

if (args.includes("update")) {
  const current = pkg.version;
  console.log(`Current version: v${current}`);
  console.log("Checking for updates...");

  try {
    const latest = execSync("npm view getlore version", { encoding: "utf-8" }).trim();

    if (latest === current) {
      console.log(`getlore is up to date (v${current})`);
    } else {
      console.log(`New version available: v${current} → v${latest}`);
      console.log("Updating...");
      execSync("npm install -g getlore@latest", { stdio: "inherit" });
      console.log(`Updated to v${latest}`);
    }
  } catch {
    console.error("Update failed. Try manually: npm install -g getlore@latest");
  }
  process.exit(0);
}

// After onnxruntime is loaded, process.exit() aborts in its thread pool
// teardown ("mutex lock failed", exit 134). The CLI commands below set
// process.exitCode and let the process end on its own instead.
let cliCommand = false;

if (args[0] === "index") {
  cliCommand = true;
  // --background: spawn detached child and exit immediately (for hooks)
  if (args.includes("--background")) {
    const scriptPath = fileURLToPath(import.meta.url);
    const forwardArgs = args.filter((a) => a !== "--background");
    const child = spawn(process.execPath, [scriptPath, ...forwardArgs], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    process.exit(0);
  }

  // Parse CLI flags
  const modeIdx = args.indexOf("--mode");
  const mode = modeIdx !== -1 && args[modeIdx + 1] ? args[modeIdx + 1] as "rebuild" | "cancel" : undefined;
  const projectIdx = args.indexOf("--project");
  const project = projectIdx !== -1 && args[projectIdx + 1] ? args[projectIdx + 1] : undefined;

  const { getDb, closeDb } = await import("./db/index.js");
  const { handleIndex, waitForIndexComplete, getIndexProgress } = await import("./tools/index-tool.js");

  const db = getDb(CONFIG.dbPath);
  const resultData = await handleIndex(db, { mode, project }).then(
    (result) => JSON.parse(result.content[0].text),
    (err) => ({ status: "error", message: err instanceof Error ? err.message : String(err) }),
  );
  console.error(`lore: ${resultData.message || resultData.status}`);
  let exitCode = resultData.status === "started" || resultData.status === "ok" ? 0 : 1;

  if (resultData.status === "started") {
    // Wait for the whole run (the default 60 s limit made the CLI, and the
    // SessionEnd hook, stop large runs after a minute).
    await waitForIndexComplete(Number.POSITIVE_INFINITY);
    const final = getIndexProgress();
    console.error(`lore: done — ${final.sessionsIndexed} indexed, ${final.sessionsSkipped} skipped, ${final.chunksCreated} chunks`);
    if (final.error) {
      console.error(`lore: ${final.error}`);
      exitCode = 1;
    }
  }

  closeDb();
  process.exitCode = exitCode;
}

if (args[0] === "reembed") {
  cliCommand = true;
  const { EMBEDDING_PRESETS, isEmbeddingPreset, loadUserConfig, resolveRequestedEmbeddingModel } = await import("./config.js");
  const modelIdx = args.indexOf("--model");
  if (modelIdx !== -1 && !args[modelIdx + 1]) {
    console.error(`Usage: getlore reembed [--model <${Object.keys(EMBEDDING_PRESETS).join("|")}>]`);
    process.exit(1);
  }
  if (modelIdx === -1) {
    try {
      loadUserConfig(); // embedding_model may be in it: do not take the default for hours of work
    } catch (err) {
      console.error(`lore: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  }
  const model = modelIdx !== -1 ? args[modelIdx + 1] : resolveRequestedEmbeddingModel();
  if (!isEmbeddingPreset(model)) {
    console.error(`Unknown model "${model}". Available: ${Object.keys(EMBEDDING_PRESETS).join(", ")}`);
    process.exit(1);
  }

  const { getDb, closeDb } = await import("./db/index.js");
  const { acquireLock, releaseLock } = await import("./tools/index-tool.js");
  const { reembed } = await import("./tools/reembed.js");

  const loreDir = CONFIG.loreDir;
  const { mkdirSync } = await import("node:fs");
  mkdirSync(loreDir, { recursive: true, mode: 0o700 });
  if (!acquireLock(loreDir)) {
    console.error("lore: another indexing process is running; try again when it finishes.");
    process.exit(1); // model not loaded yet, safe to exit directly
  }

  let exitCode = 0;
  try {
    const db = getDb(CONFIG.dbPath);
    const result = await reembed(db, { model, dbPath: CONFIG.dbPath });
    if (result.backupPath) console.log(`reembed: backup kept at ${result.backupPath}`);
  } catch (err) {
    console.error("lore: reembed failed:", err instanceof Error ? err.message : err);
    console.error("lore: the previous index is still in place; re-run the same command to resume.");
    exitCode = 1;
  } finally {
    closeDb();
    releaseLock(loreDir);
  }
  process.exitCode = exitCode;
}

if (!cliCommand) {
  startServer(pkg.version).catch((err) => {
    console.error("Failed to start lore:", err);
    process.exit(1);
  });
}
