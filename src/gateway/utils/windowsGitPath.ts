/**
 * Side-effect import (keep near the top of gateway/index.ts): put the Git we
 * bundle on Windows (resources/git, MinGit) — or an installed Git for Windows —
 * on the gateway's PATH, so cloud installs/sync that spawn `git` work on
 * machines without Git. Fixes "spawn git ENOENT" on Cloud install.
 */
import { spawn } from "node:child_process";
import { ensureGitOnProcessPath } from "../../core/utils/windowsBash.js";

/** Whether the gateway can spawn `git` (reported on /health; checked by Windows installer E2E). */
let gitAvailable: boolean | undefined;
export function gatewayGitAvailable(): boolean | undefined {
  return gitAvailable;
}

try {
  const dirs = ensureGitOnProcessPath();
  if (process.platform === "win32") {
    console.info(dirs.length ? `[gateway] git on PATH via ${dirs.join(", ")}` : "[gateway] no bundled/installed Git found; relying on PATH");
  }
} catch (err) {
  console.warn("[gateway] could not add Git to PATH:", err instanceof Error ? err.message : String(err));
}

try {
  const child = spawn("git", ["--version"], { stdio: "ignore", windowsHide: true });
  child.on("error", () => { gitAvailable = false; });
  child.on("close", (code) => { gitAvailable = code === 0; });
} catch {
  gitAvailable = false;
}
