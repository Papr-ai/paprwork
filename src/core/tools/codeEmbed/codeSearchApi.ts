/**
 * code_search: the on-device search (papr-embed-code + Jev) for any folder the user allowed, callable from outside the
 * Papr Work chat (the local MCP endpoint for Claude Code / Cursor, and POST /api/code-search).
 *
 *   plain folder the user allowed  -> keyword + papr-embed + Jev passages of its .md/.txt/.docx (contextSearch)
 *   git repo / Papr app / job      -> papr-embed hits, reranked by Jev (repoJev.ts), best file first
 * Never starts an index and never asks: an unknown repo or folder comes back as a `consent` note the caller shows the
 * user (code_index_repo runs inside Papr Work, for repos and plain folders). Never throws.
 */
import * as os from "os";
import * as path from "path";

export interface CodeSearchInput {
  path: string;
  query: string;
  limit?: number;
}

export interface CodeSearchResult {
  source: string;
  files: Array<{ path: string; lines: string; score: number; jev?: number }>;
  /** Passages (folders): whole document sections, best first. */
  passages?: string;
  /** What to do when nothing ran (not allowed yet, index not running). */
  note?: string;
}

const none = (note: string): CodeSearchResult => ({ source: "none", files: [], note });
const where = (tier: string, backend: string) => (tier === "cloud" ? "Papr Cloud" : backend === "CoreMLEmbedder" ? "Neural Engine" : "on device");

export async function codeSearch(input: CodeSearchInput): Promise<CodeSearchResult> {
  try {
    const query = input.query.trim();
    const target = path.resolve(input.path.replace(/^~(?=\/|$)/, os.homedir()));
    if (query.length < 3) return none("Query is too short: describe what you are looking for in a few words.");
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 20);

    const [folders, roots] = await Promise.all([import("../contextSearch/folders.js"), import("../../utils/paprRoot.js")]);
    const folder = folders.folderForGrep(process.env.PAPR_CODE_EMBED_DATA_DIR || roots.getPaprDataDir(), target);
    if (folder) {
      const rt = await (await import("../contextSearch/runtime.js")).getContextSearchRuntime();
      if (!rt) return none("Folder search is off or not running on this Mac.");
      const prefix = `${folder.split(/[\\/]/).filter(Boolean).pop()}/`;
      const r = await rt.search(query, { k: Math.min(limit, 5), kind: "doc", titlePrefix: prefix });
      const { contextBlock } = await import("../contextSearch/format.js");
      return { source: `folder ${folder}`, files: [], passages: contextBlock(r, Math.min(limit, 5)) || undefined, ...(r.hits.length ? {} : { note: "No matching passages yet (the folder may still be indexing)." }) };
    }

    const { repoHitsForGrep } = await import("./repoGrep.js");
    let r = await repoHitsForGrep(target, query, 2_000, undefined, { command: `code_search ${query}`, pattern: query }, true);
    if (r.pending === "warming") return none("Local model is warming up. Retry the same search shortly.");
    if (r.pending === "timeout") return none("Local search timed out. Retry the same query.");
    if (r.pending === "unavailable") return none("Local search is not ready. Check model status in Papr Work.");
    if (r.askRepo) return none(`${r.askRepo} is not indexed yet. Ask the user in Papr Work to allow it (code_index_repo works for repos and plain folders).`);
    if (!r.hits.length) {
      const { deviceHitsForGrep } = await import("./runtime.js");
      r = await deviceHitsForGrep(target, query, 2_000);
    }
    if (!r.hits.length) return none("Nothing indexed for that path (it is not an allowed repo, folder or Papr app, or the index is still building).");
    const { shownHits } = await import("./hitFilter.js");
    const files = shownHits(r.hits as Array<(typeof r.hits)[number] & { jev?: number }>)
      .slice(0, limit)
      .map((h) => ({ path: h.path, lines: `${h.lineStart}-${h.lineEnd}`, score: Math.round(h.score * 1000) / 1000, ...(typeof h.jev === "number" ? { jev: Math.round(h.jev * 100) / 100 } : {}) }));
    const reranked = files.some((f) => f.jev !== undefined);
    return { source: `papr-embed-code${reranked ? " + Jev" : ""} (${where(r.tier, r.backend)})`, files };
  } catch (e) {
    return none(`Search failed: ${(e as Error)?.message ?? e}`);
  }
}

export function codeSearchText(r: CodeSearchResult): string {
  const lines = r.files.map((f) => `${f.path}:${f.lines}  (${f.jev !== undefined ? `Jev ${f.jev.toFixed(2)}, ` : ""}${f.score.toFixed(3)})`);
  return [r.files.length ? `=== ${r.source} ===\n${lines.join("\n")}` : "", r.passages ?? "", r.note ?? ""].filter(Boolean).join("\n") || "No results.";
}
