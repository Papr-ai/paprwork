/**
 * How earlier-context hits reach the agent: in search_agent_memory (structured, next to the cloud results) and under
 * a grep of the chat export / documents (a text block). Whole messages, newest-relevant first, with where they came
 * from, so the agent can quote or continue from them without another lookup.
 */
import type { ContextHit, ContextSearchResult } from "./search.js";

export interface OnDeviceContext {
  source: string;
  hits: Array<{ kind: "chat" | "doc"; where: string; role?: string; ts?: string; text: string }>;
}

function where(h: ContextHit): string {
  if (h.kind === "doc") return `document ${h.ref}`;
  return `chat "${h.title || h.chatId}" (${h.chatId}) message ${h.ref}`;
}

function source(r: ContextSearchResult): string {
  const arms = ["keyword", r.arms.dense ? "papr-embed (on device)" : null, r.arms.jev === "used" ? "Jev" : null].filter(Boolean).join(" + ");
  return `On-device earlier-context search (${arms}): whole messages and document sections`;
}

export function toOnDeviceContext(r: ContextSearchResult, max = 5): OnDeviceContext | null {
  if (!r.hits.length) return null;
  return {
    source: source(r),
    hits: r.hits.slice(0, max).map((h) => ({ kind: h.kind, where: where(h), role: h.role, ts: h.ts, text: h.text })),
  };
}

/** Text block for bash grep output. Each hit capped so a grep never turns into a wall of text. */
export function contextBlock(r: ContextSearchResult, max = 3, perHitChars = 4_000): string {
  if (!r.hits.length) return "";
  let out = `=== ${source(r)} ===\n`;
  for (const h of r.hits.slice(0, max)) {
    const t = h.text.length > perHitChars ? `${h.text.slice(0, perHitChars)}\n… [${h.text.length - perHitChars} more chars; search_agent_memory returns it whole]` : h.text;
    out += `--- ${where(h)}${h.role ? `, ${h.role}` : ""}${h.ts ? `, ${h.ts.slice(0, 16)}` : ""}\n${t}\n`;
  }
  return out;
}
