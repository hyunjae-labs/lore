/** The folder name Claude Code gives a project: all but a-z and digits becomes "-". */
export function claudeDirName(projectPath: string): string {
  return projectPath.replace(/\/+$/, "").replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * Convert a folder path to the form lore uses in codex- and agy- names. It is not
 * the same as claudeDirName, but these names are stored and listed as exclusions.
 */
export function pathToDirName(projectPath: string): string {
  const resolved = projectPath.replace(/\/+$/, "");
  return resolved.replace(/[/_.]/g, "-");
}

/**
 * GLOB pattern for a project given as a folder path, a dirName or a part of either.
 *
 * A dirName has "-" for other characters of the path: Claude Code replaces all but
 * a-z and digits, pathToDirName only "/", "_" and ".". Without a "/", letters stand
 * for themselves only: "가게" as "--" would match every "codex--" and "agy--".
 */
export function projectGlob(project: string): string {
  const name = project.replace(/\/+$/, "").toLowerCase();
  const maybeDash = name.includes("/") ? /[^a-z0-9]/gu : /[^\p{L}\p{N}]/gu;
  return `*${name.replace(maybeDash, (char) => `[${char}-]`)}*`;
}

/**
 * SQL condition on `p` (projects) for the project filter of search and list_sessions.
 *
 * It looks at dir_name only: the storage folder in front of it is the same for all
 * projects of an agent, so "claude" would match every one of them. A filter that
 * names the end of that folder, such as ".claude/projects/" or a whole `name`, does
 * mean it: what follows its last "/" is then the start of the dir_name.
 */
export function projectFilter(project: string): { sql: string; params: string[] } {
  const literal = (text: string) => text.toLowerCase().replace(/[*?[]/g, "[$&]");
  const split = project.lastIndexOf("/") + 1;
  const params = [projectGlob(project)];
  let sql = "LOWER(dir_name) GLOB ?";
  if (split > 0) {
    sql += " OR (LOWER(substr(name, 1, length(name) - length(dir_name))) GLOB ? AND LOWER(dir_name) GLOB ?)";
    params.push(`*${literal(project.slice(0, split))}`, `${literal(project.slice(split))}*`);
  }
  // Compared once per project rather than once per chunk
  return { sql: `p.id IN (SELECT id FROM projects WHERE ${sql})`, params };
}
