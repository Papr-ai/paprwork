/**
 * Which on-device hits are worth showing the agent next to a grep / file search (issue #1161).
 *
 * The ranking (Jev, the pointer formula) still sees every hit; this only decides what goes in the visible
 * "=== Semantic code search ===" block. A hit is shown when it can add something the text search did not:
 *  - score at least MIN_SCORE (cosine; 0.45 by default, PAPR_CODE_EMBED_MIN_SCORE to change),
 *  - not build output (dist*, build/, out/, .next/, *.min.js, bundled assets/*.js|css, source maps),
 *  - not a file grep already printed matches for.
 * A grep of one file (`grep -n x package.json`) gets no block at all: the agent already chose the file.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const DEFAULT_MIN_SCORE = 0.45;

export function minScore(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.PAPR_CODE_EMBED_MIN_SCORE);
  return Number.isFinite(v) && v >= 0 && v < 1 ? v : DEFAULT_MIN_SCORE;
}

const BUILD = [
  /(^|\/)(dist[\w-]*|build|out|\.next|\.nuxt|\.output|coverage|\.turbo|\.cache)\//,
  /\.min\.(js|css)$/,
  /\.(map|lock)$/,
  /(^|\/)assets\/[^/]*-[A-Za-z0-9_-]{6,}\.(js|css)$/,
];

export function isBuildOutput(p: string): boolean {
  const n = p.replace(/\\/g, "/");
  return BUILD.some((r) => r.test(n));
}

/** Files grep printed matches for (`path:line:` / `path:` / `path-line-` context lines), as given. */
export function grepMatchedFiles(stdout: string): string[] {
  const out = new Set<string>();
  for (const line of stdout.split("\n")) {
    const m = line.match(/^([^:\n]+?\.[\w-]+)[:-]\d+[:-]/) ?? line.match(/^([^:\n\s]+\.[\w-]+):/);
    if (m) out.add(m[1]!.replace(/\\/g, "/").replace(/^\.\//, ""));
  }
  return [...out];
}

const sameFile = (hit: string, matched: string[]): boolean => {
  const h = hit.replace(/\\/g, "/");
  return matched.some((m) => m === h || m.endsWith(`/${h}`) || h.endsWith(`/${m}`));
};

/** First path token of a grep target ("src/ --include=*.ts" -> "src/"), ~ expanded, resolved against cwd. */
function firstTarget(grepPath: string, cwd?: string): string {
  const t = (grepPath.trim().match(/^"([^"]+)"|^'([^']+)'|^(\S+)/)?.slice(1).find(Boolean) ?? "").replace(/^~(?=\/|$)/, os.homedir());
  if (!t) return "";
  return path.isAbsolute(t) ? t : path.resolve(cwd ?? process.cwd(), t);
}

/** grep pointed at one existing file (not a folder): the agent already knows where to look. */
export function isSingleFileGrep(grepPath: string, cwd?: string): boolean {
  const t = firstTarget(grepPath, cwd);
  if (!t || /[*?[]/.test(t)) return false;
  try {
    return fs.statSync(t).isFile();
  } catch {
    return false;
  }
}

export function shownHits<T extends { path: string; score: number }>(
  hits: T[],
  opts: { grepStdout?: string; env?: NodeJS.ProcessEnv } = {},
): T[] {
  const floor = minScore(opts.env);
  const matched = opts.grepStdout ? grepMatchedFiles(opts.grepStdout) : [];
  return hits.filter((h) => h.score >= floor && !isBuildOutput(h.path) && !sameFile(h.path, matched));
}
