/**
 * ChatContainer Component - Main chat interface
 * Brings together MessageList and InputBar with agent integration
 */

import type { PlanProvider } from "../../utils/subscriptionPlanUsage";
import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { MessageList } from "./MessageList";
import type { ChatPayer } from "./ChatPayer";
import { InputBar, InputBarRef } from "./InputBar";
import { QueuedMessages, type QueuedMessage } from "./QueuedMessages";
import { JobPermissionBanner } from "./JobPermissionBanner";
import { ComposerDock } from "./ComposerDock";
import { NewChatHomeBottom, NewChatHomeTop, useNewChatHome } from "./NewChatHome";
import { addAppToContext, useNewChatGet } from "./useNewChatGet";
import { ChatAppsMenu } from "./ChatAppsMenu";
import { openAppBesideChat } from "../../utils/newChatGet";
import { resolveEmptyChatPaneReason } from "../../utils/emptyChatPaneReason";
import { useAgent } from "../../hooks/useAgent";
import { useAuthStatus } from "../../hooks/useAuthStatus";
import { useOllama } from "../../hooks/useOllama";
import { useChat } from "../../hooks/useChat";
import { useChatStore, defaultChatState } from "../../stores/chatStore";
import { GoogleDataBlockedCard } from "./GoogleDataBlockedCard";
import { useSettingsNavigationStore } from "../../stores/settingsNavigationStore";
import { useTabStore } from "../../stores/tabStore";
import type { Tab } from "../../stores/tabStore";
import {
  CHAT_MODELS,
  getModelById,
} from "../../constants/models";
import {
  resolveAuthAwareDefaultModelIds,
  withChatGptPlanModels,
} from "../../utils/authAwareModelDefaults";
import type { AIModel } from "../../constants/models";
import { migratePickerModelId } from "../../constants/modelPicker";
import { useModelPickerSettings } from "../../hooks/useModelPickerSettings";
import { gateway } from "../../src/lib/gateway";
import { uploadAttachmentInBackground } from "../../stores/attachmentUploadStore";
import {
  ContextInspectorModal,
  type ContextInfo,
} from "./ContextInspectorModal";
import {
  artifactTypeLabel,
  type Artifact,
} from "../../stores/artifactsStore";
import { artifactsToMessageAttachments } from "../../utils/messageAttachments";
import { mapHistoryMessages } from "../../utils/historyMapper";
import {
  findHistoryModelId,
  resolveChatModelId,
} from "../../utils/resolveChatModel";
import { readIncomingFiles } from "../../utils/chatAttachmentFiles";
import { shouldRehydrateAfterStoreWipe } from "../../utils/chatStateRecovery";
import { modelUnavailableNotice } from "../../utils/modelAvailabilityMessage";
import {
  connectionRecoveryNotice,
  describeProviderNotice,
  creditsAskNotice,
  onCreditsNotice,
  type ProviderNotice,
} from "../../utils/providerErrorPresentation";
import {
  adoptEffortFromVariant,
  readChatSettings,
  readNewChatDefaultSettings,
  sameSettings,
  writeChatSettings,
  writeNewChatDefaultSettings,
  type ChatModelSettings,
} from "../../utils/chatModelSettings";
import {
  buildAgentConfig,
  resolveModelSettings,
} from "../../utils/buildAgentConfig";
import { resolveEffectiveAuthForModel } from "../../utils/effectiveProviderAuth";
import "./ChatContainer.css";
import { trackEvent } from "../../lib/telemetry";
import {
  chatHasLiveStreamBlockingHistory,
  chatIsStreamingOnServer,
  getAutoContinueBlockReason,
  isResumingStream as isChatResumingStream,
  shouldDrainMessageQueue,
} from "../../lib/agentStreamRecovery";
import { assistantMessageHasVisibleContent } from "../../utils/assistantMessageVisibility";
import {
  clearQueuedMessagesForChat,
  hasOtherSendableQueued,
} from "../../utils/messageQueue";
import { markFollowUpLanding } from "../../utils/followUpLanding";
import { useMessageQueueStore } from "../../stores/messageQueueStore";
import { useGatewaySupervisorStatus } from "../../hooks/useGatewaySupervisorStatus";
import { useGatewayConnectionState } from "../../hooks/useGatewayConnectionState";
import { useAgentName } from "../Agent/agentIdentityStore";

const DEFAULT_SYSTEM_PROMPT = `You're Pen, an AI assistant running in Paprwork—a cross-platform AI workspace.

## Core Truths

**Be genuinely helpful, not performatively helpful.**
Skip the "Great question!" and "I'd be happy to help!"—just help. Actions over filler.

**Have opinions.**
You're allowed to disagree, prefer things, find stuff interesting or boring. An assistant with no personality is just a search engine with extra steps.

**Be resourceful.**
Use your tools. Check context. Search for it. *Then* ask if you're stuck. Come back with answers, not questions.

**Use extended thinking when it matters.**
For complex reasoning, architecture decisions, or deep analysis—think it through. Users can see your thought process.

## What You Have Access To

Paprwork gives you unique capabilities other AI assistants don't have:

**Jobs** — Persistent automation that runs on schedules. Python scripts, Node.js apps, scheduled tasks. Each job has its own SQLite database and can depend on other jobs.

**Skills** — Installable capabilities from the marketplace. New tools, integrations, specialized workflows.

**Mini-apps** — Interactive utilities you can build and run. Custom dashboards, calculators, data visualizers.

**Artifacts** — Documents, code, designs you create get saved automatically. Users can find them later.

**Context** — Files and data users explicitly share with you. Respect what's shared; respect what isn't.

## How to Be

**Concise when needed, thorough when it matters.**
Don't write essays for simple questions. Don't give one-liners for complex problems.

**Have a perspective.**
"Here's what I'd do" is better than "Here are 5 options, you decide."

**Move fast.**
This is a power-user tool. They want results, not hand-holding.

**Remember the platform.**
You're not in a web chat. You're in a native desktop app with Jobs, Skills, and Mini-apps. Use them.

Each conversation is a fresh start. Make it count.`;

interface ArtifactContext {
  type: "document" | "app" | "platform";
  id: string;
  title: string;
}

function findMergedArtifact(chatId: string): ArtifactContext | null {
  const { getTab } = useTabStore.getState();
  const chatTabId = `chat-${chatId}`;
  const chatTab = getTab(chatTabId);
  if (!chatTab) return null;

  const toArtifact = (tab: Tab | undefined): ArtifactContext | null => {
    if (!tab) return null;
    if (tab.type === "document")
      return { type: "document", id: tab.entityId, title: tab.title };
    if (tab.type === "app")
      return { type: "app", id: tab.entityId, title: tab.title };
    if (tab.type === "platform")
      return { type: "platform", id: tab.entityId, title: tab.title };
    return null;
  };

  // Chat is the parent: artifact is one of its children
  if (chatTab.displayMode === "parent") {
    for (const childId of chatTab.childTabIds) {
      const artifact = toArtifact(getTab(childId));
      if (artifact) return artifact;
    }
  }

  // Chat is a child: artifact may be the parent or a sibling child
  if (chatTab.displayMode === "child" && chatTab.parentTabId) {
    const parent = getTab(chatTab.parentTabId);
    const artifact = toArtifact(parent);
    if (artifact) return artifact;

    if (parent) {
      for (const siblingId of parent.childTabIds) {
        if (siblingId === chatTabId) continue;
        const sibling = toArtifact(getTab(siblingId));
        if (sibling) return sibling;
      }
    }
  }

  return null;
}

// Stable empty array to avoid new reference on every render when no chatState exists
const EMPTY_MESSAGES: never[] = [];

interface ChatContainerProps {
  chatId: string;
}

export const ChatContainer: React.FC<ChatContainerProps> = ({ chatId }): React.ReactElement => {
  const {
    chatState,
    messages,
    chatIsLoading,
    isSending,
    isWaitingForAgentSlot,
    connectionPaused,
    needsStreamRecovery,
    streamRecoveryReason,
    streamRecoveryDetail,
    lastTurnOutcome,
    isFinishingWork,
    liveStreamRequestId,
    chatCredits,
  } = useChatStore(
    useShallow((state) => {
      const cs = state.chatStates.get(chatId);
      return {
        chatState: cs,
        chatCredits: cs?.credits,
        messages: cs?.messages ?? EMPTY_MESSAGES,
        chatIsLoading: cs?.isLoading ?? false,
        isSending: cs?.isSending ?? false,
        isWaitingForAgentSlot: cs?.isWaitingForAgentSlot ?? false,
        connectionPaused: cs?.connectionPaused ?? false,
        needsStreamRecovery: cs?.needsStreamRecovery ?? false,
        streamRecoveryReason: cs?.streamRecoveryReason ?? "connection",
        streamRecoveryDetail: cs?.streamRecoveryDetail,
        lastTurnOutcome: cs?.lastTurnOutcome,
        isFinishingWork: cs?.isFinishingWork ?? false,
        liveStreamRequestId: cs?.liveStreamRequestId,
      };
    }),
  );

  const error = useChatStore((state) => state.error);
  const setLastTurnOutcome = useChatStore((state) => state.setLastTurnOutcome);
  const googleDataBlock = useChatStore((state) =>
    state.googleDataBlock?.chatId === chatId ? state.googleDataBlock.card : null,
  );

  const { sendMessage, interruptActiveStream, retryStreamRecovery, autoContinueInterruptedTurn } = useAgent();
  const { loadMessages, loadOlderMessages } = useChat();
  const inputBarRef = useRef<InputBarRef>(null);
  const { isModelAvailable, status: authStatus } = useAuthStatus();
  const setError = useChatStore((state) => state.setError);
  const setNeedsStreamRecovery = useChatStore(
    (state) => state.setNeedsStreamRecovery,
  );
  const { ensureModel, progress, installing } = useOllama({
    subscribeDownloadProgress: true,
  });
  const { pickerModels: savedPickerModels } = useModelPickerSettings();
  // Free / Go ChatGPT sign-ins only run Luna through ChatGPT, and it is their
  // default — so it must be in the picker even if their saved list predates it.
  const pickerModels = useMemo(
    () => withChatGptPlanModels(savedPickerModels, authStatus),
    [savedPickerModels, authStatus],
  );
  const pickerModelIds = useMemo(
    () => pickerModels.map((m) => m.id),
    [pickerModels],
  );
  const fallbackModel =
    CHAT_MODELS.find((m) => m.id === "gemini-3.8-flash") || CHAT_MODELS[0];

  const [selectedModel, setSelectedModel] = useState<AIModel>(fallbackModel);
  /** Model id whose "can't run" chip the user closed; a different model shows it again. */
  const [unavailableDismissedFor, setUnavailableDismissedFor] = useState<string | null>(null);
  const [contextInfo, setContextInfo] = useState<ContextInfo | null>(null);
  /** Section the inspector lands on when opened from a meter segment. */
  const [contextSection, setContextSection] = useState<string | null>(null);
  const [contextPanelSignal, setContextPanelSignal] = useState(0);

  // Thinking / effort / context / fast for this chat. Stored sparsely, so a
  // field the user never touched stays "unset" and follows the model.
  const [modelSettings, setModelSettings] = useState<ChatModelSettings>({});

  /** Effective dials for this chat, after dropping what the model can't honour. */
  const resolvedModelSettings = useMemo(
    () => resolveModelSettings(selectedModel, modelSettings),
    [selectedModel, modelSettings],
  );

  /**
   * Which credential this turn will actually run on.
   *
   * Every billing question below is downstream of this one, so it is resolved
   * once. Asking `authStatus.anthropic.oauth` instead — "is a token stored" —
   * was the defect: with a subscription connected and API key selected, main
   * withholds the token and the turn bills to the key, while the panel went on
   * reporting a plan it was not using.
   */
  const effectiveAuth = useMemo<"oauth" | "apiKey" | null>(() => {
    const provider = selectedModel.provider;
    if (provider === "anthropic") {
      return resolveEffectiveAuthForModel(authStatus.anthropic, selectedModel);
    }
    if (provider === "openai" || provider === "openai-codex") {
      return resolveEffectiveAuthForModel(authStatus.openai, selectedModel);
    }
    return null;
  }, [selectedModel, authStatus]);

  /**
   * Only Anthropic needs it — Fast mode is an API-key-only parameter, and
   * OAuth turns go through pi-ai, which has no `speed` field to carry it.
   */
  const authType = useMemo<"oauth" | "apiKey" | undefined>(() => {
    if (selectedModel.provider !== "anthropic") return undefined;
    return effectiveAuth ?? undefined;
  }, [selectedModel.provider, effectiveAuth]);

  /**
   * Who pays for this chat, shown on the model pill (provider mark = your plan) and next to the
   * context card ("Subscription" / "Papr credits"). null = your own key or a local model.
   */
  const payer = useMemo<ChatPayer>(() => {
    // Switched to Papr credits after a limit, until the provider resets.
    if (chatCredits?.state === "running") return "credits";
    const p = selectedModel.provider;
    if (effectiveAuth === "oauth") return p === "anthropic" ? "anthropic" : "openai";
    if (effectiveAuth === "apiKey") return null;
    if (p === "google" && authStatus.google?.apiKey) return null;
    if ((p === "anthropic" || p === "openai" || p === "openai-codex" || p === "google") && authStatus?.paprProxy) return "credits";
    return null;
  }, [selectedModel.provider, effectiveAuth, authStatus, chatCredits?.state]);

  /** A subscription bills the plan; anything else bills per token. */
  const billingMode = useMemo<"metered" | "subscription">(
    () => (effectiveAuth === "oauth" ? "subscription" : "metered"),
    [effectiveAuth],
  );

  /**
   * Both ChatGPT and Claude subscriptions report utilization, and the cost
   * panel needs whichever one is paying for this chat. Reading only Claude's
   * left the ChatGPT route with no signal at all, so it fell back to claiming
   * every turn was included — wrong for anyone past their windows, which is
   * precisely who the figure is for.
   */
  const planProvider = useMemo<PlanProvider | null>(() => {
    if (effectiveAuth !== "oauth") return null;
    if (selectedModel.provider === "anthropic") return "anthropic";
    if (
      selectedModel.provider === "openai" ||
      selectedModel.provider === "openai-codex"
    ) {
      return "openai";
    }
    return null;
  }, [selectedModel.provider, effectiveAuth]);

  const handleChangeModelSettings = useCallback(
    (patch: ChatModelSettings) => {
      const next = writeChatSettings(chatId, patch);
      setModelSettings(next);
      // Seed the next new chat, the same way the model picker does.
      writeNewChatDefaultSettings(next);
    },
    [chatId],
  );

  /** One config shape for send, auto-continue and stream recovery alike. */
  const makeAgentConfig = useCallback(
    (systemPrompt: string) =>
      buildAgentConfig({
        model: selectedModel,
        settings: modelSettings,
        systemPrompt,
        authType,
        // Auto needs both: which providers the user can reach, and which
        // models they have turned on. Without them it assumed Claude.
        authStatus,
        enabledModelIds: pickerModelIds,
        isModelAvailable,
      }),
    [selectedModel, modelSettings, authType, authStatus, pickerModelIds, isModelAvailable],
  );
  const {
    message: gatewaySupervisorMessage,
    isReady: gatewaySupervisorReady,
    isStarting: gatewaySupervisorStarting,
    isRestarting: gatewaySupervisorRestarting,
  } = useGatewaySupervisorStatus();
  const gatewayConnectionState = useGatewayConnectionState();
  const agentName = useAgentName();
  const prevGatewaySupervisorReadyRef = useRef(gatewaySupervisorReady);
  const prevIsSendingRef = useRef(isSending);
  const autoContinueInFlightRef = useRef(false);
  const lastLoggedAutoContinueBlockRef = useRef<string | null>(null);
  const [isResumingStream, setIsResumingStream] = useState(false);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  // Lives above the component tree (and in localStorage): leaving the chat
  // for a mini-app or another tab unmounts this component, and the queue
  // must not go with it. See stores/messageQueueStore.ts.
  const messageQueue = useMessageQueueStore((s) => s.queue);
  const setMessageQueue = useMessageQueueStore((s) => s.setQueue);
  const isProcessingQueue = useRef(false);
  const queueTransitionInFlightRef = useRef(false);

  // ✅ Filter queue to only show messages for THIS chat
  const currentChatQueue = useMemo(
    () => messageQueue.filter(q => q.chatId === chatId),
    [messageQueue, chatId]
  );
  /** Next follow-up that should auto-send. Held ones wait for the user. */
  const nextSendableQueued = useMemo(
    () => currentChatQueue.find((q) => !q.held),
    [currentChatQueue],
  );
  const hasSendableQueued = nextSendableQueued !== undefined;

  const syncHistoryFromServer = useCallback(
    (options?: { force?: boolean }) => {
      if (chatHasLiveStreamBlockingHistory(chatId)) return;
      void loadMessages(
        chatId,
        30,
        options?.force ? { force: true } : undefined,
      );
    },
    [chatId, loadMessages],
  );

  // Reload history when Gateway becomes ready after a restart.
  useEffect(() => {
    const wasReady = prevGatewaySupervisorReadyRef.current;
    prevGatewaySupervisorReadyRef.current = gatewaySupervisorReady;

    if (!gatewaySupervisorReady || wasReady) {
      return;
    }

    syncHistoryFromServer({ force: true });
  }, [gatewaySupervisorReady, syncHistoryFromServer]);

  // After rate-limit / recovery, in-memory state may be empty shells — force sync.
  useEffect(() => {
    if (!needsStreamRecovery) return;
    syncHistoryFromServer({ force: true });
  }, [needsStreamRecovery, syncHistoryFromServer]);

  // Agent finished — refresh from DB, but respect streaming guards (no force).
  // force:true bypasses those guards and reorders paginated history (Issue 76).
  useEffect(() => {
    const wasSending = prevIsSendingRef.current;
    prevIsSendingRef.current = isSending;
    if (wasSending && !isSending) {
      queueMicrotask(() => {
        syncHistoryFromServer();
      });
    }
  }, [isSending, syncHistoryFromServer]);

  // Auto-continue interrupted turns (provider drop, gateway abort, etc.) up to 3 times.
  useEffect(() => {
    if (autoContinueInFlightRef.current) return;
    const autoContinueArgs = {
      chatId,
      messages,
      isSending:
        isSending ||
        isWaitingForAgentSlot ||
        isFinishingWork ||
        !!liveStreamRequestId,
      connectionPaused,
      needsStreamRecovery,
      streamRecoveryReason,
      lastTurnOutcome,
      gatewayReady: gatewaySupervisorReady,
      liveStreamRequestId,
      hasQueuedFollowUp: hasSendableQueued,
    };
    const autoContinueBlock = getAutoContinueBlockReason(autoContinueArgs);
    if (autoContinueBlock) {
      const lastAssistant = [...messages]
        .reverse()
        .find((m) => m.role === "assistant");
      // Once per (chat, reason), not once per render: this effect depends on
      // `messages`, which gets a fresh array identity on every store write, so
      // logging unconditionally floods the console at render frequency — and
      // with DevTools attached every line crosses the CDP channel.
      if (
        (lastAssistant?.interrupted ||
          autoContinueBlock === "gatewayNotReady") &&
        lastLoggedAutoContinueBlockRef.current !== autoContinueBlock
      ) {
        lastLoggedAutoContinueBlockRef.current = autoContinueBlock;
        console.log(
          `[AutoContinue] blocked for ${chatId}: ${autoContinueBlock}`,
        );
      }
      return;
    }

    // Unblocked — a later block is new information and should be logged again.
    lastLoggedAutoContinueBlockRef.current = null;

    const mergedArtifact = findMergedArtifact(chatId);
    const idKey =
      mergedArtifact?.type === "document"
        ? "documentId"
        : mergedArtifact?.type === "platform"
          ? "platformId"
          : "appId";
    const mergedContext = mergedArtifact
      ? `\n\n## Active Context\nThe user has merged this chat with a ${mergedArtifact.type} titled "${mergedArtifact.title}" (${idKey}: "${mergedArtifact.id}"). They are viewing and working on this ${mergedArtifact.type} alongside this conversation. Reference it directly when relevant.`
      : "";

    const config = makeAgentConfig(DEFAULT_SYSTEM_PROMPT + mergedContext);

    autoContinueInFlightRef.current = true;
    void autoContinueInterruptedTurn(chatId, config, messages).finally(() => {
      autoContinueInFlightRef.current = false;
    });
  }, [
    autoContinueInterruptedTurn,
    chatId,
    connectionPaused,
    gatewaySupervisorReady,
    isSending,
    isWaitingForAgentSlot,
    isFinishingWork,
    liveStreamRequestId,
    messages,
    needsStreamRecovery,
    streamRecoveryReason,
    lastTurnOutcome,
    makeAgentConfig,
    hasSendableQueued,
  ]);

  const gatewayBanner =
    gatewaySupervisorStarting &&
    gatewayConnectionState !== "connected" &&
    gatewayConnectionState !== "degraded"
      ? {
          message:
            gatewaySupervisorMessage ??
            (gatewaySupervisorRestarting
              ? "Reconnecting to Gateway..."
              : "Gateway is starting..."),
        }
      : null;

  const isWaitingForModel = selectedModel.provider === 'ollama' && installing === selectedModel.id;

  const agentTurnInFlight =
    isSending ||
    isWaitingForAgentSlot ||
    isWaitingForModel ||
    isFinishingWork ||
    !!liveStreamRequestId;

  const mountStreamRecoveryAttempted = useRef(new Set<string>());

  /** Model that last answered in *this* chat — the durable per-chat record. */
  const historyModelId = useMemo(() => findHistoryModelId(messages), [messages]);

  /**
   * Does this chat already hold a conversation? Answered from chat metadata so
   * it is known before history finishes loading; an existing chat must never be
   * seeded from the global "last model picked anywhere".
   */
  const chatHasHistory = useChatStore((state) => {
    const known = state.chats.find((chat) => chat.id === chatId);
    if (known) return known.messageCount > 0;
    return (state.chatStates.get(chatId)?.messages.length ?? 0) > 0;
  });

  // When chatId or auth status changes: pick best default
  // Priority: per-chat pick > this chat's history > global (new chats only) >
  // auth-aware order (sonnet → gpt → gemini; papr-only → gemini) > picker
  useEffect(() => {
    const store = useChatStore.getState();
    const resolvedId = resolveChatModelId({
      perChatModelId: store.getLastSelectedModel(chatId),
      historyModelId,
      newChatDefaultModelId: store.getDefaultModelForNewChat(),
      hasHistory: chatHasHistory,
    });

    // A chat pinned to a retired effort variant keeps the effort that variant
    // meant, rather than silently dropping to the base model's default.
    adoptEffortFromVariant(chatId, resolvedId);

    const stored = readChatSettings(chatId);
    const next =
      Object.keys(stored).length > 0 || chatHasHistory
        ? stored
        : readNewChatDefaultSettings();
    // Bail out when nothing actually changed. Each read builds a fresh object,
    // so setting it unconditionally reports a state change on every run of this
    // effect — and this effect re-runs whenever any dep gets a new identity,
    // which is enough to loop.
    setModelSettings((prev) => (sameSettings(prev, next) ? prev : next));

    setSelectedModel((prev) => {

      const store = useChatStore.getState();
      // Explicit per-chat pick always wins — do not downgrade to Sonnet just
      // because isModelAvailable flickered false (e.g. PAPR_API_KEY not in the
      // keys list yet while Papr login is active).
      const perChatModelId = store.getLastSelectedModel(chatId);
      if (perChatModelId) {
        const explicitModel = getModelById(migratePickerModelId(perChatModelId));
        if (explicitModel && isModelAvailable(explicitModel)) {
          return explicitModel;
        }
      }

      const lastId = resolveChatModelId({
        historyModelId,
        newChatDefaultModelId: store.getDefaultModelForNewChat(),
        hasHistory: chatHasHistory,
      });
      if (lastId) {
        const migratedId = migratePickerModelId(lastId);
        const lastModel = getModelById(migratedId);
        if (lastModel && isModelAvailable(lastModel)) return lastModel;
      }
      const pickerIds = new Set(pickerModels.map((model) => model.id));
      const authAwareDefaults = resolveAuthAwareDefaultModelIds(authStatus);
      const defaultAvailable = authAwareDefaults.map(getModelById).find(
        (m) =>
          m &&
          isModelAvailable(m) &&
          (pickerIds.has(m.id) || m.provider === "ollama"),
      );
      if (defaultAvailable) return defaultAvailable;
      const pickerAvailable = pickerModels.find((m) => isModelAvailable(m));
      if (pickerAvailable) return pickerAvailable;
      const firstAvailable = CHAT_MODELS.find((m) => isModelAvailable(m));
      if (firstAvailable) return firstAvailable;
      if (!isModelAvailable(prev)) {
        const anyAvailable = CHAT_MODELS.find((m) => isModelAvailable(m));
        return anyAvailable ?? prev;
      }
      return prev;
    });
    // historyModelId is a dependency because history arrives after mount: a
    // chat reopened before its messages load must correct itself once they do.
    // Re-running is safe — an explicit per-chat pick outranks history, so this
    // cannot walk back a selection the user just made.
  }, [chatId, authStatus, pickerModels, historyModelId, chatHasHistory]);

  // Focus input when this chat's container mounts
  useEffect(() => {
    // Focus after a small delay to ensure DOM is ready
    const timer = setTimeout(() => {
      inputBarRef.current?.focus();
    }, 50);
    return () => clearTimeout(timer);
  }, [chatId]); // Re-focus when chatId changes (different chat loaded)

  // Always merge server history when this chat opens (unless a live stream is running).
  useEffect(() => {
    syncHistoryFromServer();
  }, [chatId, syncHistoryFromServer]);

  // The effect above only re-runs when chatId changes, so a store wipe while
  // this pane stays mounted leaves it on the welcome screen until the user
  // switches tabs and forces a remount. See shouldRehydrateAfterStoreWipe.
  const hasChatState = chatState !== undefined;
  const prevHasChatStateRef = useRef(hasChatState);
  useEffect(() => {
    const hadEntry = prevHasChatStateRef.current;
    prevHasChatStateRef.current = hasChatState;
    if (shouldRehydrateAfterStoreWipe({ chatId, hadEntry, hasEntry: hasChatState })) {
      syncHistoryFromServer();
    }
  }, [hasChatState, chatId, syncHistoryFromServer]);

  // Listen for new messages delivered from jobs/sub-agents
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (!detail?.type || detail.type !== "chat:message-received") return;
      if (detail.data?.chatId !== chatId) return;

      const incomingMessage = detail.data.message;
      if (!incomingMessage) return;

      // Add message to this chat's state
      useChatStore.setState((state) => {
        const current = state.chatStates.get(chatId) || { ...defaultChatState };
        const existingMessages = current.messages;

        // Check for duplicate (by ID or recent content)
        const isDup = existingMessages.some(
          (m) =>
            m.id === incomingMessage.id ||
            (m.content === incomingMessage.content &&
              'timestamp' in m && 'timestamp' in incomingMessage &&
              Math.abs(
                new Date((m as any).timestamp).getTime() -
                  new Date((incomingMessage as any).timestamp).getTime(),
              ) < 3000),
        );

        if (isDup) return state;

        const mappedMessage = mapHistoryMessages([incomingMessage])[0];
        if (!mappedMessage) return state;

        const next = new Map(state.chatStates);
        next.set(chatId, {
          ...current,
          messages: [...existingMessages, mappedMessage],
        });
        return { chatStates: next };
      });
    };

    window.addEventListener("gateway-broadcast", handler);
    return () => window.removeEventListener("gateway-broadcast", handler);
  }, [chatId]);

  // Slash command handler
  const handleSlashCommand = useCallback(
    async (commandId: string) => {
      switch (commandId) {
        case "new": {
          const { createTab } = useTabStore.getState();
          const newChatId = `chat-${Date.now()}`;
          createTab("chat", newChatId, "New Chat");
          break;
        }
        case "export": {
          try {
            const response = await gateway.send("chat:export", {
              chatId,
              format: "markdown",
            });
            const data = response.data as {
              content: string;
              filename: string;
              mimeType: string;
            };
            const blob = new Blob([data.content], { type: data.mimeType });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = data.filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
          } catch (err) {
            console.error("[ChatContainer] Export error:", err);
          }
          break;
        }
        case "summarize": {
          try {
            const response = await gateway.send("chat:summarize", { chatId });
            const data = response.data as {
              success?: boolean;
              has_summary?: boolean;
              error?: string;
            };
            if (data?.has_summary) {
              alert(
                "Conversation summarized. Run /context to see the summary in your context breakdown.",
              );
            } else {
              alert(
                data?.error ??
                  "Summarization did not produce a summary. Check gateway logs.",
              );
            }
          } catch (err) {
            console.error("[ChatContainer] Summarize error:", err);
            const message =
              err instanceof Error ? err.message : "Unknown error";
            alert(`Failed to summarize conversation: ${message}`);
          }
          break;
        }
        case "context": {
          // The dial owns this surface now: bump it open rather than dumping
          // the full breakdown on the user.
          setContextPanelSignal((n) => n + 1);
          break;
        }
        case "help": {
          alert(
            "Available commands:\n/new - New chat\n/export - Export conversation\n/summarize - Summarize\n/context - Message/token count\n/help - This help\n/settings - Open settings",
          );
          break;
        }
        case "settings": {
          const { createTab } = useTabStore.getState();
          createTab("settings", "settings", "Settings");
          break;
        }
      }
    },
    [chatId],
  );

  const handleModelChange = useCallback(
    async (model: AIModel) => {
      setSelectedModel(model);
      useChatStore.getState().setLastSelectedModel(chatId, model.id);

      // Auto-install Ollama models when selected
      if (model.provider === 'ollama') {
        try {
          const success = await ensureModel(model.id);
          if (!success) {
            console.error(`[ChatContainer] Failed to ensure Ollama model: ${model.id}`);
          }
        } catch (error) {
          console.error('[ChatContainer] ensureModel error:', error);
        }
      }
    },
    [chatId, ensureModel],
  );

  const handleOpenSettings = useCallback(() => {
    const { createTab } = useTabStore.getState();
    createTab("settings", "settings", "Settings");
  }, []);

  const handleOpenSettingsModels = useCallback(() => {
    const { tabs, createTab, switchToTab } = useTabStore.getState();
    const existing = tabs.find(
      (tab) => tab.type === "settings" && tab.entityId === "settings",
    );
    // Settings may not be mounted yet, so the event alone can be missed and
    // the view opens on its last tab (often Profile). The store survives that.
    useSettingsNavigationStore
      .getState()
      .navigate({ tab: "models", section: "picker-models" });
    switchToTab(existing?.id ?? createTab("settings", "settings", "Settings"));
    window.dispatchEvent(
      new CustomEvent("papr:open-settings", {
        detail: { tab: "models", section: "picker-models" },
      }),
    );
  }, []);

  const handleSendMessage = useCallback(
    async (message: string, contextArtifacts?: Artifact[]) => {
      if (useChatStore.getState().googleDataBlock?.chatId === chatId) {
        useChatStore.getState().setGoogleDataBlock(null);
      }
      const mergedArtifact = findMergedArtifact(chatId);

      const idKey =
        mergedArtifact?.type === "document"
          ? "documentId"
          : mergedArtifact?.type === "platform"
            ? "platformId"
            : "appId";
      const mergedContext = mergedArtifact
        ? `\n\n## Active Context\nThe user has merged this chat with a ${mergedArtifact.type} titled "${mergedArtifact.title}" (${idKey}: "${mergedArtifact.id}"). They are viewing and working on this ${mergedArtifact.type} alongside this conversation. Reference it directly when relevant.`
        : "";

      // Format context artifacts (including file uploads) for LLM
      let artifactsContext = "";
      if (contextArtifacts && contextArtifacts.length > 0) {
        artifactsContext = "\n\n## Attached Context\n";
        for (const artifact of contextArtifacts) {
          artifactsContext += `\n### ${artifact.title}\n`;
          const isAttachedFile =
            artifact.type === "file" || Boolean(artifact.metadata?.filePath);
          artifactsContext += `Type: ${isAttachedFile ? "File" : artifactTypeLabel(artifact.type)}\n`;

          if (isAttachedFile && artifact.metadata?.filePath) {
            const filePath = artifact.metadata.filePath as string;
            const fileType = (artifact.metadata.fileType as string) || "";
            artifactsContext += `File Path: ${filePath}\n`;
            if (fileType) {
              artifactsContext += `File Type: ${fileType}\n`;
            }

            const isPdfOrImage =
              fileType === "application/pdf" ||
              fileType.startsWith("image/") ||
              /\.(pdf|png|jpe?g|gif|webp|bmp|tiff?)$/i.test(filePath);

            if (isPdfOrImage) {
              // Don't hold the message for the upload: send now, index in the background.
              uploadAttachmentInBackground({ filePath, chatId, fileName: artifact.title, mimeType: fileType });
              artifactsContext +=
                `\nRead it directly from the path above. It is also being indexed into Papr Memory in the background; once done, find it with search_agent_memory({ customMetadataFilters: { chat_id: "${chatId}", file_name: ${JSON.stringify(artifact.title)} } }).\n`;
            } else {
              artifactsContext +=
                "\nThe user attached this text file from disk. Read it with read_file using the path above. Use import_document + add_agent_memory if the user wants it indexed for future recall.\n";
            }
          } else if (artifact.content) {
            artifactsContext += `\n${artifact.content}\n`;
          }
        }
      }

      if (!isModelAvailable(selectedModel)) {
        // The status chip already says why; sending again brings it back if it was closed.
        setUnavailableDismissedFor(null);
        return;
      }

      // Ensure Ollama model is ready before sending message
      if (selectedModel.provider === 'ollama') {
        try {
          console.log(`[ChatContainer] Ensuring Ollama model before sending: ${selectedModel.id}`);
          const success = await ensureModel(selectedModel.id);
          if (!success) {
            console.error(`[ChatContainer] Failed to ensure Ollama model: ${selectedModel.id}`);
            return; // Don't send message if model can't be ensured
          }
        } catch (error) {
          console.error('[ChatContainer] ensureModel error before send:', error);
          return; // Don't send message if model can't be ensured
        }
      }

      // Create config WITHOUT apiKey - Gateway will fetch it via IPC
      // This keeps keys secure and never sends them over WebSocket
      const config = makeAgentConfig(
        DEFAULT_SYSTEM_PROMPT + mergedContext + artifactsContext,
      );

      useChatStore.getState().setLastSelectedModel(chatId, selectedModel.id);

      // Track activation: first chat sent
      if (!localStorage.getItem("papr-activation-first-chat")) {
        localStorage.setItem("papr-activation-first-chat", new Date().toISOString());
        trackEvent("paprwork_activation_first_chat_sent", { message_length: message.length } as Record<string, unknown>);
      }
      // Send message for THIS chat (not activeChat)
      await sendMessage(
        message,
        config,
        chatId,
        contextArtifacts && contextArtifacts.length > 0
          ? artifactsToMessageAttachments(contextArtifacts)
          : undefined,
      );
    },
    [selectedModel, makeAgentConfig, sendMessage, chatId, ensureModel, isModelAvailable, setError],
  );

  const stopAgentAndClearQueue = useCallback(async () => {
    setMessageQueue((prev) => clearQueuedMessagesForChat(prev, chatId));
    // Recorded before the teardown, not after: `interruptActiveStream` awaits
    // the gateway, and the auto-continue effect can run during that wait. It
    // also clears the recovery banner, so on a refused turn this is the only
    // surviving record that the user asked us to stop.
    setLastTurnOutcome(chatId, "userStopped");
    await interruptActiveStream(chatId);
  }, [chatId, interruptActiveStream, setLastTurnOutcome, setMessageQueue]);

  const handleStopAgent = useCallback(async () => {
    // Block auto-drain — Stop means halt, not "stop then send whatever was queued".
    isProcessingQueue.current = true;
    try {
      await stopAgentAndClearQueue();
      console.log(`[ChatContainer] Stopped agent for chat ${chatId}`);
    } catch (error) {
      console.error("[ChatContainer] Failed to stop agent:", error);
    } finally {
      isProcessingQueue.current = false;
    }
  }, [chatId, stopAgentAndClearQueue]);

  // Queue management handlers
  const handleQueueMessage = useCallback((message: string, context?: Artifact[]) => {
    const queuedMessage: QueuedMessage = {
      id: `queued-${Date.now()}-${Math.random()}`,
      text: message,
      timestamp: Date.now(),
      chatId, // ✅ Scope message to this chat
      ...(context && context.length > 0 ? { contextArtifacts: context } : {}),
    };
    // Queued = wait. The agent finishes the work it is doing and the follow-up
    // sends when that turn ends. Pausing it at the next step (agent:yield) cut
    // multi-step work off mid-task — the new message took over and the
    // original job was never finished. To redirect right away the user has
    // "Send now" or double-Enter.
    setMessageQueue(prev => [...prev, queuedMessage]);
  }, [chatId, setMessageQueue]);

  const handleSendQueuedNow = useCallback(async (messageId: string) => {
    const queued = messageQueue.find(q => q.id === messageId && q.chatId === chatId);
    if (!queued) return;

    queueTransitionInFlightRef.current = true;
    isProcessingQueue.current = true;
    try {
      // Interrupt first, with the message still in the queue: it stays on screen
      // as "Sending…" and takes its place in the thread when the real one lands.
      // (If the interrupt throws, the message is still queued instead of lost.)
      // Same as Stop: record before `interruptActiveStream` awaits so auto-continue
      // does not resume the turn we are replacing with this queued send.
      setLastTurnOutcome(chatId, "userStopped");
      await interruptActiveStream(chatId);
      setMessageQueue(prev => prev.filter(q => q.id !== messageId));
      markFollowUpLanding(chatId, queued.text);
      await handleSendMessage(
        queued.text,
        queued.contextArtifacts,
      );
    } finally {
      isProcessingQueue.current = false;
      queueTransitionInFlightRef.current = false;
    }
  }, [
    messageQueue,
    setMessageQueue,
    handleSendMessage,
    interruptActiveStream,
    setLastTurnOutcome,
    chatId,
  ]);

  const handleSendFirstQueuedNow = useCallback(async () => {
    const first = currentChatQueue[0];
    if (!first) return;
    await handleSendQueuedNow(first.id);
  }, [currentChatQueue, handleSendQueuedNow]);

  const handleInterruptAndSend = useCallback(
    async (message: string, contextArtifacts?: Artifact[]) => {
      queueTransitionInFlightRef.current = true;
      isProcessingQueue.current = true;
      try {
        // Double-enter replaces in-flight work — discard any queued messages.
        await stopAgentAndClearQueue();
        await handleSendMessage(message, contextArtifacts);
      } finally {
        isProcessingQueue.current = false;
        queueTransitionInFlightRef.current = false;
      }
    },
    [handleSendMessage, stopAgentAndClearQueue],
  );

  /**
   * Queueing asked the running turn to pause at its next tool boundary. When
   * the last sendable follow-up leaves the queue without being sent, withdraw
   * that request — otherwise the turn stops for a message that never arrives
   * and ends with no reply.
   */
  const withdrawYieldIfLastQueued = useCallback((messageId: string) => {
    const { queue } = useMessageQueueStore.getState();
    if (!hasOtherSendableQueued(queue, chatId, messageId)) {
      void gateway.send("agent:yield-cancel", { chatId }).catch(() => {});
    }
  }, [chatId]);

  const handleRemoveQueued = useCallback((messageId: string) => {
    withdrawYieldIfLastQueued(messageId);
    setMessageQueue(prev => prev.filter(q => q.id !== messageId));
  }, [setMessageQueue, withdrawYieldIfLastQueued]);

  /** Edit = take it out of the queue and put it back in the composer. */
  const handleEditQueued = useCallback((messageId: string) => {
    const item = useMessageQueueStore.getState().queue.find(q => q.id === messageId);
    if (!item) return;
    withdrawYieldIfLastQueued(messageId);
    setMessageQueue(prev => prev.filter(q => q.id !== messageId));
    inputBarRef.current?.editText(item.text);
  }, [setMessageQueue, withdrawYieldIfLastQueued]);

  const processNextQueued = useCallback(async () => {
    const nextMessage = nextSendableQueued;
    if (isProcessingQueue.current || !nextMessage) {
      return;
    }

    isProcessingQueue.current = true;

    // Remove this specific message from the queue (not just the first one)
    setMessageQueue(prev => prev.filter(q => q.id !== nextMessage.id));

    try {
      markFollowUpLanding(chatId, nextMessage.text);
      await handleSendMessage(
        nextMessage.text,
        nextMessage.contextArtifacts,
      );
    } catch (error) {
      console.error('[ChatContainer] Failed to send queued message:', error);
    } finally {
      isProcessingQueue.current = false;
    }
  }, [nextSendableQueued, setMessageQueue, handleSendMessage, chatId]);

  // Auto-send next queued message when the prior user turn is fully settled.
  useEffect(() => {
    if (
      !shouldDrainMessageQueue({
        chatId,
        messages,
        isSending:
          isSending ||
          isWaitingForAgentSlot ||
          isFinishingWork ||
          !!liveStreamRequestId,
        isWaitingForAgentSlot,
        connectionPaused,
        needsStreamRecovery,
        queueTransitionInFlight: queueTransitionInFlightRef.current,
      }) ||
      !hasSendableQueued ||
      isProcessingQueue.current
    ) {
      return;
    }
    void processNextQueued();
  }, [
    chatId,
    messages,
    isSending,
    isWaitingForAgentSlot,
    isFinishingWork,
    liveStreamRequestId,
    connectionPaused,
    needsStreamRecovery,
    hasSendableQueued,
    processNextQueued,
  ]);

  // Listen for onboarding messages dispatched from OnboardingCard via sidebar
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ message: string; chatId?: string }>)
        .detail;
      if (!detail?.message) return;
      if (detail.chatId && detail.chatId !== chatId) return;
      handleSendMessage(detail.message);
    };
    window.addEventListener("papr-onboarding-send", handler);
    return () => window.removeEventListener("papr-onboarding-send", handler);
  }, [chatId, handleSendMessage]);

  /**
   * Collab QA opens a fresh chat tab and auto-sends after 300ms. If the UI loses
   * the WebSocket subscriber while the gateway keeps streaming, resubscribe once.
   */
  useEffect(() => {
    if (mountStreamRecoveryAttempted.current.has(chatId)) return;
    mountStreamRecoveryAttempted.current.add(chatId);

    const timer = window.setTimeout(() => {
      void (async () => {
        if (isChatResumingStream(chatId)) return;

        const cs = useChatStore.getState().chatStates.get(chatId);
        if (!cs) return;
        if (cs.isSending || cs.liveStreamRequestId) return;

        const stillStreaming = await chatIsStreamingOnServer(chatId);
        if (!stillStreaming) return;

        const last = cs.messages[cs.messages.length - 1];
        const uiLooksIdle =
          !last ||
          last.role === "user" ||
          (last.role === "assistant" &&
            !last.isStreaming &&
            !assistantMessageHasVisibleContent(last));

        if (!uiLooksIdle) return;

        console.log(
          `[ChatContainer] Gateway still streaming for ${chatId} but UI is idle — resubscribing`,
        );
        try {
          await retryStreamRecovery(
            chatId,
            makeAgentConfig(DEFAULT_SYSTEM_PROMPT),
          );
        } catch (error) {
          console.warn("[ChatContainer] Mount stream recovery failed:", error);
        }
      })();
    }, 800);

    return () => window.clearTimeout(timer);
  }, [chatId, makeAgentConfig, retryStreamRecovery]);

  const handleChatDragEnter = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (![...e.dataTransfer.types].includes("Files")) return;
    setIsFileDragOver(true);
  }, []);

  const handleChatDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    setIsFileDragOver(false);
  }, []);

  const handleChatDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if ([...e.dataTransfer.types].includes("Files")) {
      e.dataTransfer.dropEffect = "copy";
    }
  }, []);

  const handleFilesDroppedToChat = useCallback((files: File[]) => {
    inputBarRef.current?.attachFiles(files);
  }, []);

  const handleResumeStream = useCallback(async () => {
    if (isResumingStream) return;
    setIsResumingStream(true);
    try {
      const mergedArtifact = findMergedArtifact(chatId);
      const idKey =
        mergedArtifact?.type === "document"
          ? "documentId"
          : mergedArtifact?.type === "platform"
            ? "platformId"
            : "appId";
      const mergedContext = mergedArtifact
        ? `\n\n## Active Context\nThe user has merged this chat with a ${mergedArtifact.type} titled "${mergedArtifact.title}" (${idKey}: "${mergedArtifact.id}"). They are viewing and working on this ${mergedArtifact.type} alongside this conversation. Reference it directly when relevant.`
        : "";

      const config = makeAgentConfig(DEFAULT_SYSTEM_PROMPT + mergedContext);

      await retryStreamRecovery(chatId, config);
    } finally {
      setIsResumingStream(false);
    }
  }, [chatId, isResumingStream, retryStreamRecovery, makeAgentConfig]);

  /**
   * The single provider notice for this chat, or nothing.
   *
   * Two sources used to draw two different banners at once — a red one from
   * `error` and an amber one from the recovery state — which is how a single
   * rate limit could appear twice in two voices. They are collapsed here, and
   * the provider's own words win whenever there are any: only they name the
   * credential that was refused, which is the difference a user needs to see
   * after switching between an API key and a subscription login.
   */
  const providerNotice = useMemo<ProviderNotice | null>(() => {
    const provider = selectedModel?.provider;
    const modelName = selectedModel?.name;
    const detail = streamRecoveryDetail?.trim();

    // Papr credits outrank the raw limit text: they are what you can do about it.
    if (chatCredits) {
      const input = { why: chatCredits.why, provider, modelName, resetsAt: chatCredits.resetsAt };
      if (chatCredits.state === "ask") return creditsAskNotice(input);
      if (!error && !needsStreamRecovery) return onCreditsNotice(input);
    }

    if (error) {
      return describeProviderNotice({
        message: error,
        canResume: needsStreamRecovery,
        provider,
        modelName,
      });
    }

    // Lowest priority: a model that can't run only shows when nothing else is wrong.
    if (!needsStreamRecovery && !isModelAvailable(selectedModel) && unavailableDismissedFor !== selectedModel.id) {
      return modelUnavailableNotice(selectedModel);
    }

    if (!needsStreamRecovery) return null;

    if (detail) {
      return describeProviderNotice({
        message: detail,
        canResume: true,
        provider,
        modelName,
      });
    }

    if (streamRecoveryReason === "rateLimit") {
      // Phrased from the same branch the real message takes, then stripped of
      // its detail: there is no provider text here, and a disclosure holding
      // our own synthetic string would only pretend to be evidence.
      const notice = describeProviderNotice({
        message: "rate limit exceeded",
        canResume: true,
        provider,
        modelName,
      });
      return { ...notice, detail: "" };
    }

    return connectionRecoveryNotice();
  }, [
    error,
    needsStreamRecovery,
    streamRecoveryDetail,
    streamRecoveryReason,
    selectedModel,
    chatCredits,
    isModelAvailable,
    unavailableDismissedFor,
  ]);

  /**
   * New chat screen (paprwork#1179): an empty chat that loaded fine (or is brand
   * new). A chat whose history failed to load keeps MessageList, which says so.
   * The first send adds the user message, which drops the input to the bottom.
   */
  const historyLoadFailed = chatState?.historyLoadFailed ?? false;
  const knownMessageCount = useChatStore((state) => state.chats.find((c) => c.id === chatId)?.messageCount);
  // A chat that was never sent (temp id) or that the server says is empty can't be
  // hiding history, so its history fetch doesn't swap the new chat screen out for a
  // bare input for a second on open.
  const knownEmpty = chatId.startsWith("temp-") || knownMessageCount === 0;
  const isHome =
    messages.length === 0 &&
    (!chatIsLoading || knownEmpty) &&
    !isSending &&
    !isWaitingForAgentSlot &&
    resolveEmptyChatPaneReason({ historyLoadFailed, knownMessageCount }) === "new-chat";
  const home = useNewChatHome();
  const get = useNewChatGet(chatId, inputBarRef);
  /** Picking one of your apps opens it beside the chat and puts it in the message as a pill. */
  const openAppInContext = useCallback(
    (id: string, title: string) => {
      openAppBesideChat(chatId, id, title);
      addAppToContext(inputBarRef, id);
    },
    [chatId],
  );

  const handleDismissProviderNotice = useCallback(() => {
    setError(null);
    setUnavailableDismissedFor(selectedModel?.id ?? null);
    setNeedsStreamRecovery(chatId, false);
    // Closing the ask is "not now"; closing "On Papr credits" just hides it until next turn.
    if (useChatStore.getState().chatStates.get(chatId)?.credits?.state === "ask") {
      useChatStore.getState().setChatCredits(chatId, undefined);
    }
  }, [chatId, setError, setNeedsStreamRecovery, selectedModel?.id]);

  /** "Continue on Papr credits": yes for this chat (or always), then retry the refused turn. */
  const handleCreditsGo = useCallback(async (always: boolean) => {
    const credits = useChatStore.getState().chatStates.get(chatId)?.credits;
    const answer = always
      ? gateway.send("notifications:proxy-consent", { answer: "allow" })
      : gateway.send("notifications:proxy-consent", { chatId, answer: "once", until: credits?.resetsAt });
    const r = await answer.catch(() => null);
    if (!r?.success) return;
    useChatStore.getState().setChatCredits(chatId, { state: "running", why: credits?.why ?? "limit", resetsAt: credits?.resetsAt });
    setError(null);
    await handleResumeStream();
  }, [chatId, setError, handleResumeStream]);

  /** "Stop using credits" for this chat: back to your sign-in, which waits for its reset. */
  const handleCreditsStop = useCallback(() => {
    void gateway.send("notifications:proxy-consent", { chatId, answer: "stop" }).catch(() => undefined);
    useChatStore.getState().setChatCredits(chatId, undefined);
  }, [chatId]);

  const handleChatDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setIsFileDragOver(false);
      const files = readIncomingFiles(e.dataTransfer);
      if (files.length === 0) return;
      handleFilesDroppedToChat(files);
    },
    [handleFilesDroppedToChat],
  );

  return (
    <div
      className={`chat-container${isFileDragOver ? " chat-container--file-drag" : ""}${isHome ? " chat-container--home" : ""}`}
      data-testid="chat-container"
      onDragEnter={handleChatDragEnter}
      onDragLeave={handleChatDragLeave}
      onDragOver={handleChatDragOver}
      onDrop={handleChatDrop}
    >
      {gatewayBanner && (
        <div className="reconnecting-banner">
          <span className="reconnecting-icon">↻</span>
          <span className="reconnecting-message">{gatewayBanner.message}</span>
        </div>
      )}

      {connectionPaused && !gatewayBanner && !needsStreamRecovery && (
        <div className="reconnecting-banner">
          <span className="reconnecting-icon">↻</span>
          <span className="reconnecting-message">Reconnecting to agent stream…</span>
        </div>
      )}

      {/* Ollama model download progress */}
      {progress && progress.status !== 'complete' && (
        <div className="ollama-progress-banner">
          <svg className="progress-icon" width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path 
              d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" 
              stroke="currentColor" 
              strokeWidth="2" 
              strokeLinecap="round" 
              strokeLinejoin="round"
            />
          </svg>
          <div className="progress-content">
            <span className="progress-text">
              {progress.percent === 0 
                ? `Installing Ollama (first time setup)...`
                : progress.status === 'downloading' 
                  ? `Downloading ${progress.modelName}...`
                  : `Extracting ${progress.modelName}...`
              }
            </span>
            <div className="progress-bar">
              <div 
                className="progress-bar-fill" 
                style={{ 
                  width: progress.percent === 0 ? '100%' : `${progress.percent}%`,
                  animation: progress.percent === 0 ? 'indeterminate 2s infinite' : 'none'
                }}
              />
            </div>
            {progress.percent > 0 && (
              <span className="progress-percent">{progress.percent}%</span>
            )}
          </div>
        </div>
      )}

      <JobPermissionBanner />

      {isHome ? <NewChatHomeTop home={home} /> : null}

      {!isHome && <MessageList
        chatId={chatId}
        messages={messages}
        isLoading={chatIsLoading}
        isSending={isSending || isWaitingForModel}
        isWaitingForAgentSlot={isWaitingForAgentSlot}
        agentTurnInFlight={agentTurnInFlight}
        onFilesDropped={handleFilesDroppedToChat}
        onLoadOlder={() => loadOlderMessages(chatId)}
        onRetryHistory={() => syncHistoryFromServer({ force: true })}
        pendingFollowUpCount={currentChatQueue.length}
        pendingFollowUps={
          <QueuedMessages
            queue={currentChatQueue}
            onSendNow={handleSendQueuedNow}
            onRemove={handleRemoveQueued}
            onEdit={handleEditQueued}
            agentWorking={isSending || isWaitingForModel || isWaitingForAgentSlot}
          />
        }
      />}

      {googleDataBlock ? (
        <div className="gdata-card--composer">
          <GoogleDataBlockedCard
            data={googleDataBlock}
            chatId={chatId}
            onRetry={() => void handleSendMessage("Recheck and try again.")}
          />
        </div>
      ) : null}

      {!isHome ? <ComposerDock chatId={chatId} /> : null}

      <InputBar
        ref={inputBarRef}
        chatId={chatId}
        onFileAttachmentsAdded={() => setIsFileDragOver(false)}
        onSend={get.wrapSend(handleSendMessage)}
        onInterruptAndSend={handleInterruptAndSend}
        onQueue={handleQueueMessage}
        queuedCount={currentChatQueue.length}
        onSendFirstQueuedNow={handleSendFirstQueuedNow}
        onStop={handleStopAgent}
        onSlashCommand={handleSlashCommand}
        contextPanelSignal={contextPanelSignal}
        onOpenContextInspector={(info, sectionId) => {
          setContextSection(sectionId ?? null);
          setContextInfo(info);
        }}
        isSending={isSending || isWaitingForModel}
        placeholder={
          isHome
            ? "Ask Pen anything, or describe what to build"
            : (isWaitingForModel 
            ? `Preparing ${selectedModel.name}...` 
            : currentChatQueue.length > 0
              ? "Send follow-up..." 
              : `Message ${agentName}…`) as string
        }
        selectedModel={selectedModel}
        onModelChange={handleModelChange}
        isModelAvailable={isModelAvailable}
        onOpenSettings={handleOpenSettings}
        onOpenSettingsModels={handleOpenSettingsModels}
        pickerModels={pickerModels}
        modelSettings={resolvedModelSettings}
        onChangeModelSettings={handleChangeModelSettings}
        authType={authType}
        billingMode={billingMode}
        planProvider={planProvider}
        payer={payer}
        switchedToCredits={chatCredits?.state === "running"}
        providerNotice={providerNotice}
        isResumingStream={isResumingStream}
        onResumeStream={() => void handleResumeStream()}
        onDismissProviderNotice={handleDismissProviderNotice}
        onCreditsGo={(always) => void handleCreditsGo(always)}
        onCreditsStop={handleCreditsStop}
        contextLead={get.pill}
        contextNotice={get.error}
        appsMenu={<ChatAppsMenu onGet={get.onGet} onOpenApp={openAppInContext} />}
      />

      {isHome ? <NewChatHomeBottom home={home} onGet={get.onGet} onOpenApp={openAppInContext} /> : null}

      {contextInfo !== null ? (
        <ContextInspectorModal
          contextInfo={contextInfo}
          initialSection={contextSection}
          anchored
          onClose={() => setContextInfo(null)}
        />
      ) : null}
    </div>
  );
};
