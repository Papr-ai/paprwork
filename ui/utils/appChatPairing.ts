/** Which chat sits beside an app (and which app beside a chat), from the tab list. Pure. */
import type { Tab } from "../types/tabs";

/** The chat tab merged with this app tab, if any (either side of the split). */
export function pairedChatTabIdIn(tabs: Tab[], appTabId: string): string | null {
  const byId = (id: string | null | undefined) => (id ? tabs.find((t) => t.id === id) : undefined);
  const app = byId(appTabId);
  if (!app) return null;
  if (byId(app.parentTabId)?.type === "chat") return app.parentTabId!;
  return app.childTabIds.find((id) => byId(id)?.type === "chat") ?? null;
}

/** App this chat tab is merged with, if any. */
export function mergedAppIdIn(tabs: Tab[], chatTabId: string): string | null {
  const byId = (id: string | null | undefined) => (id ? tabs.find((t) => t.id === id) : undefined);
  const chat = byId(chatTabId);
  if (!chat) return null;
  const parent = byId(chat.parentTabId);
  if (parent?.type === "app") return parent.entityId;
  const child = chat.childTabIds.map((id) => byId(id)).find((t) => t?.type === "app");
  return child?.entityId ?? null;
}
