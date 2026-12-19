/**
 * Small, safe markdown for chat replies: paragraphs, headings, lists, fenced code, inline code,
 * bold/italic and https links. Builds React nodes (no innerHTML), so nothing in a reply can run.
 * Deliberately tiny: the cloud app host image doesn't ship the desktop's react-markdown.
 */
import type { ReactNode } from "react";

const LINK = /^https?:\/\//i;

export function inline(text: string, key = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[[^\]]+\]\([^)\s]+\))|(https?:\/\/[^\s)]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const k = `${key}-${n++}`;
    if (m[1]) out.push(<code key={k}>{t.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(t.slice(2, -2), k)}</strong>);
    else if (m[3]) out.push(<em key={k}>{inline(t.slice(1, -1), k)}</em>);
    else if (m[4]) {
      const [, label, href] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t) ?? [];
      out.push(LINK.test(href ?? "") ? <a key={k} href={href} target="_blank" rel="noopener noreferrer">{label}</a> : label);
    } else out.push(<a key={k} href={t} target="_blank" rel="noopener noreferrer">{t}</a>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const k = `b${i}`;
    if (/^```/.test(line)) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      blocks.push(<pre key={k}><code>{code.join("\n")}</code></pre>);
    } else if (/^#{1,4}\s/.test(line)) {
      blocks.push(<p key={k} className="wchat__h"><strong>{inline(line.replace(/^#+\s/, ""), k)}</strong></p>);
      i++;
    } else if (/^\s*([-*]|\d+[.)])\s/.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: ReactNode[] = [];
      for (; i < lines.length && /^\s*([-*]|\d+[.)])\s/.test(lines[i]); i++) {
        items.push(<li key={`${k}-${i}`}>{inline(lines[i].replace(/^\s*([-*]|\d+[.)])\s/, ""), `${k}-${i}`)}</li>);
      }
      blocks.push(ordered ? <ol key={k}>{items}</ol> : <ul key={k}>{items}</ul>);
    } else if (!line.trim()) {
      i++;
    } else {
      const para: string[] = [];
      for (; i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*([-*]|\d+[.)])\s)/.test(lines[i]); i++) para.push(lines[i]);
      blocks.push(<p key={k}>{para.flatMap((p, j) => (j ? [<br key={`${k}-br${j}`} />, ...inline(p, `${k}-${j}`)] : inline(p, `${k}-${j}`)))}</p>);
    }
  }
  return <>{blocks}</>;
}
