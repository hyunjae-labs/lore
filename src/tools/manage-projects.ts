import type Database from "better-sqlite3";
import { loadUserConfig, saveUserConfig, CONFIG } from "../config.js";
import { scanProjects, scanSessions, scanCodexProjectsAndSessions } from "../indexer/scanner.js";
import { deleteProjectData } from "../db/queries.js";
import { fillCjkIndex } from "../db/cjk.js";
import { scanAgyProjectsAndSessions } from "../indexer/agy.js";
import { acquireLock, releaseLock } from "./index-tool.js";
import { toolResult, toolError } from "./helpers.js";
import { claudeDirName } from "../utils/path.js";

// ── Shared project matching helper ──────────────────────────────────────────

interface ProjectInfo {
  dirName: string;
  name: string;
  onDisk: boolean;
  sessionIds: Set<string>;
}

/**
 * Every project lore knows, so that all of them can be excluded and included: on
 * disk (Claude Code projects, Codex and agy virtual projects), only in the index
 * because the transcripts are gone, or only in the list of exclusions.
 */
function knownProjects(db: Database.Database, excludedProjects: string[]): ProjectInfo[] {
  const known = new Map<string, ProjectInfo>();
  const add = (dirName: string, name: string, onDisk: boolean, sessionIds: string[]) => {
    const project = known.get(dirName) ?? { dirName, name, onDisk, sessionIds: new Set() };
    for (const id of sessionIds) project.sessionIds.add(id);
    known.set(dirName, project);
  };

  const onDisk = [
    ...scanProjects(CONFIG.claudeProjectsDir).map((project) => ({ project, sessions: scanSessions(project.dirPath) })),
    ...scanCodexProjectsAndSessions(CONFIG.codexSessionsDir),
    ...scanAgyProjectsAndSessions(CONFIG.agyDir),
  ];
  for (const { project, sessions } of onDisk) add(project.dirName, project.name, true, sessions.map((s) => s.sessionId));

  const indexed = db
    .prepare("SELECT p.dir_name, p.name, s.session_id FROM projects p JOIN sessions s ON s.project_id = p.id")
    .all() as Array<{ dir_name: string; name: string; session_id: string }>;
  for (const row of indexed) add(row.dir_name, row.name, false, [row.session_id]);

  for (const dirName of excludedProjects) add(dirName, dirName, false, []);
  return [...known.values()];
}

function resolveProjectsByPath(
  queries: string[],
  allProjects: ProjectInfo[]
): { matched: ProjectInfo[]; not_found: string[] } {
  const matched: ProjectInfo[] = [];
  const not_found: string[] = [];
  const projectMap = new Map(allProjects.map((p) => [p.dirName, p]));

  for (const query of queries) {
    const byDirName = projectMap.get(query);
    if (byDirName) {
      matched.push(byDirName);
      continue;
    }
    const converted = claudeDirName(query);
    const byPath = projectMap.get(converted);
    if (byPath) {
      matched.push(byPath);
      continue;
    }
    not_found.push(query);
  }

  return { matched, not_found };
}

// ── Types ───────────────────────────────────────────────────────────────────

export interface ManageProjectsParams {
  action: "exclude" | "include" | "list";
  projects?: string[];
}

export async function handleManageProjects(
  db: Database.Database,
  params: ManageProjectsParams
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const config = loadUserConfig();
  const allProjects = knownProjects(db, config.excluded_projects);
  const excludedSet = new Set(config.excluded_projects);

  if (params.action === "list") {
    // Projects that are only in the index can be many: count them, list the others
    const listed = allProjects.filter((p) => p.onDisk || excludedSet.has(p.dirName));
    const onlyInIndex = allProjects.length - listed.length;
    const projectList = listed.map((p) => ({
      dir_name: p.dirName,
      name: p.name,
      session_count: p.sessionIds.size,
      excluded: excludedSet.has(p.dirName),
    }));

    projectList.sort((a, b) => {
      if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
      return b.session_count - a.session_count;
    });

    const visible = projectList.filter((p) => p.session_count > 0 || p.excluded);
    const hidden = projectList.length - visible.length;

    return toolResult({
      total_projects: visible.length,
      excluded_count: visible.filter((p) => p.excluded).length,
      hidden_empty: hidden > 0 ? `${hidden} projects with 0 sessions hidden` : undefined,
      only_in_index: onlyInIndex > 0
        ? `${onlyInIndex} more projects whose transcripts are gone but still searchable. See list_sessions; they can be excluded too`
        : undefined,
      projects: visible,
      hint: "Use 'exclude' to stop indexing a project and delete its conversations from the index, 'include' to undo an exclusion. The 'excluded' boolean indicates current state.",
    });
  }

  if (params.action === "exclude") {
    if (!params.projects || params.projects.length === 0) {
      return toolError("projects parameter is required for 'exclude' action");
    }

    const { matched, not_found } = resolveProjectsByPath(params.projects, allProjects);

    const excluded: string[] = [];
    const skipped: string[] = []; // already excluded
    let sessionsDeleted = 0;

    // A run that is going on, here or in another process (e.g. the SessionEnd
    // hook), could put the conversations back
    if (!acquireLock(CONFIG.loreDir)) {
      return toolError("Cannot exclude projects while indexing is in progress. Try again when it has finished.");
    }
    try {
      for (const { dirName } of matched) {
        (excludedSet.has(dirName) ? skipped : excluded).push(dirName);
        excludedSet.add(dirName);
      }
      config.excluded_projects = [...excludedSet];
      if (excluded.length > 0) saveUserConfig(config);

      // Also of those already excluded: `index` with a project indexes it anyway
      // (immediate: a transaction that begins by reading does not wait for another process that writes)
      db.transaction(() => {
        for (const { dirName } of matched) sessionsDeleted += deleteProjectData(db, dirName);
      }).immediate();
    } finally {
      releaseLock(CONFIG.loreDir);
    }
    void fillCjkIndex(db);

    return toolResult({
      status: "ok",
      excluded,
      skipped,
      not_found,
      sessions_deleted: sessionsDeleted,
      total_excluded: config.excluded_projects.length,
      message: `Excluded ${excluded.length} project(s) and deleted ${sessionsDeleted} session(s) from index.`,
    });
  }

  if (params.action === "include") {
    if (!params.projects || params.projects.length === 0) {
      return toolError("projects parameter is required for 'include' action");
    }

    // Resolve against the excluded list
    const excludedProjects = allProjects.filter((p) => excludedSet.has(p.dirName));
    const { matched, not_found } = resolveProjectsByPath(params.projects, excludedProjects);

    const included: string[] = [];

    for (const { dirName } of matched) {
      config.excluded_projects = config.excluded_projects.filter((d) => d !== dirName);
      included.push(dirName);
    }

    if (included.length > 0) {
      saveUserConfig(config);
    }

    return toolResult({
      status: "ok",
      included,
      not_found,
      total_excluded: config.excluded_projects.length,
      message: `Included ${included.length} project(s). They will be indexed on the next index run.`,
    });
  }

  return toolError("Invalid action. Use 'exclude', 'include', or 'list'.");
}
