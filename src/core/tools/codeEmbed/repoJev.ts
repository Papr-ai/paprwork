/**
 * Jev rerank for greps in the user's own git repos (papr-code-search v2.1 outside the Papr Work folder).
 *
 * Papr app/job greps already go papr-embed -> code graph -> Jev (codeSearchV2.ts). Repo greps stopped at the raw
 * papr-embed cosine order, so eval reports and data JSON that share words with the query beat the real code.
 * This reranks the repo hits with the same Jev call and budget:
 *   - one hit per file (best chunk kept), data/build files dropped, at most JEV_RERANK_MAX files;
 *   - Jev reads the matching chunk of each file (≤ SNIPPET bytes read per file, never the whole repo);
 *   - on any failure (off, offline, slow, malformed) the cosine order comes back unchanged.
 * PAPR_CODE_JEV_RERANK=0 turns it off (shared with app greps).
 */
import * as fs from "fs";
import * as path from "path";
import { JEV_RERANK_MAX, jevRerank, snippetFor, type JevCaller } from "../codeJevRerank.js";
import { isBuildOutput, isDataFile } from "./hitFilter.js";

export interface RepoHit {
  path: string;
  score: number;
  lineStart: number;
  lineEnd: number;
  /** Jev probability, set when the rerank ran. */
  jev?: number;
}

const MAX_READ_BYTES = 256 * 1024;

/** Best chunk per file, in cosine order, without build output or data files. */
export function rerankPool<T extends RepoHit>(hits: T[]): T[] {
  const best = new Map<string, T>();
  for (const h of hits) {
    if (isBuildOutput(h.path) || isDataFile(h.path)) continue;
    const prev = best.get(h.path);
    if (!prev || h.score > prev.score) best.set(h.path, h);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, JEV_RERANK_MAX);
}

function readHead(file: string): string {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(MAX_READ_BYTES, fs.fstatSync(fd).size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * Repo hits reranked by Jev (each carries `jev`), or null when Jev did not run. Never throws.
 * Hits are root-relative paths under `repoRoot`.
 */
export async function jevRerankRepoHits<T extends RepoHit>(
  repoRoot: string,
  hits: T[],
  input: { query: string; command: string; userRequest?: string; call?: JevCaller; timeoutMs?: number },
): Promise<T[] | null> {
  try {
    const pool = rerankPool(hits);
    if (pool.length < 2) return null;
    const candidates = pool.map((h) => ({
      path: h.path,
      snippet: snippetFor(readHead(path.join(repoRoot, h.path)), { lineStart: h.lineStart, lineEnd: h.lineEnd }),
    }));
    const scored = await jevRerank(
      { candidates, query: input.query, command: input.command, userRequest: input.userRequest },
      input.call,
      input.timeoutMs,
    );
    if (!scored) return null;
    const by = new Map(pool.map((h) => [h.path, h]));
    return scored.map(({ path: p, p: prob }) => ({ ...by.get(p)!, jev: prob }));
  } catch {
    return null;
  }
}
