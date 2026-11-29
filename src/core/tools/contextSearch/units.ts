/**
 * Retrieval units for earlier-context search (chats + Papr documents), cut exactly the way Context Bench v1 cut its
 * haystack (scripts/context-bench, build_corpus.py): a 2,000-char window of one message or one doc section, 200 chars
 * of overlap, each window knowing its parent (the whole message / section) so search can hand back the whole thing.
 */

export const WINDOW = 2000;
export const OVERLAP = 200;
/** Longer messages are pasted logs or files: the first 20k chars are kept (10 windows). */
export const MAX_MESSAGE_CHARS = 20_000;
export const MIN_MESSAGE_CHARS = 20;

export interface Unit {
  /** `${parent}:${window}` */
  id: string;
  kind: "chat" | "doc";
  /** chat: `c:<chatId>:<messageId>`; doc: `d:<slug>:<section>` */
  parent: string;
  window: number;
  text: string;
  chatId?: string;
  messageId?: string;
  role?: string;
  ts?: string;
  /** chat title or document slug */
  title?: string;
}

export function windows(text: string): string[] {
  if (text.length <= WINDOW) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; i += WINDOW - OVERLAP) out.push(text.slice(i, i + WINDOW));
  return out;
}

/** Inverse of windows(): the whole parent from its windows in order. */
export function joinWindows(ws: string[]): string {
  let t = ws[0] ?? "";
  for (const w of ws.slice(1)) t += w.slice(OVERLAP);
  return t;
}

/**
 * Turns the app injects as "user" messages (system notes, continue markers, job prompts, compressed-context blocks):
 * not something a person said, and often huge, so they are left out of the index.
 */
const INJECTED = [
  /^\[SYSTEM NOTE/,
  /^\[__papr_/,
  /^\[CONVERSATION CONTEXT/,
  /^\[ACTIVE PLANS/,
  /^\[FOCUS CONTEXT/,
  /^=== JOB ENVIRONMENT ===/,
  /^You are an Execution Recipe Evaluator/,
];

export function indexableMessage(role: string, content: string | null | undefined): boolean {
  if (role !== "user" && role !== "assistant") return false;
  const t = (content ?? "").trim();
  if (t.length < MIN_MESSAGE_CHARS) return false;
  return !INJECTED.some((r) => r.test(t));
}

export function chatUnits(m: { chatId: string; messageId: string; role: string; content: string; ts: string; title?: string | null }): Unit[] {
  const parent = `c:${m.chatId}:${m.messageId}`;
  return windows(m.content.slice(0, MAX_MESSAGE_CHARS)).map((text, w) => ({
    id: `${parent}:${w}`, kind: "chat", parent, window: w, text,
    chatId: m.chatId, messageId: m.messageId, role: m.role, ts: m.ts, title: m.title ?? undefined,
  }));
}

/** A document split at #, ## and ### headings (one section = one parent), then windowed. */
export function docUnits(slug: string, markdown: string, ts?: string): Unit[] {
  const out: Unit[] = [];
  markdown.split(/\n(?=#{1,3} )/).forEach((section, s) => {
    if (!section.trim()) return;
    const parent = `d:${slug}:${s}`;
    windows(section).forEach((text, w) => out.push({ id: `${parent}:${w}`, kind: "doc", parent, window: w, text, title: slug, ts }));
  });
  return out;
}

/** Same tokens Context Bench's BM25 used: lower-case runs of [a-z0-9$%#.@_-]. */
export function lexTokens(s: string): string[] {
  return s.toLowerCase().match(/[a-z0-9$%#.@_-]+/g) ?? [];
}
