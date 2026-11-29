/**
 * What the on-device code search embeds for a grep: the grep pattern alone is a few characters of regex ("lead\b",
 * "copyAppFiles|cloneAppFiles"); the user's request says what the agent is actually looking for. The query is the
 * pattern (as words) followed by the request, capped so it stays well under the model's 512-token query limit.
 *
 * Measured on Code Bench (75 replayed greps, on-device vectors): see scripts/curation-bench/README.md.
 * PAPR_CODE_EMBED_QUERY=pattern restores the pattern-only query.
 */
export const REQUEST_CHARS = 1_200;

/** Regex search text -> words the embedding model can use ("copyAppFiles|cloneAppFiles" -> "copyAppFiles cloneAppFiles"). */
export function patternWords(q: string): string {
  return q.replace(/\\[bBdDsSwW]/g, " ").replace(/[\\^$.*+?()[\]{}|]/g, " ").replace(/\s+/g, " ").trim();
}

export function codeSearchQuery(pattern: string, userRequest?: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const words = patternWords(pattern) || pattern.trim();
  const req = (userRequest ?? "").replace(/\s+/g, " ").trim();
  if (!req || env.PAPR_CODE_EMBED_QUERY === "pattern") return words;
  const cut = req.length > REQUEST_CHARS ? `${req.slice(0, REQUEST_CHARS)}…` : req;
  return words ? `${words}\n${cut}` : cut;
}
