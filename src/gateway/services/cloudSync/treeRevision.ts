/**
 * The published app's revision, derived from the git tree of a commit.
 *
 * One value, computed the same way everywhere it is compared (Cloud App Host,
 * a collaborator's clone), so it can never disagree with itself:
 *
 *   revision = sha256 over the sorted "path blobSha" lines of every file the
 *              app serves or runs, first 16 hex chars.
 *
 * Git already hashes every file by content, so a file's blob sha moves exactly
 * when its bytes move: a CSS-only publish changes the revision, and a publish
 * that leaves every served file identical does not (no false "new version").
 *
 * Excluded — they never reach the browser and have their own sync paths:
 *   jobs/, databases/, data/, __papr__/ (publish bookkeeping) and the legacy
 *   .papr-cloud-revision marker (it is derived, not content), and any dotfile.
 */

import { createHash } from "node:crypto";

export interface TreeFileEntry {
  /** Path relative to the app root, forward slashes. */
  path: string;
  /** Git blob sha (40 hex). */
  sha: string;
}

const EXCLUDED_TOP_DIRS = new Set(["jobs", "databases", "data", "__papr__"]);
// README.md: the writer seeds one in every new app repo; most apps have none
// locally, and it is never part of what the app serves.
const EXCLUDED_FILES = new Set([".papr-cloud-revision", "README.md"]);

/** True when a change to this app-relative path can change what the app serves or runs. */
export function isRevisionPath(appRelativePath: string): boolean {
  const p = appRelativePath.replace(/\\/g, "/").replace(/^\.?\/+/, "");
  if (!p || EXCLUDED_FILES.has(p)) return false;
  const parts = p.split("/");
  // Dotfiles/dot-folders are never published by the desktop walk; the writer
  // seeds .gitignore server-side. Counting them would make the host's value
  // differ from the desktop's for the same app.
  if (parts.some((seg) => seg.startsWith("."))) return false;
  return !EXCLUDED_TOP_DIRS.has(parts[0]!);
}

/** Strip the app's folder prefix (monorepo layouts); null when the path is outside it. */
export function toAppRelativePath(repoPath: string, appPrefix: string): string | null {
  const prefix = appPrefix.trim().replace(/^\.?\/+|\/+$/g, "");
  if (!prefix || prefix === ".") return repoPath;
  return repoPath.startsWith(`${prefix}/`) ? repoPath.slice(prefix.length + 1) : null;
}

export function revisionFromTree(entries: readonly TreeFileEntry[]): string {
  const lines = entries
    .filter((e) => isRevisionPath(e.path))
    .map((e) => `${e.path} ${e.sha.toLowerCase()}`)
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

/** Short per-file version for ?v= links: changes only when that file's bytes change. */
export function fileVersionFromBlobSha(sha: string): string {
  return sha.toLowerCase().slice(0, 12);
}
