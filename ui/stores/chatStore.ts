import type { GoogleDataBlockedData } from "../components/Chat/GoogleDataBlockedCard";
/**
 * Chat Store - Global state management for chat UI
 * Uses Zustand for simple, performant state management
 * Supports parallel chat streaming with per-chat state
 */

import { create } from "zustand";
import type {
  ChatMetadata,
  ChatMessage,
  ChatState,
  StreamingState,
  SequenceItem,
  StreamRecoveryReason,
  LastTurnOutcome,
  ChatCredits,
  MessageAttachment,
} from "../types/chat";
import type { MemoryAudience } from "../constants/memoryScope";
import type { ToolCall } from "../types/core";
import { gateway } from "../src/lib/gateway";
import { trackEvent } from "../lib/telemetry";
import { userMessageDedupKey } from "../utils/messageDedup";
import {
  readChatModel,
  readNewChatDefaultModel,
  renameChatModel,
  writeChatModel,
  writeNewChatDefaultModel,
} from "../utils/chatModelMemory";
import { renameChatSettings } from "../utils/chatModelSettings";
import {
  forgetDraft,
  readDraft,
  renameDraft,
  writeDraft,
} from "../utils/chatDraftStore";

// Re-export types for backward compatibility
export type { ChatMetadata, ChatMessage, ChatState, StreamingState, SequenceItem, MessageAttachment };

interface ChatStore {
  // All chat metadata
  chats: ChatMetadata[];

  /** Client-side memory scope per chat (includes temp ids before server persist). */
  memoryScopeByChatId: Map<string, MemoryAudience>;

  // Per-chat state for parallel streaming (keyed by chatId)
  chatStates: Map<string, ChatState>;

  /** Input drafts — isolated from chatStates so typing does not re-render MessageList. */
  draftByChatId: Map<string, string>;

  // UI state (global - only for non-chat-specific loading/errors)
  isLoading: boolean;
  error: string | null;
  /** Gmail/Drive refused at turn start: the card with Sign in / Recheck, shown above the composer. */
  googleDataBlock: { chatId: string; card: GoogleDataBlockedData } | null;
  setGoogleDataBlock: (block: { chatId: string; card: GoogleDataBlockedData } | null) => void;

  // Actions
  addMessage: (message: ChatMessage, chatId?: string) => void;
  /** Resume streaming on an existing assistant row (hidden continue / reconnect). */
  reactivateAssistantMessage: (chatId: string, messageId: string) => void;
  prependMessages: (messages: ChatMessage[], chatId: string) => void;
  /** Clear cached chats/messages after org/namespace workspace switch. */
  resetForWorkspaceSwitch: () => void;
  updateStreamingMessage: (
    messageId: string,
    content: string,
    chatId?: string,
  ) => void;
  finalizeStreamingMessage: (messageId: string, chatId?: string) => void;
  /** Move chat state from a temp id to a permanent id (first message in new chat). */
  migrateChatId: (oldChatId: string, newChatId: string) => void;
  setChats: (chats: ChatMetadata[]) => void;
  /** Optimistic title after agent:generate-title (before chat:list reload). */
  patchChatTitle: (chatId: string, title: string) => void;
  setChatMemoryScope: (chatId: string, scope: MemoryAudience) => void;
  getChatMemoryScope: (chatId: string) => MemoryAudience;
  setLoading: (loading: boolean) => void;
  setSending: (chatId: string, sending: boolean) => void;
  setWaitingForAgentSlot: (chatId: string, waiting: boolean) => void;
  setConnectionPaused: (chatId: string, paused: boolean) => void;
  setFinishingWork: (chatId: string, finishing: boolean) => void;
  setLiveStreamRequestId: (
    chatId: string,
    requestId: string | undefined,
  ) => void;
  setNeedsStreamRecovery: (
    chatId: string,
    needs: boolean,
    reason?: StreamRecoveryReason,
    detail?: string,
  ) => void;
  setLastTurnOutcome: (
    chatId: string,
    outcome: LastTurnOutcome | undefined,
  ) => void;
  setChatCredits: (chatId: string, credits: ChatCredits | undefined) => void;
  setError: (error: string | null) => void;

  // Parallel chat state management
  setChatStreaming: (chatId: string, isStreaming: boolean) => void;
  setChatUnread: (chatId: string, hasUnread: boolean) => void;
  markChatAsRead: (chatId: string) => void;
  getChatState: (chatId: string) => ChatState;

  // Pagination management
  setHasMoreMessages: (chatId: string, hasMore: boolean) => void;
  setLoadingMore: (chatId: string, isLoading: boolean) => void;

  // Draft message management
  setDraftMessage: (chatId: string, draft: string) => void;
  getDraftMessage: (chatId: string) => string;
  clearDraftMessage: (chatId: string) => void;

  // Model selection per chat
  setLastSelectedModel: (chatId: string, modelId: string) => void;
  /** The model this chat is on, or undefined — never another chat's model. */
  getLastSelectedModel: (chatId: string) => string | undefined;
  /** Seed for chats with no history of their own. */
  getDefaultModelForNewChat: () => string | undefined;

  // ──────────────────────────────────────────────────────────────────────
  // Live streaming slice (ephemeral, separate from chatStates.messages)
  // See StreamingState type docs for lifecycle.
  // ──────────────────────────────────────────────────────────────────────
  streamingState: Map<string, StreamingState>;

  /** Initialise streaming slice for a new in-flight assistant message. */
  initStreamingState: (chatId: string, messageId: string) => void;
  /** Append a text delta. Caller is responsible for throttling. */
  appendStreamingText: (chatId: string, delta: string) => void;
  /** Replace streaming text wholesale (when caller already accumulates in a ref). */
  setStreamingText: (chatId: string, text: string) => void;
  /** Append a reasoning delta. Caller is responsible for throttling. */
  appendStreamingReasoning: (chatId: string, delta: string) => void;
  /** Replace streaming reasoning wholesale. */
  setStreamingReasoning: (chatId: string, reasoning: string) => void;
  /** Replace the streaming sequence wholesale (used when sequence is rebuilt). */
  replaceStreamingSequence: (chatId: string, sequence: SequenceItem[]) => void;
  /** Insert/update a single tool call by id. Triggers granular row re-render. */
  upsertStreamingToolCall: (chatId: string, toolCall: ToolCall) => void;
  /**
   * Flush streaming slice into the placeholder message in chatStates.messages
   * and clear the slice. Called on stream done / abort.
   * If overrides are provided (e.g. backend-provided final sequence), they win.
   */
  flushStreamingState: (
    chatId: string,
    overrides?: {
      content?: string;
      reasoning?: string;
      sequence?: SequenceItem[];
      toolCalls?: ToolCall[];
      isStreaming?: boolean;
    },
  ) => void;
  /** Drop streaming slice without flushing (errors, hard abort). */
  clearStreamingState: (chatId: string) => void;
  /** Read the current streaming slice for a chat (no subscription). */
  getStreamingState: (chatId: string) => StreamingState | undefined;
}

export const defaultChatState: ChatState = {
  messages: [],
  isLoading: false,
  isSending: false,
  isStreaming: false,
  hasUnread: false,
  hasMoreMessages: true, // Assume there might be more until we know otherwise
  isLoadingMore: false,
};

/**
 * Names the call site that drops a provider-refusal banner.
 *
 * That banner is the only per-chat record of a refused turn, and two actions
 * clear it as a side effect rather than as their stated purpose — so when it
 * disappears there is nothing in the log saying which one did it, and the
 * clearing call has to be guessed at from the surrounding chunk order. Logged
 * only for a refusal, which happens at most once a turn, so the ordinary
 * connection banner costs nothing.
 */
function warnIfRefusalBannerCleared(
  chatId: string,
  previous: ChatState,
  clearedBy: string,
): void {
  if (!previous.needsStreamRecovery) return;
  if (previous.streamRecoveryReason !== "rateLimit") return;
  console.warn(
    `[chatStore] Refusal banner cleared for ${chatId} by ${clearedBy}`,
    new Error("refusal banner cleared").stack,
  );
}

export const useChatStore = create<ChatStore>((set, get) => ({
  // Initial state
  chats: [],
  memoryScopeByChatId: new Map(),
  chatStates: new Map(),
  draftByChatId: new Map(),
  streamingState: new Map(),
  isLoading: false,
  error: null,
  googleDataBlock: null,
  setGoogleDataBlock: (googleDataBlock) => set({ googleDataBlock }),

  // Actions

  addMessage: (message, chatId) =>
    set((state) => {
      if (!chatId) {
        console.warn("[chatStore] addMessage called without chatId");
        return state;
      }

      // Update messages for target chat
      const chatState = state.chatStates.get(chatId) || {
        ...defaultChatState,
      };
      
      // Check if message already exists (prevent duplicates)
      const messageExists = chatState.messages.some(m => m.id === message.id);
      if (messageExists) {
        console.warn(`[chatStore] Message ${message.id} already exists in chat ${chatId}, skipping add`);
        return state;
      }
      
      const updatedMessages = [...chatState.messages, message];

      // Update chat state map
      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        messages: updatedMessages,
      });

      return {
        chatStates: newChatStates,
      };
    }),

  reactivateAssistantMessage: (chatId, messageId) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      const existing = chatState.messages.find((m) => m.id === messageId);
      if (!existing) return state;

      const updatedMessages = chatState.messages.map((msg) =>
        msg.id === messageId
          ? {
              ...msg,
              isStreaming: true,
              interrupted: undefined,
              streamingContent: msg.streamingContent ?? msg.content ?? "",
              streamingReasoning:
                msg.streamingReasoning ?? msg.reasoning ?? "",
            }
          : msg,
      );

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        messages: updatedMessages,
        isStreaming: true,
      });

      const toolCalls = new Map<string, ToolCall>();
      for (const tc of existing.toolCalls ?? []) {
        toolCalls.set(tc.id, tc);
      }

      const nextStreaming = new Map(state.streamingState);
      nextStreaming.set(chatId, {
        messageId,
        text: existing.content ?? "",
        reasoning: existing.reasoning ?? "",
        sequence: existing.sequence ?? [],
        toolCalls,
      });

      return {
        chatStates: newChatStates,
        streamingState: nextStreaming,
      };
    }),

  prependMessages: (messages, chatId) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId) || {
        ...defaultChatState,
      };

      const existingIds = new Set(chatState.messages.map((m) => m.id));
      const existingUserKeys = new Set(
        chatState.messages
          .map((m) => userMessageDedupKey(m))
          .filter((key): key is string => key !== null),
      );
      const newMessages = messages.filter((message) => {
        if (existingIds.has(message.id)) return false;
        const userKey = userMessageDedupKey(message);
        if (userKey && existingUserKeys.has(userKey)) return false;
        return true;
      });
      const updatedMessages = [...newMessages, ...chatState.messages];

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        messages: updatedMessages,
        isLoadingMore: false,
      });

      return {
        chatStates: newChatStates,
      };
    }),

  updateStreamingMessage: (messageId, content, chatId) =>
    set((state) => {
      if (!chatId) {
        console.warn(
          "[chatStore] updateStreamingMessage called without chatId",
        );
        return state;
      }

      const chatState = state.chatStates.get(chatId);
      if (!chatState) {
        console.warn(`[chatStore] No chat state found for chatId: ${chatId}`);
        return state;
      }

      // Find the message index for efficient update
      const messageIndex = chatState.messages.findIndex(
        (msg) => msg.id === messageId,
      );
      if (messageIndex === -1) {
        console.warn(
          `[chatStore] Message ${messageId} not found in chat ${chatId}`,
        );
        return state;
      }

      // Update only the specific message (more efficient than map)
      const updatedMessages = [...chatState.messages];
      updatedMessages[messageIndex] = {
        ...updatedMessages[messageIndex],
        content,
        isStreaming: true,
        streamingContent: content,
      };

      // Only create new Map if we're actually updating
      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        messages: updatedMessages,
        isStreaming: true,
      });

      return {
        chatStates: newChatStates,
        // Skip updating chats array unless necessary
      };
    }),

  finalizeStreamingMessage: (messageId, chatId) =>
    set((state) => {
      if (!chatId) {
        console.warn(
          "[chatStore] finalizeStreamingMessage called without chatId",
        );
        return state;
      }

      const chatState = state.chatStates.get(chatId) || {
        ...defaultChatState,
      };
      const updatedMessages = chatState.messages.map((msg) =>
        msg.id === messageId
          ? {
              ...msg,
              content: msg.streamingContent || msg.content,
              reasoning: msg.streamingReasoning || msg.reasoning,
              isStreaming: false,
              streamingContent: undefined,
              streamingReasoning: undefined,
            }
          : msg,
      );

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        messages: updatedMessages,
        isStreaming: false,
      });

      return {
        chatStates: newChatStates,
        chats: state.chats.map((chat) =>
          chat.id === chatId ? { ...chat, isStreaming: false } : chat,
        ),
      };
    }),

  migrateChatId: (oldChatId, newChatId) =>
    set((state) => {
      if (oldChatId === newChatId) return state;

      // Carry the persisted model and its dials across the rename, or the chat
      // loses them the moment its first message gives it a permanent id.
      renameChatModel(oldChatId, newChatId);
      renameChatSettings(oldChatId, newChatId);
      // Reachable: a user can start typing a *second* message while the first
      // is still streaming, which is exactly when this rename happens.
      renameDraft(oldChatId, newChatId);

      const oldState = state.chatStates.get(oldChatId);
      const newChatStates = new Map(state.chatStates);
      const existingNew = newChatStates.get(newChatId);

      if (oldState) {
        newChatStates.set(newChatId, {
          ...(existingNew ?? defaultChatState),
          ...oldState,
          messages:
            existingNew && existingNew.messages.length > 0
              ? existingNew.messages
              : [...oldState.messages],
        });
        newChatStates.delete(oldChatId);
      }

      const newStreamingState = new Map(state.streamingState);
      const oldStreaming = state.streamingState.get(oldChatId);
      if (oldStreaming && !newStreamingState.has(newChatId)) {
        newStreamingState.set(newChatId, oldStreaming);
        newStreamingState.delete(oldChatId);
      }

      const memoryScopeByChatId = new Map(state.memoryScopeByChatId);
      const migratedScope = memoryScopeByChatId.get(oldChatId);
      if (migratedScope) {
        memoryScopeByChatId.set(newChatId, migratedScope);
        memoryScopeByChatId.delete(oldChatId);
      }

      const oldChatMeta = state.chats.find((chat) => chat.id === oldChatId);
      const chats = state.chats
        .filter((chat) => chat.id !== oldChatId)
        .map((chat) =>
          chat.id === newChatId && migratedScope
            ? { ...chat, memoryScope: migratedScope }
            : chat,
        );
      if (oldChatMeta && !chats.some((chat) => chat.id === newChatId)) {
        chats.unshift({
          ...oldChatMeta,
          id: newChatId,
          memoryScope: migratedScope ?? oldChatMeta.memoryScope,
        });
      }

      return {
        chatStates: newChatStates,
        streamingState: newStreamingState,
        memoryScopeByChatId,
        chats,
      };
    }),

  patchChatTitle: (chatId, title) =>
    set((state) => {
      const trimmed = title.trim();
      if (!trimmed) return state;
      const existing = state.chats.find((chat) => chat.id === chatId);
      if (existing) {
        return {
          chats: state.chats.map((chat) =>
            chat.id === chatId ? { ...chat, title: trimmed } : chat,
          ),
        };
      }
      const now = new Date().toISOString();
      return {
        chats: [
          {
            id: chatId,
            title: trimmed,
            createdAt: now,
            updatedAt: now,
            messageCount: 1,
          },
          ...state.chats,
        ],
      };
    }),

  setChats: (incoming) =>
    set((state) => {
      const memoryScopeByChatId = new Map(state.memoryScopeByChatId);
      const chats = incoming.map((chat) => {
        const serverScope = chat.memoryScope ?? "user";
        const localScope = memoryScopeByChatId.get(chat.id);
        const resolvedScope =
          localScope && localScope !== "user" && serverScope === "user"
            ? localScope
            : serverScope;
        memoryScopeByChatId.set(chat.id, resolvedScope);
        return { ...chat, memoryScope: resolvedScope };
      });
      return { chats, memoryScopeByChatId };
    }),

  setChatMemoryScope: (chatId, scope) =>
    set((state) => {
      const memoryScopeByChatId = new Map(state.memoryScopeByChatId);
      memoryScopeByChatId.set(chatId, scope);
      return {
        memoryScopeByChatId,
        chats: state.chats.map((chat) =>
          chat.id === chatId ? { ...chat, memoryScope: scope } : chat,
        ),
      };
    }),

  getChatMemoryScope: (chatId) => {
    const state = get();
    const scoped = state.memoryScopeByChatId.get(chatId);
    if (scoped) {
      return scoped;
    }
    const chat = state.chats.find((item) => item.id === chatId);
    return chat?.memoryScope ?? "user";
  },

  resetForWorkspaceSwitch: () =>
    set({
      chats: [],
      memoryScopeByChatId: new Map(),
      chatStates: new Map(),
      draftByChatId: new Map(),
      streamingState: new Map(),
      isLoading: false,
      error: null,
    }),

  setLoading: (loading) => set({ isLoading: loading }),

  setSending: (chatId, sending) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId) ?? {
        ...defaultChatState,
      };

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        isSending: sending,
        ...(sending ? {} : { isWaitingForAgentSlot: false }),
      });

      // A turn starting or finishing is activity: bump the chat's recency locally so every
      // recent-chats surface (rail peek, history dropdown) reorders immediately instead of
      // waiting for the next chat:list reload. The server bumps updated_at the same way.
      const wasSending = chatState.isSending === true;
      if (wasSending === sending) return { chatStates: newChatStates };
      const now = new Date().toISOString();
      return {
        chatStates: newChatStates,
        chats: state.chats.map((chat) =>
          chat.id === chatId ? { ...chat, updatedAt: now } : chat,
        ),
      };
    }),

  setWaitingForAgentSlot: (chatId, waiting) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        isWaitingForAgentSlot: waiting,
      });

      return { chatStates: newChatStates };
    }),

  // NOTE: unpausing clears `needsStreamRecovery` (and with it the reason and
  // the provider's message, via setNeedsStreamRecovery's own reset). A caller
  // that needs to decide whether a banner survives must therefore read the
  // state BEFORE calling this, not after — reading after always sees false.
  setConnectionPaused: (chatId, paused) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      if (!paused) {
        warnIfRefusalBannerCleared(chatId, chatState, "setConnectionPaused");
      }

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        connectionPaused: paused,
        ...(paused ? {} : { needsStreamRecovery: false }),
      });

      return { chatStates: newChatStates };
    }),

  setFinishingWork: (chatId, finishing) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        isFinishingWork: finishing,
      });

      return { chatStates: newChatStates };
    }),

  setLiveStreamRequestId: (chatId, requestId) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        liveStreamRequestId: requestId,
      });

      return { chatStates: newChatStates };
    }),

  setNeedsStreamRecovery: (chatId, needs, reason = "connection", detail) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      if (!needs) {
        warnIfRefusalBannerCleared(chatId, chatState, "setNeedsStreamRecovery");
      }

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        needsStreamRecovery: needs,
        ...(needs
          ? {
              connectionPaused: false,
              streamRecoveryReason: reason,
              streamRecoveryDetail: detail,
            }
          : {
              streamRecoveryReason: undefined,
              streamRecoveryDetail: undefined,
            }),
      });

      return { chatStates: newChatStates };
    }),

  setLastTurnOutcome: (chatId, outcome) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;
      if (chatState.lastTurnOutcome === outcome) return state;

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, { ...chatState, lastTurnOutcome: outcome });

      return { chatStates: newChatStates };
    }),

  setChatCredits: (chatId, credits) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;
      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, { ...chatState, credits });
      return { chatStates: newChatStates };
    }),

  setError: (error) => set({ error }),

  // Parallel chat state management
  setChatStreaming: (chatId, isStreaming) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId) || { ...defaultChatState };
      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, { ...chatState, isStreaming });

      return {
        chatStates: newChatStates,
        chats: state.chats.map((chat) =>
          chat.id === chatId ? { ...chat, isStreaming } : chat,
        ),
      };
    }),

  setChatUnread: (chatId, hasUnread) =>
    set((state) => ({
      chats: state.chats.map((chat) =>
        chat.id === chatId ? { ...chat, hasUnread } : chat,
      ),
    })),

  markChatAsRead: (chatId) =>
    set((state) => ({
      chats: state.chats.map((chat) =>
        chat.id === chatId ? { ...chat, hasUnread: false } : chat,
      ),
    })),

  getChatState: (chatId) => {
    const state = get();
    return state.chatStates.get(chatId) || { ...defaultChatState };
  },

  // Pagination management
  setHasMoreMessages: (chatId, hasMore) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, { ...chatState, hasMoreMessages: hasMore });
      return { chatStates: newChatStates };
    }),

  setLoadingMore: (chatId, isLoading) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId);
      if (!chatState) return state;

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, { ...chatState, isLoadingMore: isLoading });
      return { chatStates: newChatStates };
    }),

  // Draft message management (separate map — avoids invalidating message list on save)
  //
  // The map is a cache; `chatDraftStore` is the durable copy. Unsent text is
  // the one piece of chat state that exists nowhere else — messages come back
  // from the server, a half-typed message does not — so it is also written to
  // localStorage here, on the same debounce that already fed this map.
  setDraftMessage: (chatId, draft) => {
    const prev = get().draftByChatId.get(chatId) ?? "";
    if (prev === draft) return;
    writeDraft(chatId, draft);
    set((state) => {
      const draftByChatId = new Map(state.draftByChatId);
      if (draft) {
        draftByChatId.set(chatId, draft);
      } else {
        draftByChatId.delete(chatId);
      }
      return { draftByChatId };
    });
  },

  // Falls back to the durable copy, so a draft survives anything that empties
  // the in-memory map: a reload, a renderer crash, a workspace switch.
  getDraftMessage: (chatId) => {
    const cached = get().draftByChatId.get(chatId);
    if (cached !== undefined) return cached;
    return readDraft(chatId);
  },

  clearDraftMessage: (chatId) => {
    forgetDraft(chatId);
    set((state) => {
      if (!state.draftByChatId.has(chatId)) return state;
      const draftByChatId = new Map(state.draftByChatId);
      draftByChatId.delete(chatId);
      return { draftByChatId };
    });
  },

  setLastSelectedModel: (chatId, modelId) =>
    set((state) => {
      const chatState = state.chatStates.get(chatId) || { ...defaultChatState };
      const previousModelId = chatState.lastSelectedModelId;
      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, { ...chatState, lastSelectedModelId: modelId });

      if (previousModelId && previousModelId !== modelId) {
        try {
          trackEvent("paprwork_model_changed", {
            from_model: previousModelId,
            to_model: modelId,
          } as Record<string, unknown>);
        } catch { /* ignore */ }
      }

      // Two separate facts: this chat is on this model, and a new chat should
      // start here. Keeping them apart is what stops one chat's pick from
      // becoming another chat's model.
      writeChatModel(chatId, modelId);
      writeNewChatDefaultModel(modelId);
      try {
        gateway
          .send("settings:save-ui-preferences", { lastModelId: modelId })
          .catch(() => {});
      } catch {
        /* ignore */
      }
      return { chatStates: newChatStates };
    }),

  /**
   * The model *this* chat is on — never another chat's. Returns undefined when
   * the chat has no selection of its own; callers decide what to fall back to
   * (see ChatContainer, which prefers the chat's own history over any global).
   */
  getLastSelectedModel: (chatId) => {
    const fromChat = get().chatStates.get(chatId)?.lastSelectedModelId;
    if (fromChat) return fromChat;
    return readChatModel(chatId);
  },

  /** What a brand-new chat should open on: the last model picked anywhere. */
  getDefaultModelForNewChat: () => readNewChatDefaultModel(),

  // Load UI preferences from settings (called on app mount)
  loadUIPreferences: async () => {
    try {
      const response = await gateway.send('settings:get', {});
      // `GatewayResponse.data` is `unknown` by design; narrow it the same way
      // the other settings:get callers do rather than widening the response.
      const uiPreferences = response.success
        ? (response.data as { uiPreferences?: { lastModelId?: string } })
            ?.uiPreferences
        : undefined;
      const lastModelId = uiPreferences?.lastModelId;
      if (lastModelId) {
        // Seeds *new* chats only. An existing chat resolves its own model from
        // its per-chat selection or its history — see resolveChatModelId.
        writeNewChatDefaultModel(lastModelId);
      }
    } catch (error) {
      console.error('[ChatStore] Failed to load UI preferences:', error);
    }
  },

  // ────────────────────────────────────────────────────────────────────────
  // Streaming slice actions
  //
  // All actions replace the streamingState Map so subscribers fire, but
  // selectors should pick narrow values (e.g. .text, or a single toolCall by
  // id) so unrelated chats and unrelated tool rows do NOT re-render.
  // ────────────────────────────────────────────────────────────────────────

  initStreamingState: (chatId, messageId) =>
    set((state) => {
      const next = new Map(state.streamingState);
      next.set(chatId, {
        messageId,
        text: "",
        reasoning: "",
        sequence: [],
        toolCalls: new Map<string, ToolCall>(),
      });
      return { streamingState: next };
    }),

  appendStreamingText: (chatId, delta) =>
    set((state) => {
      const slice = state.streamingState.get(chatId);
      if (!slice) return state;
      const next = new Map(state.streamingState);
      next.set(chatId, { ...slice, text: slice.text + delta });
      return { streamingState: next };
    }),

  setStreamingText: (chatId, text) =>
    set((state) => {
      const slice = state.streamingState.get(chatId);
      if (!slice) return state;
      if (slice.text === text) return state; // no-op short circuit
      const next = new Map(state.streamingState);
      next.set(chatId, { ...slice, text });
      return { streamingState: next };
    }),

  appendStreamingReasoning: (chatId, delta) =>
    set((state) => {
      const slice = state.streamingState.get(chatId);
      if (!slice) return state;
      const next = new Map(state.streamingState);
      next.set(chatId, { ...slice, reasoning: slice.reasoning + delta });
      return { streamingState: next };
    }),

  setStreamingReasoning: (chatId, reasoning) =>
    set((state) => {
      const slice = state.streamingState.get(chatId);
      if (!slice) return state;
      if (slice.reasoning === reasoning) return state;
      const next = new Map(state.streamingState);
      next.set(chatId, { ...slice, reasoning });
      return { streamingState: next };
    }),

  replaceStreamingSequence: (chatId, sequence) =>
    set((state) => {
      const slice = state.streamingState.get(chatId);
      if (!slice) return state;
      const next = new Map(state.streamingState);
      next.set(chatId, { ...slice, sequence });
      return { streamingState: next };
    }),

  upsertStreamingToolCall: (chatId, toolCall) =>
    set((state) => {
      const slice = state.streamingState.get(chatId);
      if (!slice) return state;
      // Mutate map in place is fine because we replace the slice object,
      // and consumers read .toolCalls.get(id) — Map identity check is enough.
      const newToolCalls = new Map(slice.toolCalls);
      newToolCalls.set(toolCall.id, toolCall);
      const next = new Map(state.streamingState);
      next.set(chatId, { ...slice, toolCalls: newToolCalls });
      return { streamingState: next };
    }),

  flushStreamingState: (chatId, overrides) =>
    set((state) => {
      const slice = state.streamingState.get(chatId);
      if (!slice) return state;
      const chatState = state.chatStates.get(chatId);
      if (!chatState) {
        // Nothing to flush into — just clear the slice.
        const next = new Map(state.streamingState);
        next.delete(chatId);
        return { streamingState: next };
      }

      const finalContent = overrides?.content ?? slice.text;
      const finalReasoning = overrides?.reasoning ?? slice.reasoning;
      const finalSequence = overrides?.sequence ?? slice.sequence;
      const finalToolCalls =
        overrides?.toolCalls ?? Array.from(slice.toolCalls.values());

      const updatedMessages = chatState.messages.map((msg) =>
        msg.id === slice.messageId
          ? {
              ...msg,
              content: finalContent || msg.content,
              streamingContent: undefined,
              reasoning: finalReasoning || msg.reasoning,
              streamingReasoning: undefined,
              sequence:
                finalSequence.length > 0 ? finalSequence : msg.sequence,
              toolCalls:
                finalToolCalls.length > 0 ? finalToolCalls : msg.toolCalls,
              isStreaming: overrides?.isStreaming ?? false,
            }
          : msg,
      );

      const newChatStates = new Map(state.chatStates);
      newChatStates.set(chatId, {
        ...chatState,
        messages: updatedMessages,
        isStreaming: overrides?.isStreaming ?? false,
      });

      const newStreaming = new Map(state.streamingState);
      newStreaming.delete(chatId);

      return {
        chatStates: newChatStates,
        streamingState: newStreaming,
      };
    }),

  clearStreamingState: (chatId) =>
    set((state) => {
      if (!state.streamingState.has(chatId)) return state;
      const next = new Map(state.streamingState);
      next.delete(chatId);
      return { streamingState: next };
    }),

  getStreamingState: (chatId) => get().streamingState.get(chatId),
}));

// Expose chatStore globally for tabStore to access
// This avoids circular dependency issues
if (typeof window !== "undefined") {
  (window as any).__chatStore__ = useChatStore.getState();
  useChatStore.subscribe(() => {
    (window as any).__chatStore__ = useChatStore.getState();
  });
}
