import { toks } from "../codeCandidates.js";
import { importEdges, SKIP_PATH, type SourceFile } from "../codeFusion.js";

/** Possible field links, not type-checked data flow. Only report an explicit rename and
 * property uses in a direct importer. Ignore ambiguous producers and unrelated homonyms. */
export function fieldLinks(
  files: SourceFile[],
  pattern: string,
  anchors: string[],
): string[] {
  if (files.length > 500 || process.env.PAPR_FIELD_LINKS === "0") return [];
  const symbols = new Set(pattern.match(/[A-Za-z_]\w{2,}/g) ?? []);
  if (!symbols.size) return [];
  // Agents often know only one component of a stored name. Match a whole
  // component (not an arbitrary substring) and require the mapper to be anchored.
  const terms = new Set([...symbols].map((s) => s.toLowerCase()));
  const relevant = (name: string) =>
    symbols.has(name) || toks(name).some((t) => t.length >= 4 && terms.has(t));
  const code = files.filter(
    (f) =>
      /\.[jt]sx?$/.test(f.path) &&
      !SKIP_PATH.test(f.path) &&
      !f.path.startsWith("workspace/") &&
      /^[\w./ -]+$/.test(f.path),
  );
  if (code.reduce((n, f) => n + f.text.length, 0) > 1_500_000) return [];
  const links = new Map<
    string,
    { source: string; path: string; line: number } | null
  >();
  for (const f of code) {
    const lines = f.text.split("\n");
    for (const [i, line] of lines.entries()) {
      if (line.length > 4096 || /^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
      // { display: row.stored_value }, { display: Number(row.stored_value ?? 0) }
      for (const m of line.matchAll(
        /(?:^|[,{])\s*([a-zA-Z_]\w{1,63})\s*:\s*(?:(?:Number|String|Boolean|parseInt|parseFloat)\(\s*)?\w+\??\.([a-zA-Z_]\w{2,63})\b(?=\s*(?:[,})]|\?\?|\|\||$))/g,
      )) {
        const [, field, source] = m;
        if (field === source) continue;
        const prior = links.get(field);
        links.set(
          field,
          prior === null ||
            (prior && (prior.source !== source || prior.path !== f.path))
            ? null
            : { source, path: f.path, line: i + 1 },
        );
      }
    }
  }
  for (const [field, link] of links)
    if (!link || (!relevant(field) && !relevant(link.source)))
      links.delete(field);
  if (!links.size || links.size > 16) return [];
  const edges = importEdges(code),
    out: string[] = [];
  for (const [field, link] of links) {
    if (
      !link ||
      !anchors.some((a) => a === link.path || a.endsWith("/" + link.path))
    )
      continue;
    const users: string[] = [];
    const use = new RegExp("\\." + field + "\\b");
    for (const f of code) {
      if (!edges.get(f.path)?.has(link.path)) continue;
      const row = f.text
        .split("\n")
        .findIndex((l) => !/^\s*(?:\/\/|\/\*|\*)/.test(l) && use.test(l));
      if (row >= 0) users.push(`${f.path}:${row + 1}`);
      if (users.length === 3) break;
    }
    if (users.length)
      out.push(
        `Field link: ${link.source} → .${field} (${link.path}:${link.line}); possible uses: ${users.join(", ")}`,
      );
    if (out.length === 2) break;
  }
  return out;
}
