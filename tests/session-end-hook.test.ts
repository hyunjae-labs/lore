import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

describe.skipIf(process.platform === "win32")("SessionEnd hook", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lore-hook-"));
    // An npx that has not started lore before the file "go" is there
    writeFileSync(join(dir, "npx"), `#!/bin/sh\nwhile [ ! -e "${dir}/go" ]; do sleep 0.05; done\necho "$*" > "${dir}/started"\n`);
    chmodSync(join(dir, "npx"), 0o755);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("ends while npx is still starting, and the indexing starts all the same", async () => {
    const hooks = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf-8")).hooks;
    const command = hooks.SessionEnd[0].hooks[0].command.replaceAll("${CLAUDE_PLUGIN_ROOT}", root);

    const hook = spawnSync("sh", ["-c", command], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      input: "{}",
      timeout: 10_000,
    });
    writeFileSync(join(dir, "go"), "");

    expect(hook.status).toBe(0); // null when it was still waiting for npx
    await vi.waitFor(() => expect(existsSync(join(dir, "started"))).toBe(true), { timeout: 10_000 });
    expect(readFileSync(join(dir, "started"), "utf-8").trim()).toBe("-y getlore@latest index --background");
  }, 30_000);
});
