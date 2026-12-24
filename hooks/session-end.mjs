// Claude Code gives the SessionEnd hooks 1.5 seconds and stops what still runs.
// npx can take longer than that just to start, so it is started on its own here
// and goes on after this script, and Claude Code, have ended.
import { spawn } from "node:child_process";

spawn("npx -y getlore@latest index --background", {
  shell: true, // on Windows npx is a .cmd file
  detached: true,
  stdio: "ignore",
  windowsHide: true,
}).unref();
