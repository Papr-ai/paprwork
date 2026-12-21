/**
 * Pen's cloud turns as the desktop chat's messages, so MessageList / MessageItem / ComposerDock
 * draw them exactly as Papr Work does: each turn is your message + Pen's message, whose
 * `sequence` (text and tool steps in order) comes from memory's agent run.
 */
import type { ChatMessage, SequenceItem } from "../../types/chat";
import type { Turn } from "./chatApi";

export type ToolStep = { id: string; name: string; input?: unknown; output?: unknown; status: string };

export function turnMessages(t: Turn & { sequence?: SequenceItem[] | null }): ChatMessage[] {
  const live = t.status === "running" || t.status === "answered";
  const seq = t.sequence ?? [];
  const content = t.status === "done" ? t.message ?? "" : seq.filter((i) => i.type === "text").map((i) => String(i.data)).join("");
  const pen: ChatMessage = {
    id: `${t.runId}:pen`, role: "assistant", content,
    sequence: seq.length ? seq : t.message ? [{ type: "text", data: t.message }] : [],
    isStreaming: live,
    // The build cards drawn under this message (MessageItem setMessageExtras → WebChat).
    ...(t.handoffs?.length ? { webHandoffs: t.handoffs } : {}),
    ...(t.status === "failed" ? { interrupted: true, content: content || t.error || "Pen couldn't finish that. Try again." } : {}),
  } as ChatMessage;
  return [{ id: `${t.runId}:you`, role: "user", content: t.ask } as ChatMessage, pen];
}

/** Apply one live event from /chat-api/runs/:id/events to a turn's sequence. */
export function applyEvent(seq: SequenceItem[], ev: { type: string; text?: string; tool?: ToolStep }): SequenceItem[] {
  if (ev.type === "thinking" && ev.text) {
    const i = seq.findIndex((s) => s.type === "thinking");
    return i < 0 ? [{ type: "thinking", data: ev.text }, ...seq] : seq.map((s, j) => (j === i ? { type: "thinking", data: String(s.data) + ev.text } : s));
  }
  if (ev.type === "text" && ev.text) {
    const last = seq[seq.length - 1];
    return last?.type === "text" ? [...seq.slice(0, -1), { type: "text", data: String(last.data) + ev.text }] : [...seq, { type: "text", data: ev.text }];
  }
  if (ev.type === "tool" && ev.tool) {
    const i = seq.findIndex((s) => s.type === "tool" && (s.data as ToolStep).id === ev.tool!.id);
    const item: SequenceItem = { type: "tool", data: ev.tool as unknown as Record<string, unknown> };
    return i < 0 ? [...seq, item] : seq.map((s, j) => (j === i ? item : s));
  }
  return seq;
}
