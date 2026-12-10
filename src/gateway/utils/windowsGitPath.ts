/**
 * Side-effect import (keep near the top of gateway/index.ts): put the Git we
 * bundle on Windows (resources/git, MinGit) — or an installed Git for Windows —
 * on the gateway's PATH, so cloud installs/sync that spawn `git` work on
 * machines without Git. Fixes "spawn git ENOENT" on Cloud install.
 */
import { ensureGitOnProcessPath } from "../../core/utils/windowsBash.js";

try {
  const dirs = ensureGitOnProcessPath();
  if (process.platform === "win32") {
    console.info(dirs.length ? `[gateway] git on PATH via ${dirs.join(", ")}` : "[gateway] no bundled/installed Git found; relying on PATH");
  }
} catch (err) {
  console.warn("[gateway] could not add Git to PATH:", err instanceof Error ? err.message : String(err));
}
