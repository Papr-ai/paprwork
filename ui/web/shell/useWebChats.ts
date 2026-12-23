/**
 * Recent chats for the web rail's Chats peek (same RailPeek as the desktop rail).
 * Rows open in place on /chat (the chat page listens for papr-webchat-open) or navigate there.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PeekGroup, PeekRow } from "../../components/Sidebar/RailPeek";
import { relativeTime } from "../../components/Sidebar/RailPeek";
import type { ChatActivity } from "../../components/Chat/chatActivity";

interface WebChatSummary { chatId: string; title: string; lastActivity?: string | null; status: string }
const activity = (s: string): ChatActivity => (s === "running" ? "working" : s === "needs_input" ? "needs" : undefined);

/** Open a chat (or the new-chat home with no id): in place on /chat, else navigate. */
export function openWebChat(chatId?: string): void {
  if (location.pathname === "/chat") window.dispatchEvent(new CustomEvent("papr-webchat-open", { detail: { chatId } }));
  else window.location.assign(chatId ? `/chat?c=${encodeURIComponent(chatId)}` : "/chat");
}

export function useWebChats() {
  const [chats, setChats] = useState<WebChatSummary[]>([]);
  const refresh = useCallback(() => {
    fetch("/chat-api/chats", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: unknown) => setChats(Array.isArray(d) ? (d as WebChatSummary[]) : []))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    refresh();
    // The chat page says when a chat was created or finished, so the list stays current.
    window.addEventListener("papr-webchat-changed", refresh);
    return () => window.removeEventListener("papr-webchat-changed", refresh);
  }, [refresh]);
  const groups = useMemo<PeekGroup[]>(() => [{
    title: "Recent",
    rows: chats.map<PeekRow>((c) => ({
      id: c.chatId,
      title: c.title || "New Chat",
      sub: relativeTime(c.lastActivity ?? undefined),
      activity: activity(c.status),
      onOpen: () => openWebChat(c.chatId),
    })),
  }], [chats]);
  const badge: "needs" | undefined = chats.some((c) => c.status === "needs_input") ? "needs" : undefined;
  return { groups, badge, refresh };
}
