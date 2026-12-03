/**
 * Resolve bundled resource directories (default-jobs, focus, goal-trackers) in
 * dev and packaged Electron builds.
 *
 * Prefer `app.asar.unpacked` when present (real directory on disk, safe for
 * child processes and `fs.cp`). Fall back to `app.asar` using `stat` +
 * `readdir` — do NOT call `fs.promises.access(dirPath)` on ASAR directories,
 * because Electron's ASAR fs patch throws `ENOENT` for `access()` on
 * directories inside `app.asar` even when `stat()`, `readdir()`, and
 * `readFile()` succeed.
 */

import { readdir, stat } from "fs/promises";
import path from "path";

async function isReadableResourceDir(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    if (!info.isDirectory()) return false;
    await readdir(dirPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param gatewayServicesDir - Typically `dist/gateway/services` (__dirname of AppService)
 * @param resourcesSubpath - e.g. `resources/focus/daily-brief`
 */
export async function resolveBundledResourcesDir(
  gatewayServicesDir: string,
  resourcesSubpath: string,
): Promise<string | null> {
  const insideAsar = path.resolve(gatewayServicesDir, "..", "..", resourcesSubpath);
  const unpacked = insideAsar.replace("app.asar", "app.asar.unpacked");
  const candidates = unpacked !== insideAsar ? [unpacked, insideAsar] : [insideAsar];

  for (const candidate of candidates) {
    if (await isReadableResourceDir(candidate)) {
      return candidate;
    }
  }

  return null;
}
