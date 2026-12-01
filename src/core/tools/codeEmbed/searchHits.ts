/**
 * On-device semantic hits for the file-search tools (search_files, search_app_files), so they reach the same index
 * bash grep does. Never throws, never delays the text search by more than the budget, and never starts the index
 * runtime or asks about a repo: a tool search only reads what is already indexed.
 */
import type { DeviceHit } from "./runtime.js";
import { codeSearchQuery, patternWords } from "./searchQuery.js";

export interface SemanticHits {
  source: string;
  hits: Array<{ path: string; lines: string; score: number }>;
}

/** Regex search text -> words the embedding model can use ("copyAppFiles|cloneAppFiles" -> "copyAppFiles cloneAppFiles"). */
export { patternWords as queryText } from "./searchQuery.js";

export async function semanticHitsForSearch(
  searchPath: string,
  query: string,
  budgetMs = 1_500,
): Promise<SemanticHits | null> {
  if (
    process.env.PAPR_CODE_EMBED === "0" ||
    process.env.PAPR_CODE_EMBED_SEARCH_TOOLS === "0"
  )
    return null;
  const words = patternWords(query);
  if (words.length < 3) return null;
  let request: string | undefined;
  try {
    request = (await import("../context.js")).getUserMessageForTools();
  } catch {}
  const text = codeSearchQuery(query, request);
  try {
    const m = await import("./runtime.js");
    if (!(await m.runningCodeEmbedRuntime())) return null;
    const run = m.deviceHitsForGrep(searchPath, text, budgetMs);
    const timeout = new Promise<null>((r) =>
      setTimeout(() => r(null), budgetMs + 250),
    );
    const r = (await Promise.race([run, timeout])) as {
      tier: string;
      backend: string;
      hits: DeviceHit[];
    } | null;
    // Only hits that can add something (score floor, no build output): #1161.
    const { shownHits } = await import("./hitFilter.js");
    const hits = r ? shownHits(r.hits) : [];
    if (!r || !hits.length) return null;
    const where =
      r.tier === "cloud"
        ? "Papr Cloud"
        : r.backend === "CoreMLEmbedder"
          ? "Neural Engine"
          : "on device";
    return {
      source: `papr-embed-code (${where}): files this text search may have missed`,
      hits: hits
        .slice(0, 5)
        .map((h) => ({
          path: h.path,
          lines: `${h.lineStart}-${h.lineEnd}`,
          score: Math.round(h.score * 1000) / 1000,
        })),
    };
  } catch {
    return null;
  }
}
