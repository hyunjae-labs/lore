import { openSync, closeSync, readSync, unlinkSync, readFileSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import type Database from "better-sqlite3";
import { CONFIG } from "../config.js";
import {
  upsertProject,
  upsertSession,
  insertChunkWithVector,
  updateSessionMetadata,
  deleteSessionChunks,
  deleteProjectData,
} from "../db/queries.js";
import type { SessionRow } from "../db/queries.js";
import { parseLine, parseCodexLine } from "../indexer/parser.js";
import { groupIntoLogicalTurns, chunkTurns } from "../indexer/chunker.js";
import { getEmbedder } from "../embedder/index.js";
import { getDbEmbeddingPreset } from "../db/meta.js";
import { scanProjects, scanSessions, needsReindex, scanCodexProjectsAndSessions } from "../indexer/scanner.js";
import type { SessionInfo } from "../indexer/scanner.js";
import { scanAgyProjectsAndSessions, readAgyConversation, agyStepCount } from "../indexer/agy.js";

import { loadUserConfig, saveUserConfig } from "../config.js";
import { pathToDirName } from "../utils/path.js";
import { toolResult } from "./helpers.js";

// ── Background indexing state ────────────────────────────────────────────────

export interface SkipReasons {
  no_parseable_content: number;
  empty_file: number;
  read_error: number;
  no_chunks_after_processing: number;
}

export interface IndexProgress {
  running: boolean;
  sessionsScanned: number;
  sessionsIndexed: number;
  sessionsSkipped: number;
  sessionsTotal: number;
  chunksCreated: number;
  currentProject: string;
  currentSessionChunks: number;  // chunks in current session being processed
  currentSessionTotal: number;   // total chunks to embed for current session
  startedAt: number;
  completedAt: number | null;
  error: string | null;
  skipReasons: SkipReasons;
}

const progress: IndexProgress = {
  running: false,
  sessionsScanned: 0,
  sessionsIndexed: 0,
  sessionsSkipped: 0,
  sessionsTotal: 0,
  chunksCreated: 0,
  currentProject: "",
  currentSessionChunks: 0,
  currentSessionTotal: 0,
  startedAt: 0,
  completedAt: null,
  error: null,
  skipReasons: { no_parseable_content: 0, empty_file: 0, read_error: 0, no_chunks_after_processing: 0 },
};

export function getIndexProgress(): IndexProgress {
  return { ...progress };
}

/** Wait for background indexing to complete (for testing only) */
export async function waitForIndexComplete(timeoutMs = 60000): Promise<void> {
  const start = Date.now();
  while (progress.running && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ── Advisory lock (PID-based) ────────────────────────────────────────────────

export function acquireLock(loreDir: string): boolean {
  const lockPath = join(loreDir, "index.lock");
  try {
    // Check if existing lock is stale
    const content = readFileSync(lockPath, "utf-8");
    const pid = parseInt(content, 10);
    if (pid && !isProcessAlive(pid)) {
      unlinkSync(lockPath); // stale lock
    } else {
      return false; // active lock
    }
  } catch {
    // No lock file — proceed
  }
  try {
    writeFileSync(lockPath, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(loreDir: string): void {
  const lockPath = join(loreDir, "index.lock");
  try {
    // Only remove our own lock: another process (e.g. a long `getlore reembed`)
    // may hold it while this one exits.
    if (readFileSync(lockPath, "utf-8").trim() !== String(process.pid)) return;
    unlinkSync(lockPath);
  } catch { /* ignore */ }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Clean up lock on exit
process.on("exit", () => releaseLock(CONFIG.loreDir));
process.on("SIGINT", () => { releaseLock(CONFIG.loreDir); process.exit(130); });
process.on("SIGTERM", () => { releaseLock(CONFIG.loreDir); process.exit(143); });

// ── Orphan pruning ───────────────────────────────────────────────────────────

/**
 * Remove DB sessions whose JSONL files no longer exist on disk.
 * For each project: readdir -> compare with DB -> delete orphans.
 * If directory is gone, all sessions for that project are orphans.
 */
function pruneOrphanSessions(
  db: Database.Database,
  projectsToIndex: Array<{ dirName: string; dirPath: string; name: string }>
): number {
  let pruned = 0;

  const selectProject = db.prepare("SELECT id FROM projects WHERE dir_name = ?");
  const selectSessions = db.prepare("SELECT id, session_id FROM sessions WHERE project_id = ?");
  const deleteSession = db.prepare("DELETE FROM sessions WHERE id = ?");

  for (const project of projectsToIndex) {
    // Codex and agy virtual projects have no real directory — skip orphan check
    if (project.dirName.startsWith("codex-") || project.dirName.startsWith("agy-")) continue;

    const projectRow = selectProject.get(project.dirName) as { id: number } | undefined;
    if (!projectRow) continue;

    const dbSessions = selectSessions.all(projectRow.id) as Array<{ id: number; session_id: string }>;
    if (dbSessions.length === 0) continue;

    let diskFiles: Set<string>;
    try {
      const files = readdirSync(project.dirPath)
        .filter((name) => name.endsWith(".jsonl") && !name.startsWith("."));
      diskFiles = new Set(files.map((f) => basename(f, ".jsonl")));
    } catch {
      diskFiles = new Set();
    }

    for (const dbSession of dbSessions) {
      if (!diskFiles.has(dbSession.session_id)) {
        deleteSessionChunks(db, dbSession.id);
        deleteSession.run(dbSession.id);
        pruned++;
      }
    }
  }

  return pruned;
}

// ── JSONL reading ────────────────────────────────────────────────────────────

function readJsonlFromOffset(filePath: string, offset: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const fileSize = statSync(filePath).size;
    if (offset >= fileSize) return [];
    const length = fileSize - offset;
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, offset);
    return buffer.toString("utf-8").split("\n").filter(Boolean);
  } finally {
    closeSync(fd);
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

let cancelRequested = false;

export interface IndexParams {
  mode?: "rebuild" | "cancel";
  project?: string;
}

export async function handleIndex(
  db: Database.Database,
  params: IndexParams
): Promise<{ content: Array<{ type: string; text: string }> }> {

  // Cancel running indexing
  if (params.mode === "cancel") {
    if (!progress.running) {
      return toolResult({ status: "ok", message: "No indexing in progress." });
    }
    cancelRequested = true;
    return toolResult({ status: "ok", message: "Cancellation requested. Indexing will stop after current session completes." });
  }

  if (progress.running) {
    return toolResult({
      status: "already_running",
      ...getIndexProgress(),
      elapsed_ms: Date.now() - progress.startedAt,
      message: `Indexing in progress: ${progress.sessionsIndexed}/${progress.sessionsTotal} sessions. Use list_sessions or search while waiting.`,
    });
  }

  const loreDir = CONFIG.loreDir;
  const projectsBaseDir = CONFIG.claudeProjectsDir;

  if (!acquireLock(loreDir)) {
    return toolResult({
      status: "locked",
      message: "Another indexing process is running. Check status with list_sessions.",
    });
  }

  // Determine which projects to index (opt-out model):
  // - All projects are indexed by default unless excluded
  // - params.project → index that specific project (even if excluded)
  // - No params → index all non-excluded projects
  const allProjects = scanProjects(projectsBaseDir);
  const userConfig = loadUserConfig();
  const excludedSet = new Set(userConfig.excluded_projects);

  // Codex and agy conversations are grouped into virtual projects
  const codexProjectSessions = scanCodexProjectsAndSessions(CONFIG.codexSessionsDir);
  const agyProjectSessions = scanAgyProjectsAndSessions(CONFIG.agyDir);

  let projectsToIndex: typeof allProjects;
  // A Codex/agy virtual project explicitly requested with params.project
  let explicitVirtual: { project: typeof allProjects[0]; sessions: SessionInfo[] } | undefined;

  if (params.project) {
    const dirName = pathToDirName(params.project);
    const matches = (p: { dirName: string }) => p.dirName === dirName || p.dirName === params.project;
    const found = allProjects.find(matches);
    explicitVirtual = found
      ? undefined
      : [...codexProjectSessions, ...agyProjectSessions].find((vp) => matches(vp.project));
    if (!found && !explicitVirtual) {
      releaseLock(loreDir);
      return toolResult({
        status: "not_found",
        message: `Project not found: ${params.project}`,
      });
    }
    // User explicitly asked for this project — index it even if excluded
    projectsToIndex = found ? [found] : [];
  } else {
    projectsToIndex = allProjects.filter((p) => !excludedSet.has(p.dirName));
  }

  // Prune excluded_projects entries for Claude Code projects whose directories
  // no longer exist. Codex/agy exclusions are always kept: their virtual
  // projects only appear while sessions are found (and a scan can come back
  // empty when agy's summaries DB is briefly unreadable).
  const isVirtual = (d: string) => d.startsWith("codex-") || d.startsWith("agy-");
  const allDirNames = new Set(allProjects.map((p) => p.dirName));
  const staleExclusions = userConfig.excluded_projects.filter((d) => !allDirNames.has(d) && !isVirtual(d));
  if (staleExclusions.length > 0) {
    db.transaction(() => {
      for (const dirName of staleExclusions) {
        deleteProjectData(db, dirName);
      }
    })();
    userConfig.excluded_projects = userConfig.excluded_projects.filter((d) => allDirNames.has(d) || isVirtual(d));
    saveUserConfig(userConfig);
  }

  let totalSessions = 0;
  const projectSessions: Array<{ project: typeof allProjects[0]; sessions: ReturnType<typeof scanSessions> }> = [];
  for (const project of projectsToIndex) {
    const sessions = scanSessions(project.dirPath);
    totalSessions += sessions.length;
    projectSessions.push({ project, sessions });
  }

  if (explicitVirtual) {
    totalSessions += explicitVirtual.sessions.length;
    projectSessions.push(explicitVirtual);
  }

  // Scan Codex sessions and add to pipeline (opt-out model applies)
  const codexToIndex = params.project
    ? []
    : codexProjectSessions.filter((cp) => !excludedSet.has(cp.project.dirName));
  for (const { project, sessions } of codexToIndex) {
    totalSessions += sessions.length;
    projectSessions.push({ project, sessions });
  }

  // Add Google Antigravity CLI (agy) conversations (opt-out model applies)
  const agyToIndex = params.project
    ? []
    : agyProjectSessions.filter((ap) => !excludedSet.has(ap.project.dirName));
  for (const { project, sessions } of agyToIndex) {
    totalSessions += sessions.length;
    projectSessions.push({ project, sessions });
  }

  // Reset progress
  progress.running = true;
  progress.sessionsScanned = 0;
  progress.sessionsIndexed = 0;
  progress.sessionsSkipped = 0;
  progress.sessionsTotal = totalSessions;
  progress.chunksCreated = 0;
  progress.currentProject = "";
  progress.startedAt = Date.now();
  progress.completedAt = null;
  progress.error = null;
  progress.skipReasons = { no_parseable_content: 0, empty_file: 0, read_error: 0, no_chunks_after_processing: 0 };

  // Return immediately, run indexing in background
  runIndexInBackground(db, params, projectSessions, loreDir).catch((err) => {
    progress.error = String(err);
    progress.running = false;
    releaseLock(loreDir);
  });

  return toolResult({
    status: "started",
    sessions_found: totalSessions,
    projects_found: projectSessions.length,
    message: `Indexing started for ${totalSessions} sessions across ${projectSessions.length} projects. Use list_sessions to check progress. You can search while indexing proceeds.`,
  });
}

// ── Skip helper ──────────────────────────────────────────────────────────────

function skipSession(
  db: Database.Database,
  sessionDbId: number,
  sessionInfo: SessionInfo,
  reason: keyof SkipReasons,
  skipReasons: SkipReasons,
  indexedOffset: number = sessionInfo.size,
): void {
  skipReasons[reason]++;
  updateSessionMetadata(db, {
    session_id: sessionDbId,
    indexed_at: new Date().toISOString(),
    indexed_offset: indexedOffset,
    jsonl_size: sessionInfo.size,
    jsonl_mtime: sessionInfo.mtime,
  });
}

// ── Background indexing ──────────────────────────────────────────────────────

async function runIndexInBackground(
  db: Database.Database,
  params: IndexParams,
  projectSessions: Array<{ project: { dirName: string; dirPath: string; name: string }; sessions: SessionInfo[] }>,
  loreDir: string,
): Promise<void> {
  try {
    // Always embed with the model this DB was built with; switching models
    // goes through `getlore reembed`.
    const preset = getDbEmbeddingPreset(db);
    const embedder = await getEmbedder(preset);
    const chunkTokens = Math.min(CONFIG.maxChunkTokens, preset.chunkTokens);

    // Prune sessions whose JSONL files no longer exist on disk
    const projectInfos = projectSessions.map(({ project }) => project);
    pruneOrphanSessions(db, projectInfos);

    for (const { project, sessions } of projectSessions) {
      progress.currentProject = project.name;

      let projectId = upsertProject(db, {
        dir_name: project.dirName,
        path: project.dirPath,
        name: project.name,
      });

      if (params.mode === "rebuild") {
        // Delete all sessions and chunks for this project before re-indexing from disk
        deleteProjectData(db, project.dirName);
        // Re-create project row since deleteProjectData removes it
        projectId = upsertProject(db, {
          dir_name: project.dirName,
          path: project.dirPath,
          name: project.name,
        });
      }

      for (const sessionInfo of sessions) {
        // Check for cancellation between sessions
        if (cancelRequested) {
          cancelRequested = false;
          progress.error = "Cancelled by user";
          return;
        }
        progress.sessionsScanned++;

        const existingSession = db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionInfo.sessionId) as SessionRow | undefined;

        const existingSize = existingSession?.jsonl_size ?? null;
        const existingMtime = existingSession?.jsonl_mtime ?? null;
        const existingOffset = existingSession?.indexed_offset ?? 0;

        let reindexStrategy = needsReindex(
          sessionInfo,
          existingSize,
          existingMtime,
          existingOffset
        );

        if (params.mode === "rebuild") {
          reindexStrategy = "rebuild";
        }

        if (reindexStrategy === "skip") {
          progress.sessionsSkipped++;
          continue;
        }

        const isCodex = sessionInfo.format === "codex";
        const isAgy = sessionInfo.format === "agy";

        // agy conversations are SQLite files: the offset is a step index, not a byte
        // offset, and size/mtime also change when the file is only opened (WAL).
        // Compare step counts: unchanged → just record the new size/mtime; fewer
        // steps than indexed (e.g. `agy conversations compact`) → index again.
        if (isAgy && reindexStrategy === "append" && existingSession) {
          const steps = agyStepCount(sessionInfo.jsonlPath);
          if (steps !== null && steps === existingOffset) {
            updateSessionMetadata(db, {
              session_id: existingSession.id,
              indexed_offset: existingOffset,
              indexed_at: existingSession.indexed_at ?? new Date().toISOString(),
              jsonl_size: sessionInfo.size,
              jsonl_mtime: sessionInfo.mtime,
            });
            progress.sessionsSkipped++;
            continue;
          }
          if (steps !== null && steps < existingOffset) reindexStrategy = "rebuild";
        }

        const sessionDbId = upsertSession(db, {
          project_id: projectId,
          session_id: sessionInfo.sessionId,
          jsonl_path: sessionInfo.jsonlPath,
          jsonl_size: sessionInfo.size,
          jsonl_mtime: sessionInfo.mtime,
          // Keep the turn count of an appended session (upsert would reset it)
          turn_count: reindexStrategy === "append" ? existingSession?.turn_count : undefined,
        });

        let readOffset = existingOffset;
        if (reindexStrategy === "rebuild") {
          deleteSessionChunks(db, sessionDbId);
          readOffset = 0;
        }

        let records: NonNullable<ReturnType<typeof parseLine>>[];
        let newOffset: number;
        if (isAgy) {
          try {
            const read = readAgyConversation(sessionInfo.jsonlPath, readOffset);
            records = read.records;
            newOffset = read.nextOffset;
          } catch {
            progress.sessionsSkipped++;
            progress.skipReasons.read_error++;
            // Keep the old offset and forget the size so the next run retries it.
            db.prepare("UPDATE sessions SET jsonl_size = -1 WHERE id = ?").run(sessionDbId);
            continue;
          }
          if (records.length === 0) {
            progress.sessionsSkipped++;
            skipSession(db, sessionDbId, sessionInfo, "no_parseable_content", progress.skipReasons, newOffset);
            continue;
          }
        } else {
          let lines: string[];
          try {
            lines = readJsonlFromOffset(sessionInfo.jsonlPath, readOffset);
          } catch {
            progress.sessionsSkipped++;
            skipSession(db, sessionDbId, sessionInfo, "read_error", progress.skipReasons);
            continue;
          }

          if (lines.length === 0) {
            progress.sessionsSkipped++;
            skipSession(db, sessionDbId, sessionInfo, "empty_file", progress.skipReasons);
            continue;
          }

          records = lines
            .map((line) => isCodex ? parseCodexLine(line) : parseLine(line))
            .filter((r) => r !== null);

          if (records.length === 0) {
            progress.sessionsSkipped++;
            skipSession(db, sessionDbId, sessionInfo, "no_parseable_content", progress.skipReasons);
            continue;
          }
          newOffset = statSync(sessionInfo.jsonlPath).size;
        }

        // Extract metadata
        let intent: string | null = null;
        let branch: string | null = null;
        let model: string | null = null;
        let startedAt: string | null = null;
        let endedAt: string | null = null;

        for (const record of records) {
          if (record.timestamp) {
            if (!startedAt) startedAt = record.timestamp;
            endedAt = record.timestamp;
          }
          if (intent === null && record.type === "user" && !record.isToolResult && record.text) {
            intent = record.text.slice(0, 200);
          }
          if (branch === null && record.gitBranch) branch = record.gitBranch;
          if (model === null && record.model) model = record.model;
        }

        const turns = groupIntoLogicalTurns(records);
        const chunks = chunkTurns(turns, chunkTokens, CONFIG.shortTurnThreshold);

        if (chunks.length === 0) {
          progress.sessionsSkipped++;
          skipSession(db, sessionDbId, sessionInfo, "no_chunks_after_processing", progress.skipReasons, isAgy ? newOffset : sessionInfo.size);
          continue;
        }

        const textsToEmbed = chunks.map((chunk) => preset.passagePrefix + chunk.content);
        progress.currentSessionChunks = 0;
        progress.currentSessionTotal = chunks.length;
        const embeddings = await embedder.embedBatch(textsToEmbed, (done) => {
          progress.currentSessionChunks = done;
        });

        let chunkIndexOffset = 0;
        if (reindexStrategy === "append" && existingSession) {
          const maxChunkRow = db
            .prepare("SELECT MAX(chunk_index) as max_idx FROM chunks WHERE session_id = ?")
            .get(sessionDbId) as { max_idx: number | null };
          chunkIndexOffset = (maxChunkRow.max_idx ?? -1) + 1;
        }

        const insertAllChunks = db.transaction(() => {
          for (let i = 0; i < chunks.length; i++) {
            insertChunkWithVector(db, {
              session_id: sessionDbId,
              chunk_index: chunkIndexOffset + i,
              role: chunks[i].role,
              content: chunks[i].content,
              timestamp: chunks[i].timestamp || null,
              turn_start: chunks[i].turnStart,
              turn_end: chunks[i].turnEnd,
              token_count: chunks[i].tokenCount,
              embedding: embeddings[i],
            });
            progress.chunksCreated++;
          }
        });
        insertAllChunks();

        const isAppend = reindexStrategy === "append" && existingSession !== undefined;
        updateSessionMetadata(db, {
          session_id: sessionDbId,
          indexed_offset: newOffset,
          indexed_at: new Date().toISOString(),
          // An appended segment that starts with assistant text continues the
          // last indexed turn rather than starting a new one.
          turn_count: isAppend
            ? (existingSession!.turn_count ?? 0) + turns.length - (records[0]?.type === "assistant" ? 1 : 0)
            : turns.length,
          // On append keep the session's original start and opening request
          started_at: isAppend ? (existingSession!.started_at ?? startedAt) : startedAt,
          ended_at: endedAt,
          branch,
          model,
          intent: isAppend ? (existingSession!.intent ?? intent) : intent,
          jsonl_size: sessionInfo.size,
          jsonl_mtime: sessionInfo.mtime,
        });

        progress.sessionsIndexed++;
      }
    }
  } finally {
    progress.running = false;
    progress.completedAt = Date.now();
    releaseLock(loreDir);
  }
}
