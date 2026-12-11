/**
 * Per-app cache revision — busts Cloud App Host caches only for the app that synced.
 *
 * Unlike repo-wide `data/cloud-repo-head.txt`, this marker lives in each app folder
 * and updates only when that app is prepared for cloud git sync.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isRevisionPath, revisionFromTree, type TreeFileEntry } from "./treeRevision.js";
import { isNeverTrackRepoPath } from "../appRepoWriter/abuseFilter.js";

export const PAPR_APP_CLOUD_REVISION_PATH = ".papr-cloud-revision";

export function parseAppCloudRevisionContent(content: string): string {
  const line = content.trim().split("\n")[0]?.trim() ?? "";
  if (!line) {
    return "0";
  }
  return line.toLowerCase();
}

/** Content hash of dist/app.js — stable when the bundle is unchanged (Vercel-style). */
export function distBundleRevisionHash(distAppJsContent: string): string {
  return createHash("sha256").update(distAppJsContent).digest("hex").slice(0, 16);
}

/** Folders the publish walk never sends (same list as collectAppOpFiles). */
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "dist-demo", "__pycache__", ".venv", "venv"]);

function gitBlobSha(content: Buffer): string {
  return createHash("sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
}

/** Every file a publish would send that can change what the app serves or runs. */
function servedFileEntries(appDir: string): TreeFileEntry[] {
  const entries: TreeFileEntry[] = [];
  const walk = (dir: string, prefix: string): void => {
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (SKIP_DIR_NAMES.has(item.name)) continue;
        if (!prefix && !isRevisionPath(`${item.name}/x`)) continue; // jobs/, databases/, data/, __papr__/
        walk(path.join(dir, item.name), rel);
      } else if (item.isFile() && isRevisionPath(rel) && !isNeverTrackRepoPath(rel)) {
        entries.push({ path: rel, sha: gitBlobSha(readFileSync(path.join(dir, item.name))) });
      }
    }
  };
  walk(appDir, "");
  return entries;
}

/**
 * Revision for a whole app: hash of the git blob id of every file it serves or
 * runs (treeRevision.ts) — the same value the Cloud App Host computes from the
 * commit. It moves exactly when one of those files changes: a CSS-only or
 * requirements-only edit moves it; a jobs-only or database-only publish does
 * not, so collaborators never get a false "update ready".
 * Null when the app has no index.html (nothing to serve).
 */
export function appRevisionHash(appDir: string): string | null {
  if (!existsSync(path.join(appDir, "index.html"))) {
    return null;
  }
  return revisionFromTree(servedFileEntries(appDir));
}

export function writeAppCloudRevisionMarker(appDir: string): void {
  const revision =
    appRevisionHash(appDir) ??
    createHash("sha256").update(`no-dist:${Date.now()}`).digest("hex").slice(0, 16);
  writeFileSync(
    path.join(appDir, PAPR_APP_CLOUD_REVISION_PATH),
    `${revision}\n`,
    "utf8",
  );
}
