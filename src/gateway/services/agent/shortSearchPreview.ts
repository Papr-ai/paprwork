/** Prompt only. A second cut (e.g. 40K → 400) may receive incomplete JSON.
 * Read only the leading metadata emitted by the search tools. Never scrape hint-like
 * text out of stdout, parse a huge payload, or modify the persisted result. */
export function shortSearchPreview(
  raw: string,
  cap: number,
  id: string,
  tool: string,
): string | undefined {
  const bash = tool === "bash";
  if (!bash && tool !== "search_app_files" && tool !== "search_files") return;
  const head = raw.slice(0, 16384);
  const first =
    /^\{\s*"success"\s*:\s*true,\s*"data"\s*:\s*\{\s*"(searchHints|semanticHits)"\s*:/.exec(
      head,
    );
  if (!first || first[1] !== (bash ? "searchHints" : "semanticHits")) return;
  const body = (bash ? /,\s*"stdout"\s*:\s*"/ : /,\s*"matches"\s*:\s*\[/).exec(
    head,
  );
  if (!body) return;
  try {
    const { data } = JSON.parse(head.slice(0, body.index) + "}}");
    const suffix = `\n[truncated; get_full_tool_result(${JSON.stringify({ toolCallId: id, toolName: tool })})]`;
    const label = bash
      ? `exit ${data.exitCode}; stdout: `
      : `${data.count} matches: `;
    const room = cap - suffix.length - label.length - 8;
    if (room < 80) return;
    // One possible mapping or top-ranked path, not the boilerplate header.
    const hit = data.semanticHits?.hits?.[0];
    const line = bash
      ? data.searchHints
          .split("\n")
          .find((l: string) => l.trim() && !l.startsWith("==="))
      : hit && `${hit.path}:${hit.lines}`;
    if (!line || (bash && data.exitCode !== 0 && data.exitCode !== 1)) return;
    const hint = JSON.stringify(line)
      .slice(1, -1)
      .slice(0, Math.min(400, Math.floor(room / 2)));
    const sample = head
      .slice(body.index + body[0].length)
      .split(bash ? /",\s*"stderr"\s*:/ : /\]\s*\}\s*\}/, 1)[0];
    return `Hint: ${hint}\n${label}${sample.slice(0, room - hint.length)}${suffix}`;
  } catch {
    return;
  }
}
