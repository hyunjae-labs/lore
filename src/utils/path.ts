/** Convert a project path to Claude Code's dirName encoding */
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
