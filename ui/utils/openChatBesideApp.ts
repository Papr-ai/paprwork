/**
 * Share bar chat icon = show/hide the chat pane beside the app. Hiding never
 * deletes the chat (it stays a tab and in history); showing again brings back
 * the app's last chat. A fresh chat starts from the sidebar's +.
 */
import { useTabStore } from "../stores/tabStore";
import { useChatStore } from "../stores/chatStore";
import { pairedChatTabIdIn } from "./appChatPairing";

type CreateChat = () => Promise<string | null>;
const KEY = "papr.appLastChat.v1";

function readMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * The app's last chat. A temp id (never sent) is kept too, so hiding an empty
 * chat and showing it again reuses that tab instead of stacking blank chats;
 * once its tab is gone the temp id can't be found and a fresh chat starts.
 */
export function rememberAppChat(appId: string, chatEntityId: string): void {
  if (!chatEntityId) return;
  const map = readMap();
  if (map[appId] === chatEntityId) return;
  map[appId] = chatEntityId;
  try { localStorage.setItem(KEY, JSON.stringify(map)); } catch { /* storage full/blocked */ }
}

export function lastAppChat(appId: string): string | null {
  return readMap()[appId] ?? null;
}

function hide(appTabId: string, chatTabId: string): void {
  const s = useTabStore.getState();
  if (s.getTab(appTabId)?.parentTabId === chatTabId) s.removeChild(chatTabId, appTabId);
  else s.removeChild(appTabId, chatTabId);
  useTabStore.getState().switchToTab(appTabId);
}

function show(appTabId: string, chatTabId: string): void {
  const s = useTabStore.getState();
  const chat = s.getTab(chatTabId);
  // Merged somewhere else as a child: take it out of that split first.
  if (chat?.parentTabId) s.removeChild(chat.parentTabId, chatTabId);
  useTabStore.getState().addChild(appTabId, chatTabId, "right");
}

async function freshChatTab(createChat: CreateChat, title: string): Promise<string | null> {
  const chatId = await createChat();
  if (!chatId) return null;
  // createTab may hand back a different (reused blank) chat tab: use what it returns.
  return useTabStore.getState().createTab("chat", chatId, title, {}, { forceNew: true });
}

/** The last chat's tab, reopened if needed. Null if it's gone or busy in another split. */
function lastChatTab(appId: string, title: string): string | null {
  const last = lastAppChat(appId);
  if (!last) return null;
  const s = useTabStore.getState();
  const tabId = `chat-${last}`;
  const open = s.getTab(tabId);
  if (open) return open.childTabIds.length > 0 ? null : tabId;
  const known = useChatStore.getState().chats.find((c) => c.id === last);
  if (!known) return null; // deleted (or list not loaded): start fresh
  return s.createTab("chat", last, known.title || title);
}

export { pairedChatTabIdIn } from "./appChatPairing";

export async function toggleChatBesideApp(
  createChat: CreateChat,
  input: { appId: string; appTitle: string },
): Promise<void> {
  const appTabId = `app-${input.appId}`;
  const s = useTabStore.getState();
  if (!s.getTab(appTabId)) s.createTab("app", input.appId, input.appTitle);
  const paired = pairedChatTabIdIn(useTabStore.getState().tabs, appTabId);
  if (paired) {
    rememberAppChat(input.appId, useTabStore.getState().getTab(paired)?.entityId ?? "");
    hide(appTabId, paired);
    return;
  }
  const chatTabId =
    lastChatTab(input.appId, input.appTitle) ?? (await freshChatTab(createChat, input.appTitle));
  if (chatTabId) show(appTabId, chatTabId);
}
