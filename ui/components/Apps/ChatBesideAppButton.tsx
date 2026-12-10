/**
 * Share bar (v2): show/hide the chat beside the app. Reopening brings back the
 * app's last chat; a dot means Pen is still answering while the pane is hidden.
 * Own component so the tab-store subscription doesn't re-render the whole bar.
 */
import { useEffect } from "react";
import { useChat } from "../../hooks/useChat";
import { useTabStore } from "../../stores/tabStore";
import { useChatStore } from "../../stores/chatStore";
import {
  lastAppChat,
  pairedChatTabIdIn,
  rememberAppChat,
  toggleChatBesideApp,
} from "../../utils/openChatBesideApp";

export function ChatBesideAppButton({ appId, appTitle }: { appId: string; appTitle: string }) {
  const { createChat } = useChat();
  const appTabId = `app-${appId}`;
  const paired = useTabStore((s) => pairedChatTabIdIn(s.tabs, appTabId));
  const pairedEntity = useTabStore((s) => (paired ? s.getTab(paired)?.entityId ?? null : null));

  // Remember whichever chat is beside the app (also after the temp → real id swap).
  useEffect(() => {
    if (pairedEntity) rememberAppChat(appId, pairedEntity);
  }, [appId, pairedEntity]);

  // Read once per render, not inside the selector (it runs on every streamed token).
  const hiddenChat = paired ? null : lastAppChat(appId);
  const busyHidden = useChatStore((s) => !!hiddenChat && s.chatStates.get(hiddenChat)?.isSending === true);

  const label = paired ? "Hide chat" : "Chat about this app";
  return (
    <button
      type="button"
      className={`mini-app-publish-bar__button mini-app-publish-bar__button--icon${paired ? " is-active" : ""}`}
      aria-label={label}
      aria-pressed={!!paired}
      title={label}
      onClick={() => void toggleChatBesideApp(() => createChat(), { appId, appTitle })}
      style={{ position: "relative" }}
    >
      {/* Same icon as Chats in the left sidebar (railIcons.chats). */}
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
        <path
          d="M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4 19.5l1.3-4.6A7.5 7.5 0 1 1 20 11.5z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill={paired ? "currentColor" : "none"}
          fillOpacity={paired ? 0.15 : 0}
        />
      </svg>
      {busyHidden ? (
        <span
          aria-hidden
          style={{ position: "absolute", top: 5, right: 5, width: 6, height: 6, borderRadius: 3, background: "#0161e0" }}
        />
      ) : null}
    </button>
  );
}
