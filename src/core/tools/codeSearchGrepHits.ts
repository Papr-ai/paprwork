/**
 * Files named in grep / rg / find output, in order of first appearance (absolute or relative).
 * Used by papr-code-search v2 so pointers never repeat a file grep already printed.
 */
const HIT =
  /^((?:\/|\.\/|~\/)?(?:[\w.\-@~ ]+\/)*[\w.\-@]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|css|html|json|sql|md|sh))(?=[:-]\d+[:-]|:|$)/;

export function grepHitFiles(output: string, limit = 400): string[] {
  const seen = new Set<string>();
  // File enumeration order varies by OS. Hundreds of matches from one file
  // must not hide the next one. Bound input independently from distinct paths.
  for (const line of output.slice(0, 100_000).split("\n")) {
    if (seen.size >= limit) break;
    const m = HIT.exec(line.trim());
    if (m) seen.add(m[1].replace(/^\.\//, ""));
  }
  return [...seen];
}
