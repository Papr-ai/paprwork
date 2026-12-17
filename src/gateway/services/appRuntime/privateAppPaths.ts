/**
 * App files that are never served to visitors, on apps.papr.ai or in Claude cards.
 * They hold how the app is wired (database ids, key names, sibling apps), not content.
 * metadata.json and data-sources.json stay readable: the app SDK fetches them at runtime.
 */
const PRIVATE_ROOT_FILES = new Set(["requirements.json", "linked-databases.json", "papr-cloud-dependencies.json", "job.json"]);
const PRIVATE_DIRS = new Set(["backend", "migrations", "node_modules"]);

/** `relPath` is relative to the app root ("content/x.html"); case-insensitive. */
export function isPrivateAppPath(relPath: string): boolean {
  const segs = relPath.replace(/^\.?\/+/, "").split("/").filter(Boolean);
  if (segs.length === 0) return false;
  const first = segs[0].toLowerCase();
  if (first.startsWith(".")) return true; // .env, .git, any dotfile/dir
  if (PRIVATE_DIRS.has(first)) return true;
  return segs.length === 1 && PRIVATE_ROOT_FILES.has(first);
}
