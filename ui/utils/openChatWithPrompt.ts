/**
 * Open a fresh chat tab and send `message` into it.
 *
 * `papr-onboarding-send` is only heard by a MOUNTED ChatContainer. Dispatching
 * it with no chat open drops the prompt silently — which is what happened to
 * the gated freeform path, since the workspace had only just mounted.
 *
 * Store-only on purpose (getState, no hooks): the gated onboarding step unmounts
 * the moment it releases the gate, so this must not depend on that component
 * staying alive. Mirrors useChat().createChat(temp id) + OnboardingView's
 * sendInNewChat.
 */

import { useChatStore } from "../stores/chatStore";
import { useTabStore } from "../stores/tabStore";

/** Delay lets the new tab's ChatContainer mount and attach its listener. */
const SEND_DELAY_MS = 300;

/** Register an empty temp chat (same as useChat().createChat()) and return its id. */
export function createTempChat(): string {
  const chatId = `temp-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  const { chatStates } = useChatStore.getState();
  const next = new Map(chatStates);
  next.set(chatId, {
    messages: [],
    isLoading: false,
    isSending: false,
    isStreaming: false,
    hasUnread: false,
  });
  useChatStore.setState({ chatStates: next });
  return chatId;
}

/**
 * Open an empty new chat (end of onboarding). Not forceNew: if the restored tab
 * bar already has a blank chat, reuse it rather than stacking a second one.
 */
export function openNewChatTab(): void {
  const { createTab, switchToTab } = useTabStore.getState();
  switchToTab(createTab("chat", createTempChat(), "New Chat"));
}

export function openChatWithPrompt(message: string, title?: string): void {
  const chatId = createTempChat();
  const { createTab, switchToTab } = useTabStore.getState();
  const tabId = createTab("chat", chatId, title?.trim() || "New Chat");
  switchToTab(tabId);

  window.setTimeout(() => {
    window.dispatchEvent(
      new CustomEvent("papr-onboarding-send", { detail: { message } }),
    );
  }, SEND_DELAY_MS);
}
