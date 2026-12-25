/**
 * On-device semantic hits for the file-search tools (search_files, search_app_files), so they reach the same index
 * bash grep does. Never throws, never delays the text search by more than the budget, and never starts the index
 * runtime or asks about a repo: a tool search only reads what is already indexed.
 */
import type { SearchTrace } from "./searchTrace.js";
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
  trace?: SearchTrace,
): Promise<SemanticHits | null> {
  if (
    process.env.PAPR_CODE_EMBED === "0" ||
    process.env.PAPR_CODE_EMBED_SEARCH_TOOLS === "0"
  ) {
    trace?.finish("disabled");
    return null;
  }
  const words = patternWords(query);
  if (words.length < 3) {
    trace?.finish("unsupported");
    return null;
  }
  let request: string | undefined;
  try {
    request = (await import("../context.js")).getUserMessageForTools();
  } catch {}
  const text = codeSearchQuery(query, request);
  try {
    const m = await import("./runtime.js");
    if (!(await m.runningCodeEmbedRuntime())) {
      trace?.finish("unavailable");
      return null;
    }
    const run = m.deviceHitsForGrep(searchPath, text, budgetMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), budgetMs + 250);
    });
    const r = await Promise.race([run, timeout]).finally(() =>
      clearTimeout(timer),
    );
    if (!r) {
      trace?.finish("timeout");
      return null;
    }
    const { shownHits } = await import("./hitFilter.js");
    const hits = shownHits(r.hits);
    if (trace) {
      trace.d.candidates = r.hits.length;
      trace.d.shown = Math.min(5, hits.length);
    }
    if (!hits.length) {
      trace?.finish(
        r.pending ??
          (r.hits.length
            ? "filtered"
            : r.tier === "disabled"
              ? "disabled"
              : "empty"),
      );
      return null;
    }
    trace?.finish("shown");
    const where =
      r.tier === "cloud"
        ? "Papr Cloud"
        : r.backend === "CoreMLEmbedder"
          ? "Neural Engine"
          : "on device";
    return {
      source: `papr-embed-code (${where}): files this text search may have missed`,
      hits: hits.slice(0, 5).map((h) => ({
        path: h.path,
        lines: `${h.lineStart}-${h.lineEnd}`,
        score: Math.round(h.score * 1000) / 1000,
      })),
    };
  } catch {
    trace?.finish("error");
    return null;
  }
}
