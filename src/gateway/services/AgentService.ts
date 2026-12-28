import { markChatDiagnosticsCancelled } from "../../core/utils/performanceDiagnostics.js";
import { measureChatStream } from "./agent/chatPerformanceDiagnostics.js";
import { measureLanguageModel, measureTools } from "./agent/requestPerformanceDiagnostics.js";
/**
 * Agent Service - Main process service for managing AI agents
 *
 * Responsibilities:
 * - Manage parallel chat sessions for concurrent streaming
 * - Handle streaming responses with proper chatId routing
 * - Coordinate with StorageManager for persistence
 * - Generate chat titles
 * - Export chats to ~/Papr/ folder
 */

import { resolvePaprUserDataPath } from "../../core/utils/paprWorkspace.js";
import { v4 as uuidv4 } from "uuid";
import * as path from "path";
import { streamText } from "ai";
import type { LanguageModel, ModelMessage, ToolSet, StepResult } from "ai";
import { ToolRegistry } from "../../core/agents/ToolRegistry.js";
import { HIDDEN_CONTINUE_PREFIX } from "../../core/constants/hiddenContinue.js";
import {
  initializeMemorySearchGate,
  wrapToolsWithMemorySearchFirstGate,
} from "../../core/utils/memorySearchFirstGate.js";
import { resetSearchOutcomes } from "../../core/utils/searchOutcomeFeedback.js";
import { gradeRunSearchOutcomes } from "./agent/gradeSearchOutcomes.js";
import {
  allTools,
  getApiKeysForSanitization,
  legacyToolAliases,
} from "../../core/tools/index.js";
import { resolveCloudAppPrToolAlias } from "../../core/tools/cloudAppPrToolIds.js";
import {
  ACTIVE_PLANS_MESSAGE_PREFIX,
  buildSystemPrompt,
  formatActivePlansContext,
  type ActivePlanContext,
} from "../../core/agents/SystemPrompt.js";
import type {
  StreamChunk,
  TextDeltaPayload,
  ReasoningDeltaPayload,
  ToolCallPayload,
  ToolResultPayload,
  ErrorPayload,
  UiAgentFocusContext,
} from "../../core/types/index.js";
import type {
  AgentConfigInternal,
  OpenAIReasoningEffort,
  Provider,
} from "../../core/types/agents.js";
import { StorageManager, getStorageManager } from "./StorageManager.js";
import { HybridStorageProvider } from "./storage/HybridStorageProvider.js";
import { ChatSessionManager } from "./ChatSessionManager.js";
import { TitleGenerationService } from "./TitleGenerationService.js";
import { getSkillService, type SkillRecord } from "./SkillService.js";
import { ChatExporter } from "./storage/ChatExporter.js";
import type { StoredMessage } from "./storage/IStorageProvider.js";
import { generateFallbackTitle } from "./agent/fallbackTitle.js";
import { getStreamProfiler } from "../../core/utils/streamProfiler.js";
import {
  compactStaleToolResults,
  estimateMessagesTokens,
} from "./agent/compactToolResults.js";
import {
  anthropicModelRequiresAlwaysOnThinking,
  anthropicModelUsesAdaptiveThinking,
} from "../utils/anthropicAdaptiveThinking.js";
import {
  resolveHistoryTokenBudget,
  isContextLengthError,
  DEFAULT_SESSION_CONTEXT_LIMIT,
  resolveEffectiveContextWindow,
  resolveProviderForModel,
  resolveModelContextWindow,
  resolveSummarizeHistoryTokenThreshold,
  shouldForceGeminiResummarize,
} from "./agent/contextBudget.js";
import {
  estimateToolBlockTokens,
  estimateToolTokens,
  toolWirePayload,
} from "./agent/toolSchemaTokens.js";
import { selectTurnToolIds } from "./agent/toolDeferral.js";
import {
  createFindToolsTool,
  createRunDeferredTool,
} from "./agent/deferredToolAccess.js";
import { resolveParallelWidthNudge } from "./agent/parallelWidthNudge.js";
import {
  buildModelMessages,
  extractToolResultText,
} from "./agent/historyFormatter.js";
import {
  computeHistoryTrimBounds,
  trimOldestHistoryTurns,
} from "./agent/midTurnContextTrim.js";
import {
  resolveSubAgentRuntime,
  type SubAgentRuntimeOptions,
} from "../../core/types/subagents.js";
import { filterMemoryBlocksForRuntime } from "./agent/subAgentRuntimeContext.js";
import {
  classifyMemoryBlock,
  getUserMemoryContextService,
  isMemoryContextUserMessage,
  shouldBootstrapUserMemory,
} from "./UserMemoryContextService.js";
import { getPaprUserId } from "../utils/paprUserId.js";
import { getAgentFocusContextService } from "./AgentFocusContextService.js";
import { AGENT_FOCUS_CONTEXT_PREFIX } from "./agent/focusContextFormatter.js";
import {
  createChatStreamChunk,
  type ToolCallEvent,
  type ToolResultEvent,
} from "./agent/streamChunks.js";
import {
  orchestrateModelStream,
  sequenceEndsWithToolWithoutTrailingText,
} from "./agent/streamOrchestrator.js";
import {
  explainPostStreamWrapUp,
  logAgentTurnEnd,
  previewText,
} from "./agent/turnEndDiagnostics.js";
import {
  mergeWrapUpTextIntoState,
  runAiSdkWrapUpContinuation,
  runPiAiWrapUpContinuation,
  shouldRequestWrapUpSummary,
} from "./agent/wrapUpContinuation.js";
import {
  buildNoReplyFallback,
  classifyNoReply,
  needsFinalReplyFallback,
  runWrapUpWithRetry,
  withTextFirstStreamTextOptions,
  WRAP_UP_TEXT_FIRST_RETRY,
  WRAP_UP_TEXT_FIRST_RETRY_PLAN_INCOMPLETE,
  type WrapUpOutcome,
  type WrapUpRetryResult,
} from "./agent/finalReplyGuarantee.js";
import { isUsageLimitError } from "./agent/providerErrorMessage.js";
import {
  MAX_IDENTICAL_FAILED_CALLS,
  trailingFailedRepeat,
} from "./agent/toolRepetitionKey.js";
import { addTurnUsage } from "./agent/turnUsageAccounting.js";
import { yieldOrReleaseLease } from "./agent/agentStreamConcurrency.js";
import {
  createTurnMetrics,
  recordCompactionRun,
  recordCompactionSkipped,
  recordObservedContext,
  recordStep,
  recordToolDeferral,
  recordCatalogExperiment,
  recordToolTrimArm,
  recordAutoRoute,
  recordWidthNudge,
  setToolCallCount,
  finalizeToolTrimHitRate,
  summarizeTurnMetrics,
} from "./agent/turnMetrics.js";
import { AUTO_MODEL_ID, routeTurn, type AutoRoutePick } from "./agent/jevTurnRouter.js";
import { decideExperimentArm } from "../../core/utils/experimentArm.js";
import { experimentRatesFor } from "./experimentSettings.js";
import {
  createJevTrimRegistry,
  JEV_TOOL_TRIM_EXPERIMENT,
} from "./agent/jevToolResultTrim.js";
import {
  beginLiveTurn,
  endLiveTurn,
  readFreshLiveTurn,
  updateLiveTurn,
} from "./agent/liveTurn.js";
import { PROVIDER_QUOTA_EXHAUSTED_ERROR_CODE, RATE_LIMIT_EXHAUSTED_ERROR_CODE } from "../utils/providerRateLimitRetry.js";
import { streamCursorAgentTurn } from "./providers/cursorAgentStream.js";
import {
  createAssistantStoredMessage,
  createErrorStoredMessage,
  createPartialAssistantStoredMessage,
  delegationIdFromTriggerUserMessage,
  hasPersistableAssistantContent,
} from "./agent/messagePersistence.js";
import {
  clearInFlightToolResults,
  recordInFlightToolResult,
} from "./agent/inFlightToolResults.js";
import { getWorkspaceService } from "./WorkspaceService.js";
import type { WorkspaceContextData } from "../../core/agents/SystemPrompt.js";
import { getPaprWorkspacePathsForAgent } from "../../core/utils/paprAgentPaths.js";
import type { TokenUsageForCost } from "./CostCalculation.js";
import { astraTurnMeter } from "./agent/astraTurnMeter.js";
import {
  consumeTurnStart,
  isYieldRequested,
  shouldStopForYield,
  withSteerNote,
} from "./agent/steerYield.js";

type StoredTokenUsage = TokenUsageForCost & { totalTokens: number };

/** Why an isolated agent job finished with no assistant text (for job logs). */
export interface IsolatedJobRunDiagnostics {
  provider: Provider;
  model: string;
  authType?: "oauth" | "apiKey";
  toolCallCount: number;
  orphanToolCount: number;
  streamError?: string;
  thinkingChars: number;
  maxTurns?: number;
}

/** Any tool that names an app, job or repo path also adopts it in the on-device code index (fire-and-forget). */
async function wrapToolsForCodeIndex<T extends Record<string, any>>(tools: T): Promise<T> {
  try {
    const [{ wrapToolsWithIndexOnTouch }, { noteCodeEmbedTouch }, { getPaprRoot }] = await Promise.all([
      import("../../core/tools/codeEmbed/touch.js"),
      import("../../core/tools/codeEmbed/runtime.js"),
      import("../../core/utils/paprRoot.js"),
    ]);
    return wrapToolsWithIndexOnTouch(tools, noteCodeEmbedTouch, () => {
      try { return getPaprRoot(); } catch { return undefined; }
    });
  } catch {
    return tools;
  }
}

export class AgentService {
  private storageManager: StorageManager;
  private sessionManager: ChatSessionManager;
  private titleService: TitleGenerationService | null = null;
  private chatExporter: ChatExporter;
  private toolRegistry: ToolRegistry;
  private userDataPath: string;
  private systemPrompt: string;
  private initialized: boolean = false;
  private keysLoaded: boolean = false;
  private storageMode: "local" | "papr" | "hybrid" = "local";

  private readonly appAutomationToolIds = new Set([
    "create_app",
    "list_apps",
    "create_job",
    "run_job",
    "link_app_data_source",
  ]);

  constructor() {
    this.userDataPath = resolvePaprUserDataPath();

    this.storageManager = getStorageManager();
    this.sessionManager = new ChatSessionManager(this.storageManager);
    this.chatExporter = new ChatExporter();
    this.toolRegistry = new ToolRegistry();
    this.systemPrompt = ""; // Will be built during initialization
  }

  /**
   * Initialize agent service with storage and tools
   * NOTE: Keys are NOT loaded here - they're lazy-loaded on first message
   */
  async initialize(storageConfig: {
    mode: "local" | "papr" | "hybrid";
    userDataPath?: string; // Optional override for testing
    paprApiKey?: string;
    openaiApiKey?: string;
  }): Promise<void> {
    if (this.initialized) return;

    this.storageMode = storageConfig.mode;

    // Use provided userDataPath or default
    if (storageConfig.userDataPath) {
      this.userDataPath = storageConfig.userDataPath;
    }

    console.log("[AgentService] Initializing storage...");
    // Initialize storage (starts in local mode if keys not provided)
    await this.storageManager.initialize({
      mode: storageConfig.mode,
      userDataPath: this.userDataPath,
      paprApiKey: storageConfig.paprApiKey,
    });
    console.log("[AgentService] Storage initialized");

    console.log("[AgentService] Initializing chat exporter...");
    // Initialize chat exporter (creates ~/Papr/ folder)
    await this.chatExporter.initialize();
    console.log("[AgentService] Chat exporter initialized");

    // Initialize title service (no API key needed, handles OAuth/API key routing internally)
    this.titleService = new TitleGenerationService();
    console.log("[AgentService] Title service initialized");

    console.log("[AgentService] Registering tools...");
    for (const tool of allTools) {
      const registryTool = tool as unknown as Parameters<
        ToolRegistry["register"]
      >[0];
      this.toolRegistry.register(registryTool);
    }
    for (const tool of legacyToolAliases) {
      const registryTool = tool as unknown as Parameters<
        ToolRegistry["registerLegacy"]
      >[0];
      this.toolRegistry.registerLegacy(registryTool);
    }

    const { isPlanACloudDbAuthority } =
      await import("./tursoReplica/replicaSchemaPolicy.js");
    if (isPlanACloudDbAuthority()) {
      for (const recoveryToolId of ["papr_db_push", "papr_db_pull"] as const) {
        const recoveryTool = this.toolRegistry.getTool(recoveryToolId);
        if (recoveryTool) {
          this.toolRegistry.unregister(recoveryToolId);
          this.toolRegistry.registerLegacy(recoveryTool);
        }
      }
      console.log(
        "[AgentService] Plan A cloud DB: papr_db_push/pull registered as legacy recovery tools",
      );
    }

    console.log("[AgentService] Tools registered");

    console.log("[AgentService] Building system prompt...");
    // Build compact default prompt.
    // Extended app playbook is injected contextually per request.
    this.systemPrompt = buildSystemPrompt({
      userDataPath: this.userDataPath,
      workspacePath: process.cwd(),
      availableTools: this.toolRegistry.getMainToolIds(),
      customKeys: [], // Will be updated when keys are loaded
      includeExtendedAppPlaybook: false,
    });
    console.log("[AgentService] System prompt built");

    console.log(`✓ AgentService initialized`);
    console.log(`  Storage mode: ${storageConfig.mode}`);
    console.log(`  Tools loaded: ${allTools.length}`);
    console.log(`  System prompt: ${this.systemPrompt.length} characters`);
    this.initialized = true;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  /** Main Pen system prompt — used by Papr Web workspace-chat cloud sessions. */
  getDefaultSystemPrompt(): string {
    if (!this.initialized) {
      throw new Error("AgentService not initialized");
    }
    return this.systemPrompt;
  }

  /**
   * Warm hybrid storage from Papr login (post-connect warmup or first message).
   * Gateway starts in local mode; upgrades once PAPR_API_KEY is confirmed.
   */
  async warmHybridStorageFromPaprKey(): Promise<void> {
    if (this.keysLoaded && this.storageMode === "hybrid") {
      return;
    }

    try {
      const { getPaprApiKey } = await import("../utils/keyResolver.js");
      const paprApiKey = await getPaprApiKey();

      if (paprApiKey) {
        if (this.storageMode !== "hybrid") {
          console.log(
            "[AgentService] PAPR key available - upgrading to hybrid mode",
          );
          await this.storageManager.initialize({
            mode: "hybrid",
            userDataPath: this.userDataPath,
            paprApiKey,
          });
          this.storageMode = "hybrid";
          await this.queueLocalMessagesForPaprSyncAfterHybridUpgrade();
        }
        this.keysLoaded = true;
      } else {
        console.log(
          "[AgentService] No PAPR key yet for active workspace — chat sync deferred (will retry on next message)",
        );
      }

      if (!this.titleService) {
        this.titleService = new TitleGenerationService();
      }

      console.log(
        `[AgentService] Storage warm complete. Storage mode: ${this.storageMode}`,
      );
    } catch (error) {
      console.warn("[AgentService] Storage warm failed:", error);
    }
  }

  /** Messages saved while storage was local-only are not picked up by bulk sync until re-queued. */
  private async queueLocalMessagesForPaprSyncAfterHybridUpgrade(): Promise<void> {
    const provider = this.storageManager.currentProvider;
    if (!(provider instanceof HybridStorageProvider)) {
      return;
    }
    const local = provider.getLocalProvider();
    const queued = local.markLocalMessagesPendingSync();
    if (queued > 0) {
      console.log(
        `[AgentService] Queued ${queued} local-only message(s) for Papr sync`,
      );
    }

    const chatIds = local.listChatIdsWithPendingPaprSync(30);
    if (chatIds.length === 0) {
      return;
    }

    void (async () => {
      for (const chatId of chatIds) {
        try {
          const result = await provider.bulkSyncToPapr(chatId);
          if (result.synced > 0) {
            console.log(
              `[AgentService] Backfilled ${result.synced}/${result.total} message(s) to Papr for chat ${chatId}`,
            );
          }
        } catch (error) {
          console.warn(
            `[AgentService] Papr backfill failed for chat ${chatId}:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
    })();
  }

  /**
   * Lazy-load API keys (only called on first message if warmup did not run)
   */
  private async ensureKeysLoaded(): Promise<void> {
    if (this.keysLoaded) {
      return;
    }
    console.log("[AgentService] Lazy-loading API keys (first message)...");
    await this.warmHybridStorageFromPaprKey();
  }

  // ===== Chat Management =====

  /**
   * Create a new chat (or use existing temp chat)
   */
  async createChat(chatId?: string, title?: string): Promise<string> {
    const finalChatId = chatId || uuidv4(); // Just UUID, no "chat-" prefix (prefix is only for UI tab IDs)
    await this.storageManager.createChat(finalChatId, title || "New Chat");
    return finalChatId;
  }

  /**
   * Generate title for a chat based on first message
   * Uses gpt-5-mini-2025-08-07 for fast, cheap title generation
   */
  async generateChatTitle(
    chatId: string,
    firstMessage: string,
  ): Promise<string> {
    // Ensure keys are loaded (needed for title generation)
    await this.ensureKeysLoaded();

    if (!this.titleService) {
      // No OpenAI key available, use smart fallback
      console.log("[AgentService] No title service available, using fallback");

      const fallback = generateFallbackTitle(firstMessage);
      await this.storageManager.updateChat(chatId, { title: fallback });

      // Broadcast chat list update
      const { broadcast } = await import("../websocket/index.js");
      broadcast({ type: "chat:list-updated" });

      return fallback;
    }

    // Generate with AI (async, non-blocking)
    const title = await this.titleService.generateTitle(firstMessage);
    await this.storageManager.updateChat(chatId, { title });

    console.log(`✓ Generated title for ${chatId}: "${title}"`);

    // Broadcast chat list update
    const { broadcast } = await import("../websocket/index.js");
    broadcast({ type: "chat:list-updated" });

    return title;
  }

  /**
   * Update chat title
   */
  async updateChatTitle(chatId: string, title: string): Promise<void> {
    await this.storageManager.updateChat(chatId, { title });

    // Broadcast chat list update
    const { broadcast } = await import("../websocket/index.js");
    broadcast({ type: "chat:list-updated" });
  }

  /**
   * Update who can read derived memories from this chat.
   */
  async updateChatMemoryScope(
    chatId: string,
    memoryScope: import("./storage/IStorageProvider.js").ChatMemoryScope,
  ): Promise<void> {
    await this.storageManager.updateChat(chatId, { memory_scope: memoryScope });

    const { broadcast } = await import("../websocket/index.js");
    broadcast({ type: "chat:list-updated" });
  }

  private async assistantMessageRowExists(
    chatId: string,
    messageId: string,
  ): Promise<boolean> {
    const messages = await this.storageManager.loadMessages(chatId);
    return messages.some((row) => row.id === messageId);
  }

  /** Last incomplete assistant row, else last assistant (hidden continue). */
  private async findLastResumableAssistantMessageId(
    chatId: string,
  ): Promise<string | undefined> {
    const messages = await this.storageManager.loadMessages(chatId);
    for (let i = messages.length - 1; i >= 0; i--) {
      const row = messages[i];
      if (row.role === "assistant" && row.incomplete) {
        return row.id;
      }
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") {
        return messages[i].id;
      }
    }
    return undefined;
  }

  private async resolveStreamingAssistantMessageId(
    chatId: string,
    userMessage: string,
    options?: { _reuseAssistantMessageId?: string },
  ): Promise<{ messageId: string; checkpointInserted: boolean }> {
    const explicitReuse = options?._reuseAssistantMessageId?.trim();
    if (explicitReuse) {
      const exists = await this.assistantMessageRowExists(
        chatId,
        explicitReuse,
      );
      return { messageId: explicitReuse, checkpointInserted: exists };
    }

    if (userMessage.startsWith(HIDDEN_CONTINUE_PREFIX)) {
      const reused = await this.findLastResumableAssistantMessageId(chatId);
      if (reused) {
        return { messageId: reused, checkpointInserted: true };
      }
    }

    return { messageId: `msg-${uuidv4()}`, checkpointInserted: false };
  }

  // ===== Streaming with Parallel Support =====

  /**
   * Stream agent response with full persistence and parallel support
   * Each chat streams independently with its own session
   *
   * @param config - Must include apiKey (fetched via IPC in WebSocket handler)
   */
  async *streamAgent(...args: Parameters<AgentService["streamAgentInternal"]>): AsyncGenerator<StreamChunk & { chatId: string }> {
    const [chatId, , config] = args;
    yield* measureChatStream(this.streamAgentInternal(...args), {
      chatId, provider: config.provider, model: config.model,
    });
  }

  private async *streamAgentInternal(
    chatId: string,
    userMessage: string,
    config: AgentConfigInternal,
    options?: {
      allowedToolIds?: string[];
      maxSteps?: number;
      /** UI focus: open mini-app tab + optional metadata from renderer */
      focusContext?: UiAgentFocusContext;
      /** Internal: set true when this is an auto-recovery retry of an empty completion. Prevents infinite loops. */
      _isSilentRetry?: boolean;
      /** Internal: skip re-saving the user message (it's already saved from the original turn). */
      _skipSaveUserMessage?: boolean;
      /** Internal: retry after context-length failure + forced summarization. */
      _isContextCompressRetry?: boolean;
      /** Internal: synthetic turn from SubAgentResponseTrigger — skip delegation flush recursion. */
      isSubAgentTrigger?: boolean;
      /** Internal: post-stream wrap-up continuation — prevents infinite wrap-up loops. */
      _isWrapUpContinuation?: boolean;
      /** File/context attachments from the chat UI (persisted on user message). */
      attachments?: import("./storage/IStorageProvider.js").StoredMessageAttachment[];
      /** Reuse an existing assistant row (continue / compress / silent retry). */
      _reuseAssistantMessageId?: string;
      /** Internal: Auto retry on the next provider after an auth refusal. Retries once. */
      _isAuthFallbackRetry?: boolean;
      /**
       * Sub-agent runtime switches. Omitted = full Pen runtime (every switch on).
       * See SubAgentRuntimeOptions.
       */
      runtime?: SubAgentRuntimeOptions;
    },
  ): AsyncGenerator<StreamChunk & { chatId: string }> {
    if (!this.initialized) {
      throw new Error("AgentService not initialized");
    }

    // ⏱️ PERFORMANCE TRACKING
    const perfStart = performance.now();
    const timings: Record<string, number> = {};
    let t = performance.now();

    const delegationFinishFor =
      options?.isSubAgentTrigger === true
        ? delegationIdFromTriggerUserMessage(userMessage)
        : undefined;

    // Lazy-load API keys on first message (no keychain popup on startup!)
    await this.ensureKeysLoaded();
    // Re-bind after storage mode upgrades (local → hybrid) or singleton reset.
    this.storageManager = getStorageManager();
    timings.ensureKeys = performance.now() - t;

    // Gmail/Drive guard runs per tool call (mcpToolAdapter): a model that may
    // train on Google data can't fetch new Gmail/Drive content, but the chat
    // itself is never blocked.
    if (config.provider === "cursor") {
      yield* streamCursorAgentTurn(
        {
          sessionManager: this.sessionManager,
          storageManager: this.storageManager,
        },
        chatId,
        userMessage,
        config,
        options,
      );
      return;
    }

    // Get or create chat session (supports parallel streaming)
    // Note: chatId should already be permanent (created via chat:create before streaming)
    t = performance.now();
    // Auto model routing (Jev). Shadow: every user turn gets a pick recorded
    // in turn_auto_*; applied only when the picker model is `auto`. Must run
    // before getSession because the session is keyed on config.model.
    let autoRoute: AutoRoutePick | null = null;
    const autoRequested = config.model === AUTO_MODEL_ID;
    if (autoRequested && options?.attachments?.length) {
      // Image on the turn → only route to models that can see it.
      const { modelSupportsVision, isVisionEligibleAttachment } = await import(
        "./agent/attachmentVision.js"
      );
      const { visionAwareAllowedModels } = await import("./agent/jevTurnRouter.js");
      const hasImages = options.attachments.some(isVisionEligibleAttachment);
      const narrowed = visionAwareAllowedModels(
        config.provider,
        config.autoAllowedModels,
        hasImages,
        modelSupportsVision,
      );
      if (narrowed !== config.autoAllowedModels) {
        config.autoAllowedModels = [...(narrowed ?? [])];
        if (
          config.autoFallbackModelId &&
          !narrowed?.includes(config.autoFallbackModelId)
        ) {
          delete config.autoFallbackModelId;
        }
      }
    }
    // Papr out of credits: Jev would 429 and the turn runs on the user's own
    // account anyway, so skip routing; Auto falls back to the default below.
    const { isPaprCreditsOut } = await import("../../core/utils/paprQuota.js");
    const skipPaprExtras = isPaprCreditsOut() && !config.usePaprProxy;
    if (skipPaprExtras) {
      console.log(
        `[AgentService] Papr credits out — skipping Jev routing and memory context for ${chatId} (own ${config.provider} account)`,
      );
    }
    if (!options?._isSilentRetry && !options?.isSubAgentTrigger && !skipPaprExtras) {
      autoRoute = await routeTurn(
        config.provider,
        {
          userMessage,
          hasActiveApp: Boolean(options?.focusContext?.activeApp?.appId),
        },
        undefined,
        undefined,
        autoRequested ? config.autoAllowedModels : undefined,
      );
    }
    if (autoRequested) {
      const rung = autoRoute?.rung;
      if (rung) {
        config.model = rung.model as typeof config.model;
        if (rung.effort) config.reasoning = { effort: rung.effort };
        else delete config.reasoning;
      } else if (config.autoFallbackModelId && config.autoFallbackModelId !== AUTO_MODEL_ID) {
        // Jev gave no decision: run the next default the UI says the user can
        // reach, on the provider this turn already resolved credentials for.
        config.model = config.autoFallbackModelId as typeof config.model;
        delete config.reasoning;
      } else {
        const { resolveAutoRung } = await import("./agent/jevTurnRouter.js");
        const fallback = resolveAutoRung(
          config.provider,
          "strong",
          "medium",
          undefined,
          config.autoAllowedModels,
        );
        if (!fallback) {
          throw new Error(
            `Auto has no enabled model to route to for ${config.provider}. Enable one in Settings → Models, or pick a model explicitly.`,
          );
        }
        config.model = fallback.model as typeof config.model;
        if (fallback.effort) config.reasoning = { effort: fallback.effort };
      }
      console.log(
        `[AgentService] Auto → ${config.model}${config.reasoning?.effort ? "/" + config.reasoning.effort : ""} (capability=${autoRoute?.decision.capability ?? "fallback"}, effort=${autoRoute?.decision.effort ?? "-"})`,
      );
    }
    const session = await this.sessionManager.getSession(chatId, config);
    timings.getSession = performance.now() - t;

    // Create abort controller for this stream.
    // Keep a reference so the finally block can check if it's still the "current" controller
    // before clearing — a rapid second stream may have already replaced it.
    const abortController = new AbortController();

    const skipConcurrencyGate =
      options?._isContextCompressRetry === true ||
      options?._isSilentRetry === true ||
      options?._isAuthFallbackRetry === true;
    let concurrencyLease:
      | import("./agent/agentStreamConcurrency.js").AgentStreamConcurrencyLease
      | undefined;
    let concurrencyGate:
      | import("./agent/agentStreamConcurrency.js").AgentStreamConcurrencyGate
      | undefined;
    // Idempotent. Called when `done` goes out as well as from finally: the registry
    // treats `done` as the end of the turn, so a lease still held past it (through
    // export, or a hung await after it) queues this chat's next message behind
    // itself with no timeout.
    const releaseConcurrencyLease = (): void => {
      if (!concurrencyLease || !concurrencyGate) return;
      concurrencyGate.release(concurrencyLease);
      concurrencyLease = undefined;
    };

    // Register ownership before waiting so stop/replacement can abort a queued stream.
    this.sessionManager.setAbortController(chatId, abortController);

    if (!skipConcurrencyGate) {
      const { getAgentStreamConcurrencyGate } =
        await import("./agent/agentStreamConcurrency.js");
      const gate = getAgentStreamConcurrencyGate();
      concurrencyGate = gate;
      try {
        for await (const event of gate.acquireWithEvents(
          chatId,
          abortController.signal,
        )) {
          if (event.type === "queued") {
            yield {
              type: "concurrency-queued",
              chatId,
              payload: {
                pool: event.pool,
                activeCount: event.activeCount,
                maxConcurrent: event.maxConcurrent,
                waitingCount: event.waitingCount,
              },
              timestamp: new Date().toISOString(),
            } as StreamChunk & { chatId: string };
            continue;
          }
          concurrencyLease = event.lease;
          yield* yieldOrReleaseLease(
            {
              type: "concurrency-acquired",
              chatId,
              payload: {
                pool: event.pool,
                activeCount: event.activeCount,
                maxConcurrent: event.maxConcurrent,
                waitingCount: 0,
              },
              timestamp: new Date().toISOString(),
            } as StreamChunk & { chatId: string },
            releaseConcurrencyLease,
          );
        }
      } catch (concurrencyError) {
        const message =
          concurrencyError instanceof Error
            ? concurrencyError.message
            : "Too many concurrent agent sessions";
        console.warn(
          `[AgentService] Concurrency gate rejected stream for ${chatId}: ${message}`,
        );
        this.sessionManager.clearStreamingStateIfOwner(chatId, abortController);
        yield {
          type: "error",
          chatId,
          payload: {
            error: message,
            code: "concurrency_limit",
          },
          timestamp: new Date().toISOString(),
        } as StreamChunk & { chatId: string };
        return;
      }
    }

    // Mark streaming only after a slot is acquired — pi-ai / AI SDK work has not started yet.
    this.sessionManager.setStreaming(chatId, true);

    // A fresh turn clears any stale "pause at next boundary" request so it can
    // never stop the follow-up itself, and learns whether it *is* a follow-up
    // the user sent while the previous turn was working (see steerYield.ts).
    const isInternalRerun =
      options?._isSilentRetry === true ||
      options?._isContextCompressRetry === true ||
      options?._isAuthFallbackRetry === true ||
      options?._isWrapUpContinuation === true;
    const { steerFollowUp } = isInternalRerun
      ? { steerFollowUp: false }
      : consumeTurnStart(chatId, {
          hiddenContinue: userMessage.startsWith(
            HIDDEN_CONTINUE_PREFIX,
          ),
        });
    if (steerFollowUp) {
      console.log(
        `[AgentService] Steered follow-up for ${chatId} — previous turn paused at a tool boundary`,
      );
    }
    clearInFlightToolResults(chatId);

    // Declared out here so the outer `finally` can close the live meter. The
    // turn itself is opened deeper in, once tool context exists.
    let liveTurnToken: number | null = null;

    // Track response state for error recovery
    let assistantText = "";
    let thinkingText = "";
    let toolCalls: ToolCallEvent[] = [];
    let toolResults: ToolResultEvent[] = [];
    let sequence: Array<{ type: "text" | "tool" | "thinking"; data: any }> = [];
    /**
     * The stream ended in transport, not on the model finishing. Suppresses the
     * post-stream wrap-up, whose premise ("tools ran, no closing message") is
     * indistinguishable from this case but whose remedy is wrong for it.
     */
    let providerStreamFailed = false;
    let tokenUsage: StoredTokenUsage | undefined;
    /**
     * Totals from streams of this turn that have already finished. Each stream
     * reports cumulatively from zero, so a continuation's figures have to be added
     * to this rather than replacing what came before. See turnUsageAccounting.ts.
     */
    let committedUsage: StoredTokenUsage | undefined;
    const astraCost = astraTurnMeter(config.model);
    let piAiContextTokens = 0; // For pi-ai: last step's actual context window size
    let cumulativePromptTokens = 0;
    /**
     * Largest step context seen anywhere in this turn. `cumulativePromptTokens`
     * describes the stream currently running and is reset when a second one
     * starts, so it cannot answer "how full did this turn get" — a wrap-up of
     * 11 messages would report 5K for a turn that peaked at 384K and no
     * summarization would ever trigger.
     */
    let peakContextTokens = 0;
    let assistantMessageSaved = false;

    /**
     * Turn measurements, declared out here rather than beside the first step
     * so the `finally` can still write them when a turn is interrupted.
     *
     * `turnStartedAt` is seeded now and re-anchored at the first step, which
     * keeps the duration measuring the same span as before while guaranteeing
     * it is never 0 — a turn that aborts before the first step would otherwise
     * report the whole Unix epoch as its duration.
     */
    const turnMetrics = createTurnMetrics();
    if (autoRoute) {
      recordAutoRoute(turnMetrics, {
        tier: autoRoute.decision.capability,
        rawTier: autoRoute.decision.rawCapability,
        confidence: autoRoute.decision.capabilityConfidence,
        needsTools: autoRoute.decision.needsTools,
        model: autoRoute.rung?.model ?? null,
        effort: autoRoute.rung?.effort ?? null,
        applied: autoRequested,
        jevMs: autoRoute.decision.jevMs,
      });
    }
    let turnStartedAt = Date.now();
    let turnMetricsRecorded = false;
    // Where the turn was when it ended, and why it failed, for
    // paprwork_agent_turn_completed. A 0-step turn used to report nothing.
    let turnStage = "setup";
    let turnError: string | undefined;

    // ── Incremental checkpoint persistence ─────────────────────────────
    // Stable message ID shared with the UI via stream-start. Reused on
    // hidden continue, context compress retry, and silent retry so one turn
    // does not fork into duplicate assistant rows.
    let resolvedAssistantMessage: Awaited<
      ReturnType<AgentService["resolveStreamingAssistantMessageId"]>
    >;
    try {
      resolvedAssistantMessage = await this.resolveStreamingAssistantMessageId(
        chatId,
        userMessage,
        options,
      );
    } catch (error) {
      // Still outside the try whose finally releases the lease.
      releaseConcurrencyLease();
      this.sessionManager.clearStreamingStateIfOwner(chatId, abortController);
      throw error;
    }
    const {
      messageId: assistantMessageId,
      checkpointInserted: checkpointRowExists,
    } = resolvedAssistantMessage;
    getStreamProfiler(chatId)?.mark("gateway.resolveAssistantMessageId");

    // Tell the UI the stable row id before history load / LLM setup so turns are
    // not silent for 30s+ while Papr merge or message formatting runs.
    getStreamProfiler(chatId)?.mark("gateway.streamStart.earlyYield");
    yield* yieldOrReleaseLease(
      {
        type: "stream-start",
        chatId,
        payload: { messageId: assistantMessageId },
        timestamp: new Date().toISOString(),
      } as StreamChunk & { chatId: string },
      releaseConcurrencyLease,
    );

    let checkpointInserted = checkpointRowExists;
    let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
    // Running estimate of checkpoint payload size (text + tool results).
    // Beyond the cap we skip periodic checkpoints: each persist re-serializes
    // the WHOLE message (multi-MB JSON.stringify on the gateway thread every
    // 5s late in a heavy turn). The abort/error/final save still runs once.
    let checkpointBytesEstimate = 0;
    const CHECKPOINT_MAX_BYTES = 5 * 1024 * 1024; // 5MB
    let checkpointCapLogged = false;

    /** Prefer the live singleton — survives Papr API key refresh / storage reset. */
    const resolveStreamStorage = (): StorageManager | null => {
      const live = getStorageManager();
      if (live.isInitialized()) {
        return live;
      }
      if (this.storageManager.isInitialized()) {
        return this.storageManager;
      }
      return null;
    };

    const persistCheckpoint = async (): Promise<void> => {
      if (assistantMessageSaved) return;
      const storage = resolveStreamStorage();
      if (!storage) {
        return;
      }
      if (checkpointBytesEstimate > CHECKPOINT_MAX_BYTES) {
        if (!checkpointCapLogged) {
          checkpointCapLogged = true;
          console.warn(
            `[AgentService] Checkpoint size cap (${CHECKPOINT_MAX_BYTES / 1024 / 1024}MB) ` +
              `reached for ${chatId} — skipping periodic checkpoints. ` +
              `Final/abort save will still persist the full message.`,
          );
        }
        return;
      }
      if (
        !hasPersistableAssistantContent({
          assistantText,
          thinkingText,
          toolCalls,
          sequence,
        })
      ) {
        return;
      }

      const partialMsg = createPartialAssistantStoredMessage({
        chatId,
        model: config.model,
        assistantText,
        thinkingText,
        toolCalls,
        toolResults,
        sequence,
        usage: tokenUsage,
        stableId: assistantMessageId,
      });

      try {
        if (!checkpointInserted) {
          await storage.saveMessage(chatId, partialMsg);
          checkpointInserted = true;
          console.log(
            `[AgentService] 📌 First streaming checkpoint for ${chatId} (${assistantMessageId})`,
          );
        } else {
          await storage.updateMessage(chatId, assistantMessageId, partialMsg);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("database connection is not open")) {
          return;
        }
        console.warn(
          `[AgentService] Checkpoint persist failed for ${chatId}:`,
          err,
        );
      }
    };

    /** Debounced checkpoint — avoids hammering SQLite during rapid tool calls */
    const scheduleCheckpoint = (): void => {
      if (checkpointTimer) clearTimeout(checkpointTimer);
      checkpointTimer = setTimeout(() => {
        void persistCheckpoint();
      }, 5_000); // 5s debounce
    };

    /** Immediate checkpoint (first tool-call) — deferred so SQLite does not block yield/broadcast */
    const immediateCheckpoint = (): void => {
      if (checkpointTimer) clearTimeout(checkpointTimer);
      setImmediate(() => {
        void persistCheckpoint();
      });
    };

    const persistIncompleteAssistant = async (params: {
      asAbort: boolean;
      errorMessage?: string;
    }): Promise<void> => {
      if (assistantMessageSaved) return;
      if (
        !hasPersistableAssistantContent({
          assistantText,
          thinkingText,
          toolCalls,
          sequence,
        })
      ) {
        return;
      }

      // Cancel any pending checkpoint timer — we're about to do a final persist
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }

      try {
        const message = params.asAbort
          ? createPartialAssistantStoredMessage({
              chatId,
              model: config.model,
              assistantText,
              thinkingText,
              toolCalls,
              toolResults,
              sequence,
              usage: tokenUsage,
              stableId: assistantMessageId,
            })
          : createErrorStoredMessage({
              chatId,
              model: config.model,
              assistantText,
              thinkingText,
              toolCalls,
              toolResults,
              errorMessage: params.errorMessage ?? "Unknown error",
              sequence,
              usage: tokenUsage,
              stableId: assistantMessageId,
            });

        const storage = resolveStreamStorage();
        if (!storage) {
          return;
        }

        if (checkpointInserted) {
          // Row already exists from a checkpoint — UPDATE in place
          await storage.updateMessage(chatId, assistantMessageId, message);
        } else {
          await storage.saveMessage(chatId, message);
          checkpointInserted = true;
        }
        assistantMessageSaved = true;
        console.log(
          `[AgentService] Saved ${params.asAbort ? "partial" : "error"} assistant for chat ${chatId}`,
        );
      } catch (saveError) {
        const message =
          saveError instanceof Error ? saveError.message : String(saveError);
        if (message.includes("database connection is not open")) {
          return;
        }
        console.error(
          `[AgentService] Failed to save incomplete assistant for chat ${chatId}:`,
          saveError,
        );
      }
    };

    /**
     * Attach this turn's measurements to whichever assistant row reached disk,
     * then report the same numbers in aggregate.
     *
     * Called from `finally` as well as the happy path. The write used to sit
     * after the final message save, so an abort jumped straight past it into
     * the catch and left a row carrying a billed total and no peak. A missing
     * peak is not a neutral gap: the context meter reads it as "fall back to
     * the billed total", and since usage became a cross-step sum that total is
     * several times the size of any single request — clamped to the window, it
     * pegs the ring at exactly 100% on the longest turns.
     *
     * Idempotent, so whichever caller arrives first wins and the happy path
     * cannot double-write with the `finally`. Best-effort throughout: a failed
     * measurement must not affect the turn it was measuring.
     */
    const recordTurnMetricsOnce = async (
      outcome: "completed" | "interrupted",
    ): Promise<void> => {
      if (turnMetricsRecorded) return;
      turnMetricsRecorded = true;
      try {
        setToolCallCount(turnMetrics, toolCalls.length);
        finalizeToolTrimHitRate(turnMetrics, toolCalls);
        const planProgress = await this.loadPendingPlanState(chatId);
        const summary = summarizeTurnMetrics(turnMetrics, planProgress);
        const durationMs = Date.now() - turnStartedAt;

        // Re-resolved rather than captured: on the interrupted path this runs
        // from `finally`, after `persistIncompleteAssistant` has written the
        // row this annotates.
        const storage = resolveStreamStorage();
        if (assistantMessageSaved && storage?.recordTurnMetrics) {
          const { describeDecisions } = await import("../../core/tools/codeEmbed/searchTrace.js");
          await storage.recordTurnMetrics(
            assistantMessageId,
            { ...summary, localSearchTrace: describeDecisions(turnMetrics, toolCalls) },
            durationMs,
          );
        }
        if (assistantMessageSaved && storage?.recordTurnAttribution) {
          const { billingFor, inferTurnTargets, toolCallText } = await import(
            "./storage/turnAttribution.js"
          );
          const { getPaprRoot } = await import("../../core/utils/paprRoot.js");
          const targets = inferTurnTargets(
            toolCalls.map((call) => toolCallText({ toolName: call.toolName, args: call.args })),
            { paprRoot: getPaprRoot(), resolveGit: true },
          );
          await storage.recordTurnAttribution(assistantMessageId, {
            billing: billingFor(config),
            appId: targets.appId ?? options?.focusContext?.activeApp?.appId ?? null,
            repo: targets.repo,
          });
          // Off the turn path: a few ms on the read worker, never awaited.
          void storage.recordTurnFacts?.(assistantMessageId);
        }

        const { getGatewayTelemetry } = await import("./gatewayTelemetry.js");
        const { TelemetryEvents } = await import(
          "../../core/telemetry/events.js"
        );
        getGatewayTelemetry().trackFireAndForget(
          TelemetryEvents.AGENT_TURN_COMPLETED,
          {
            chat_id: chatId,
            model: config.model,
            provider: config.provider,
            auth_type: config.authType ?? "apiKey",
            steps: summary.steps,
            tool_calls: summary.toolCalls,
            tool_calls_per_step: summary.toolCallsPerStep,
            width_nudges_issued: summary.widthNudgesIssued,
            deferred_tool_count: summary.deferredToolCount,
            deferred_tool_tokens: summary.deferredToolTokens,
            catalog_arm: summary.catalogExperimentArm,
            catalog_positional_tokens: summary.catalogPositionalTokens,
            catalog_injected_tokens: summary.catalogInjectedTokens,
            catalog_jev_ms: summary.catalogJevMs,
            duration_ms: durationMs,
            prompt_tokens: tokenUsage?.promptTokens ?? 0,
            completion_tokens: tokenUsage?.completionTokens ?? 0,
            cache_read_tokens: tokenUsage?.cacheReadTokens,
            cache_write_tokens: tokenUsage?.cacheWriteTokens,
            compaction_runs: summary.compactionRuns,
            compaction_skips: summary.compactionSkips,
            stale_truncated: summary.staleResultsTruncated,
            stale_inline: summary.staleResultsLeftInline,
            recovery_fetches: summary.recoveryFetches,
            redundant_recoveries: summary.redundantRecoveries,
            redundant_recovery_rate: summary.redundantRecoveryRate,
            peak_context_tokens: summary.peakContextTokens,
            estimated_context_tokens: summary.estimatedContextTokens,
            context_budget_tokens: summary.historyTokenBudget,
            context_fill_ratio: summary.contextFillRatio,
            estimator_error_ratio: summary.estimatorErrorRatio,
            plan_count: summary.planCount,
            plan_total_steps: summary.planTotalSteps,
            plan_completed_steps: summary.planCompletedSteps,
            plan_completed: summary.planCompleted,
            interrupted: outcome === "interrupted",
            stage: turnStage,
            papr_credits_out: skipPaprExtras,
            silent_retry: options?._isSilentRetry === true,
            empty_completion: summary.emptyCompletion,
            loop_end_reason: summary.loopEndReason,
            model_finish_reason: summary.modelFinishReason,
            model_response_id: summary.modelResponseId,
            ...(summary.providerError ? { provider_error: summary.providerError } : {}),
            ...(turnError ? { error: turnError } : {}),
          },
        );
      } catch (error) {
        console.warn(
          "[AgentService] Turn metrics recording failed:",
          error instanceof Error ? error.message : error,
        );
      }
    };

    try {
      // 1. Save user message
      turnStage = "save_user_message";
      t = performance.now();
      const userMsg: StoredMessage = {
        id: `msg-${uuidv4()}`,
        chat_id: chatId,
        role: "user",
        content: userMessage,
        timestamp: new Date().toISOString(),
        sync_status: "local",
        ...(options?.attachments && options.attachments.length > 0
          ? { attachments: options.attachments }
          : {}),
      };
      if (!options?._skipSaveUserMessage) {
        await this.storageManager.saveMessage(chatId, userMsg);
      }
      timings.saveUserMessage = performance.now() - t;

      // 2. Load message history for LLM context
      turnStage = "load_history";
      t = performance.now();
      const historyRaw = await this.storageManager.loadMessagesForLLM(chatId);

      console.log(`\n${"=".repeat(100)}`);
      console.log(
        `🔵 STAGE 2.5: MESSAGES RECEIVED FROM STORAGE (Before LLM formatting)`,
      );
      console.log(`${"=".repeat(100)}`);
      console.log(
        `[STAGE 2.5] Received ${historyRaw.length} items from storage`,
      );

      // Check for summary
      const hasSummary = historyRaw.some(
        (item) =>
          typeof item === "object" && item !== null && "__summary" in item,
      );
      console.log(`[STAGE 2.5] Contains __summary object: ${hasSummary}`);

      // Log role distribution
      const roleCount = historyRaw.reduce((acc: any, item: any) => {
        if ("__summary" in item) {
          acc["__summary"] = (acc["__summary"] || 0) + 1;
        } else {
          acc[item.role] = (acc[item.role] || 0) + 1;
        }
        return acc;
      }, {});
      console.log(`[STAGE 2.5] Item distribution:`, roleCount);

      // Log first few items
      console.log(`[STAGE 2.5] First 5 items from storage:`);
      historyRaw.slice(0, 5).forEach((item: any, i: number) => {
        if ("__summary" in item) {
          console.log(`  [${i}] __summary (${item.__summary.length} chars)`);
        } else {
          const content =
            typeof item.content === "string"
              ? item.content
              : JSON.stringify(item.content);
          const timestamp = item.timestamp || item.createdAt || "no-timestamp";
          console.log(
            `  [${i}] ${item.role.padEnd(10)} | ${timestamp.substring(11, 19)} | ${content.substring(0, 50)}...`,
          );
        }
      });

      // Extract summary if present (injected by storage providers)
      let conversationSummary: string | undefined;

      const history = historyRaw.filter((msg) => {
        if (typeof msg === "object" && msg !== null && "__summary" in msg) {
          conversationSummary = (msg as { __summary: string }).__summary;
          console.log(
            `[STAGE 2.5] ✅ Extracted summary (${conversationSummary.length} chars)`,
          );
          return false; // Remove from history
        }
        return true; // Keep in history
      });

      console.log(
        `[STAGE 2.5] After extracting summary: ${history.length} messages`,
      );

      // Log role distribution after summary extraction
      const historyRoleCount = history.reduce((acc: any, m: any) => {
        acc[m.role] = (acc[m.role] || 0) + 1;
        return acc;
      }, {});
      console.log(
        `[STAGE 2.5] Role distribution (no summary):`,
        historyRoleCount,
      );

      // Log last 5 messages that will go to LLM
      console.log(`[STAGE 2.5] Last 5 messages going to LLM:`);
      history.slice(-5).forEach((msg: any, i: number) => {
        const content =
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content);
        const timestamp = msg.timestamp || msg.createdAt || "no-timestamp";
        const actualIdx = history.length - 5 + i;
        console.log(
          `  [${actualIdx}] ${msg.role.padEnd(10)} | ${timestamp.substring(11, 19)} | ${content.substring(0, 50)}...`,
        );
      });
      console.log(`${"=".repeat(100)}\n`);

      timings.loadHistory = performance.now() - t;

      const historyCount = history.length;
      const historySize = JSON.stringify(history).length;
      const estimatedHistoryTokens = Math.ceil(historySize / 4);

      // Proactive summarization — long chats without a summary load ALL messages
      // into context. API-reported tokens after stream often miss this (cache reads,
      // pi-ai paths), so also trigger on message count + estimated history size.
      const historyStats = await this.storageManager.getChatStats(chatId);
      const geminiResummarize = shouldForceGeminiResummarize(
        config.provider,
        estimatedHistoryTokens,
      );
      const needsInitialSummarize =
        !historyStats.has_summary &&
        this.shouldTriggerSummarization({
          messageCount: historyStats.message_count,
          estimatedHistoryTokens,
          provider: config.provider,
        });
      if (needsInitialSummarize || geminiResummarize) {
        console.log(
          `[AgentService] 🔄 Pre-stream summarization for ${chatId} ` +
            `(${historyStats.message_count} msgs, ~${estimatedHistoryTokens} est. history tokens` +
            `${geminiResummarize ? ", Gemini history cap exceeded" : ""})`,
        );
        await this.triggerSummarization(chatId, {
          force: geminiResummarize || historyStats.has_summary,
        });
        const reloadedRaw =
          await this.storageManager.loadMessagesForLLM(chatId);
        conversationSummary = undefined;
        history.length = 0;
        for (const msg of reloadedRaw) {
          if (typeof msg === "object" && msg !== null && "__summary" in msg) {
            conversationSummary = (msg as { __summary: string }).__summary;
            console.log(
              `[AgentService] ✅ Post-summarize summary loaded (${conversationSummary.length} chars)`,
            );
          } else {
            history.push(msg);
          }
        }
        console.log(
          `[AgentService] After pre-stream summarize: ${history.length} recent messages in history`,
        );
      }

      // 3. Gather enabled skills for system prompt context
      turnStage = "load_skills";
      t = performance.now();
      let enabledSkills:
        | Array<{ id: string; name: string; description: string }>
        | undefined;
      try {
        const skillService = getSkillService();
        const allSkills = await skillService.listSkills();
        const active = allSkills.filter((s: SkillRecord) => s.enabled);
        console.log(
          `[AgentService] 📚 Loaded ${active.length} enabled skills for system prompt`,
        );
        if (active.length > 0) {
          enabledSkills = active.map((s: SkillRecord) => ({
            id: s.id,
            name: s.name,
            description: s.description,
          }));
          console.log(
            `[AgentService] Skills sample: ${enabledSkills
              .slice(0, 3)
              .map((s) => s.name)
              .join(", ")}...`,
          );
        }
      } catch (error) {
        console.warn(
          "[AgentService] ⚠️  Skills not initialized yet:",
          (error as Error).message,
        );
        // Skills not initialized yet — proceed without them
      }
      timings.loadSkills = performance.now() - t;

      // 4. Build system prompt and messages
      turnStage = "build_context";
      t = performance.now();
      const systemPrompt =
        config.systemPrompt ||
        (await this.buildContextualSystemPrompt(
          chatId,
          history,
          enabledSkills,
          config.provider,
        ));

      const runtime = resolveSubAgentRuntime(options?.runtime);
      let memoryContextBlocks: string[] = [];
      try {
        const memoryContextService = getUserMemoryContextService();
        memoryContextBlocks =
          (runtime.memoryContext || runtime.wikiContext) && !skipPaprExtras
            ? await memoryContextService.getMemoryContextBlocks(
                chatId,
                userMessage,
                history,
                { mode: "stream" },
              )
            : [];
        memoryContextBlocks = filterMemoryBlocksForRuntime(
          memoryContextBlocks,
          runtime,
        );
        // The catalog experiment record is written when the deferred block is
        // built and consumed here, on the turn that actually injects it.
        recordCatalogExperiment(
          turnMetrics,
          memoryContextService.takeCatalogExperiment(chatId),
        );
      } catch (error) {
        console.warn("[AgentService] Memory bootstrap failed:", error);
      }

      const activePlansContext = await this.loadActivePlansContext(chatId);

      const focusContextMessage =
        await getAgentFocusContextService().buildFocusMessage(
          options?.focusContext,
        );

      const messages = buildModelMessages(
        history,
        userMessage,
        systemPrompt,
        conversationSummary,
        memoryContextBlocks,
        activePlansContext,
        focusContextMessage,
        options?.attachments,
      );

      const { modelSupportsVision, injectAttachmentVisionIntoMessages } =
        await import("./agent/attachmentVision.js");
      if (modelSupportsVision(config.provider, config.model)) {
        const imageCount = await injectAttachmentVisionIntoMessages(messages);
        if (imageCount > 0) {
          console.log(
            `[AgentService] Injected ${imageCount} image(s) as native vision content`,
          );
        }
      }

      const useAnthropicPromptCache =
        runtime.promptCaching &&
        config.provider === "anthropic" &&
        config.authType !== "oauth";
      if (useAnthropicPromptCache) {
        const { applyAnthropicPromptCacheControl } =
          await import("./agent/promptCacheControl.js");
        const cachedMessages = applyAnthropicPromptCacheControl(messages, {
          provider: config.provider,
          authType: config.authType,
        });
        messages.splice(0, messages.length, ...cachedMessages);
        console.log(
          `[AgentService] Anthropic prompt cache breakpoints applied (${messages.length} messages)`,
        );
      }

      timings.buildMessages = performance.now() - t;

      const historyTrimBounds = computeHistoryTrimBounds(messages);

      // DEBUG: Log message structure to debug empty content blocks
      console.log(
        `[AgentService] 🔍 Built ${messages.length} messages for model:`,
      );
      messages.forEach((msg, i) => {
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          const textParts = msg.content.filter((p: any) => p.type === "text");
          const toolCallParts = msg.content.filter(
            (p: any) => p.type === "tool-call",
          );
          console.log(
            `  ${i}. assistant: ${textParts.length} text parts, ${toolCallParts.length} tool-call parts`,
          );
          textParts.forEach((p: any, j: number) => {
            console.log(
              `    text[${j}]: "${p.text.substring(0, 50)}${p.text.length > 50 ? "..." : ""}"`,
            );
          });
        } else if (msg.role === "tool") {
          console.log(
            `  ${i}. tool: ${Array.isArray(msg.content) ? msg.content.length : 0} results`,
          );
        } else {
          const contentPreview =
            typeof msg.content === "string"
              ? msg.content.substring(0, 50)
              : JSON.stringify(msg.content).substring(0, 50);
          console.log(
            `  ${i}. ${msg.role}: "${contentPreview}${contentPreview.length >= 50 ? "..." : ""}"`,
          );
        }
      });

      // Set tool execution context (so tools can access chatId)
      const { setToolContext, getJobToolEnv, collectJobEnvFromProcess } =
        await import("../../core/tools/context.js");
      const priorJobEnv = getJobToolEnv();
      const mergedJobEnv =
        Object.keys(priorJobEnv).length > 0
          ? priorJobEnv
          : collectJobEnvFromProcess();
      // Ambient so tools that recover truncated results can record the fetch
      // against the turn that provoked it. `turnMetrics` itself is declared at
      // the top of the turn so an abort can still record it.
      turnStartedAt = Date.now();
      // Opens the live snapshot the context meter polls. Registered before the
      // first step rather than after it so the panel has an elapsed clock and a
      // 0-step reading immediately — the first step of a long turn can take
      // thirty seconds, and that is exactly the window where a frozen meter
      // reads as broken.
      liveTurnToken = beginLiveTurn(chatId, config.model);
      const focusAppId = options?.focusContext?.activeApp?.appId;
      setToolContext(chatId, {
        turnMetrics,
        userMessage,
        assistantMessageId,
        googleDataRoute: {
          provider: config.provider,
          authType: config.authType,
          usePaprProxy: config.usePaprProxy,
          accessToken: config.authType === "oauth" ? config.apiKey : undefined,
        },
        ...(focusAppId ? { activeAppId: focusAppId } : {}),
        ...(Object.keys(mergedJobEnv).length > 0
          ? { jobEnv: mergedJobEnv }
          : {}),
      });
      const toolTrimArm = decideExperimentArm({
        name: JEV_TOOL_TRIM_EXPERIMENT,
        ...(() => {
          const r = experimentRatesFor(JEV_TOOL_TRIM_EXPERIMENT);
          return { defaultTreatmentRate: r.treatmentRate, defaultControlRate: r.controlRate };
        })(),
      });
      recordToolTrimArm(turnMetrics, toolTrimArm);
      // One registry per turn, shared by the pi tool loop and compactWithMetrics
      // (AI SDK path), so both paths can apply Jev excerpts.
      const jevTrimRegistry = createJevTrimRegistry(toolTrimArm, userMessage);
      const piToolContext = {
        onAstraUsage: astraCost?.pi,
        chatId,
        assistantMessageId,
        turnMetrics,
        shouldYield: () => isYieldRequested(chatId),
        jevTrim: jevTrimRegistry,
        userMessage,
        contextTrimming: runtime.contextTrimming,
        ...(focusAppId ? { activeAppId: focusAppId } : {}),
        ...(Object.keys(mergedJobEnv).length > 0
          ? { jobEnv: mergedJobEnv }
          : {}),
      };

      // Get model from session
      const sessionWithModel = session.agent as unknown as {
        model: LanguageModel;
      };
      const model = measureLanguageModel(sessionWithModel.model, { chatId, provider: config.provider, model: config.model });

      // Prepare provider options for reasoning models
      const providerOptions: {
        openai?: {
          reasoningEffort: OpenAIReasoningEffort;
          forceReasoning?: boolean;
          reasoningSummary: "detailed";
        };
        google?: {
          thinkingConfig: {
            includeThoughts: boolean;
            thinkingBudget?: number;
          };
        };
        ollama?: {
          think: boolean;
          options?: {
            num_ctx?: number; // Context window size (default: 4096)
            seed?: number;
            repeat_penalty?: number;
            top_k?: number;
            min_p?: number;
          };
        };
        anthropic?: {
          thinking?:
            | { type: "adaptive"; display?: "summarized" }
            | { type: "disabled" };
          effort?: "low" | "medium" | "high" | "xhigh" | "max";
          speed?: "fast" | "standard";
        };
      } = {};

      // Responses: the installed SDK needs explicit reasoning capability for Astra 6.3.
      if (config.provider === "openai" && config.reasoning?.effort) {
        const { openAIReasoningOptions } =
          await import("../utils/modelNormalizer.js");
        providerOptions.openai = {
          ...openAIReasoningOptions(
            config.reasoning.effort,
            config.model,
          ),
          reasoningSummary: "detailed", // Enable detailed reasoning summaries for streaming
        };
      }

      // For Google Gemini models with thinking capabilities
      if (config.provider === "google" && config.thinking === false) {
        // Omitting the config lets Gemini apply its own default, which may
        // think anyway — an explicit zero budget is what actually turns it off.
        providerOptions.google = {
          thinkingConfig: { includeThoughts: false, thinkingBudget: 0 },
        };
      } else if (
        config.provider === "google" &&
        config.thinkingBudget !== undefined &&
        config.thinkingBudget > 0
      ) {
        providerOptions.google = {
          thinkingConfig: {
            includeThoughts: true, // Enable thought summaries in stream
            thinkingBudget: config.thinkingBudget, // Token budget for thinking
          },
        };
      }

      // For Z.ai GLM models (OpenAI-compatible API with thinking + reasoning_effort)
      if (config.provider === "zai") {
        const { buildZaiProviderOptions } =
          await import("../utils/zaiModel.js");
        Object.assign(
          providerOptions,
          buildZaiProviderOptions(config.model, config.reasoning),
        );
      }

      // For Groq models (OpenAI-compatible — GPT-OSS supports reasoning_effort)
      if (config.provider === "groq") {
        const { buildGroqProviderOptions } =
          await import("../utils/groqModel.js");
        Object.assign(
          providerOptions,
          buildGroqProviderOptions(config.model, config.reasoning),
        );
      }

      // OpenRouter (via Papr): effort rides openai.reasoningEffort → reasoning_effort,
      // which openrouterModel.ts turns into OpenRouter's unified `reasoning` field.
      if (config.provider === "openrouter") {
        // Thinking off in the picker → "none", which openrouterModel.ts sends as
        // reasoning: { enabled: false } so the model answers without thinking.
        const effort =
          config.thinking === false ? "none" : (config.reasoning?.effort ?? "medium");
        // Web search is OpenRouter's server tool (added in openrouterModel.ts); a
        // runtime with nativeWebSearch: false turns it off through this flag.
        Object.assign(providerOptions, {
          openai: {
            reasoningEffort: effort,
            ...(runtime.nativeWebSearch ? {} : { metadata: { papr_web_search: "off" } }),
          },
        });
      }

      // For Moonshot Kimi K3 (OpenAI-compatible — reasoning_effort=max always)
      if (config.provider === "moonshot") {
        const { buildMoonshotProviderOptions } =
          await import("../utils/moonshotModel.js");
        Object.assign(
          providerOptions,
          buildMoonshotProviderOptions(config.model, config.reasoning),
        );
      }

      // For Anthropic models that self-enable thinking (Fable 5.1, Sonnet 5, Opus 5).
      // Without display:"summarized" they stream empty thinking deltas, so the turn
      // shows nothing after reasoning-start.
      //
      // sendReasoning is deliberately left at its default (true): the SDK replays a
      // thinking block only when it still holds the signature Anthropic issued, and
      // drops unsigned reasoning with a warning rather than sending a block the API
      // would reject. Turning it off would discard the model's own signed reasoning
      // between tool steps for no safety gain.
      //
      // Effort and speed are set here rather than left to the API default so the
      // AI SDK route matches the pi-ai one, which has always passed effort
      // through. Without this the same chat reasons at a different depth
      // depending only on whether the user signed in with a key or with OAuth.
      if (config.provider === "anthropic") {
        const anthropicOptions: NonNullable<typeof providerOptions.anthropic> =
          {};

        // Fable 5.1 and Opus 5.5 reject the disable form outright, so a
        // `thinking: false` carried in from a chat that was on another model
        // must not be forwarded — it fails the request rather than reasoning
        // less. Effort is the depth dial that survives, so it is still sent
        // below; suppressing it as well would leave those chats with no
        // reasoning control at all.
        const thinkingDisabled =
          config.thinking === false &&
          !anthropicModelRequiresAlwaysOnThinking(config.model);

        if (thinkingDisabled) {
          // The user turned reasoning off. `thinkingBudget: 0` cannot express
          // this — Opus 5 and Fable 5.1 default to a 0 budget and still think.
          anthropicOptions.thinking = { type: "disabled" };
        } else if (anthropicModelUsesAdaptiveThinking(config.model)) {
          anthropicOptions.thinking = {
            type: "adaptive",
            display: "summarized",
          };
        }

        // `effort` belongs to the adaptive thinking surface. The budget-thinking
        // models (Sonnet 4.6, Haiku 4.5, Opus 4.6) take a token budget instead
        // and have no effort field, so sending it there would be a parameter the
        // request cannot carry.
        if (
          config.reasoning?.effort &&
          !thinkingDisabled &&
          anthropicModelUsesAdaptiveThinking(config.model)
        ) {
          anthropicOptions.effort = config.reasoning.effort;
        }

        // Fast mode roughly doubles the rate, so it is only ever on when the
        // user asked for it explicitly.
        if (config.speed === "fast") {
          anthropicOptions.speed = "fast";
        }

        if (Object.keys(anthropicOptions).length > 0) {
          providerOptions.anthropic = anthropicOptions;
        }
      }

      // For Ollama models (Qwen, Gemma, etc.) — thinking + adaptive context
      if (config.provider === "ollama") {
        // Adaptive context sizing based on available RAM
        // Smaller context = much faster inference on constrained hardware
        // Web research: 32K causes VRAM overflow; 8-16K gives 40+ tok/s vs 17-25 tok/s
        let totalRamGb = 16; // Safe default
        try {
          const os = await import("node:os");
          totalRamGb = Math.round(os.default.totalmem() / 1024 ** 3);
        } catch {
          // Ignore import errors
        }

        providerOptions.ollama = {
          think: config.thinking !== false,
          options: {
            // Context size: 8K for <16GB, 16K for 16-31GB, 32K for 32GB+
            num_ctx: totalRamGb < 16 ? 8192 : totalRamGb < 32 ? 16384 : 32768,
          },
        };
      }

      // Get registered tools for the model (soft memory-search reminder when Papr configured)
      t = performance.now();
      let hasPaprApiKey = false;
      try {
        const { getApiKey } = await import("../utils/keyResolver.js");
        hasPaprApiKey = !!(await getApiKey("PAPR_API_KEY"));
      } catch {
        hasPaprApiKey = false;
      }
      initializeMemorySearchGate({
        hasPaprApiKey,
        allowedToolIds: options?.allowedToolIds,
      });
      // Searches recorded this turn are graded against the final answer at
      // turn end. Reset here so a previous turn's searches can never be
      // attributed to this turn's answer.
      resetSearchOutcomes(chatId);
      const registryTools = runtime.tools
        ? wrapToolsWithMemorySearchFirstGate(
            await wrapToolsForCodeIndex(
              this.toolRegistry.getToolsForMastra(options?.allowedToolIds),
            ),
          )
        : {};

      // Isolated, user-approved Platform reviews. Never expand a restricted tool list or affect other models.
      if (runtime.tools && !options?.allowedToolIds && process.platform === "darwin" &&
          (config.model === "gpt-6-3-astra" || config.model === "gpt-6.3-astra")) {
        const { studioEnabled, studioTool } = await import("../../core/tools/astraReview.js");
        if (studioEnabled(config.provider, config.model, process.platform, process.env.GATEWAY_MODE)) {
          Object.assign(registryTools, { astra_review: studioTool(abortController.signal) });
        }
      }

      // Which schemas ride in the request. Decided once, here, and never
      // revised mid-turn: the tool block sits in the cached prefix, so one
      // change costs more in cache writes than the whole turn's deferral
      // saves. A tool left out is reached through run_deferred_tool instead.
      // Both routes below (AI SDK and pi-ai) consume `tools`, so this single
      // selection covers API-key and OAuth alike — pi-ai has no native tool
      // search, which is why the selection is ours rather than the provider's.
      const deferral = selectTurnToolIds({
        tools: Object.entries(registryTools).map(([id, tool]) => ({
          id,
          description: String((tool as any)?.description ?? ""),
          tokens: estimateToolTokens(id, tool),
        })),
        // This turn's message only. Feeding whole history in would make almost
        // everything match and defer nothing.
        requestText: userMessage,
        coreToolIds: options?.allowedToolIds
          ? // A sub-agent profile has already narrowed the registry to what it
            // needs, so deferring inside that set would withhold tools the
            // profile deliberately granted. Use the expanded set: `mcp:linear`
            // in the profile becomes the concrete linear__* ids here.
            Object.keys(registryTools)
          : undefined,
      });

      recordToolDeferral(turnMetrics, {
        deferredCount: deferral.deferredToolIds.length,
        savedTokens: deferral.savedTokens,
      });

      const deferredTools: Record<string, any> = {};
      for (const id of deferral.activeToolIds) deferredTools[id] = registryTools[id];
      if (deferral.enabled) {
        const access = {
          listDeferredToolIds: () => deferral.deferredToolIds,
          getTool: (id: string) => {
            const resolved = resolveCloudAppPrToolAlias(id);
            return (
              registryTools[resolved] ??
              registryTools[id] ??
              this.toolRegistry.getTool(id)
            );
          },
        };
        for (const tool of [
          createFindToolsTool(access),
          createRunDeferredTool(access),
        ]) {
          deferredTools[(tool as any).id] = tool;
        }
      }
      const tools = measureTools(deferredTools, {
        chatId,
        provider: config.provider,
        model: config.model,
      });
      timings.getTools = performance.now() - t;

      // Log context size breakdown
      const messagesJson = JSON.stringify(messages);
      const estimatedMessageTokens = Math.ceil(messagesJson.length / 4);
      // The wire payload, not `JSON.stringify(tools)` — that walks Zod's
      // internal `_def` tree the provider never sees and over-stated the block
      // by 2.31x. It is subtracted from the history budget below, so the error
      // was withholding history. See toolSchemaTokens.ts.
      const toolTokens = estimateToolBlockTokens(tools);
      const totalEstimatedTokens = estimatedMessageTokens + toolTokens;

      console.log(`[AgentService] 📊 Context Analysis for ${chatId}:`);
      console.log(
        `  History: ${historyCount} messages, ~${estimatedHistoryTokens} tokens`,
      );
      console.log(
        `  Messages (with system): ${messages.length} messages, ~${estimatedMessageTokens} tokens`,
      );
      console.log(
        `  Tools: ${Object.keys(tools).length} tools, ~${toolTokens} tokens` +
          (deferral.enabled
            ? ` (deferred ${deferral.deferredToolIds.length} tools, ~${deferral.savedTokens} tokens withheld)`
            : ""),
      );
      console.log(`  Total context: ~${totalEstimatedTokens} tokens`);
      const modelContextWindow = resolveModelContextWindow(
        config.provider,
        config.model,
      );
      const { devOutputCap } = await import("./providers/devOutputCap.js");
      const devCap = devOutputCap();
      const effectiveMaxTokens = devCap ?? config.maxTokens ?? 16000;
      if (devCap) console.warn(`[AgentService] Dev output cap on: ${devCap} tokens per step`);
      // The capped resolver, not the raw arithmetic: correcting the tool-block
      // measurement widens this budget (123,523 -> 173,474 at a 400K cap), and
      // handing a live turn more history than has been validated is a
      // cost-and-quality change that belongs in its own evaluation.
      const historyTokenBudget = resolveHistoryTokenBudget({
        provider: config.provider,
        modelId: config.model,
        toolTokenEstimate: toolTokens,
        maxOutputTokens: effectiveMaxTokens,
        contextLimit: config.contextLimit,
      });
      console.log(
        `  Model context window: ${modelContextWindow}` +
          (config.contextLimit ? ` (user cap: ${config.contextLimit})` : "") +
          `, history budget: ~${historyTokenBudget} tokens`,
      );
      console.log(
        `  Config: maxTokens=${config.maxTokens || "NOT SET"}, maxSteps=${options?.maxSteps || 100}`,
      );

      // Whether compaction ran or the pressure gate declined is the measurement
      // that makes a change to the truncation policy visible, so both are counted.
      const compactWithMetrics = (msgs: unknown[]): void => {
        if (!runtime.contextTrimming) return;
        const stats = compactStaleToolResults(msgs, {
          historyTokenBudget,
          jevTrim: jevTrimRegistry,
          turnMetrics,
        });
        if (stats.skipped) {
          recordCompactionSkipped(turnMetrics);
        } else {
          recordCompactionRun(turnMetrics, stats);
        }
      };

      // Pre-flight trim: use model-aware cap (not global 300K) so Groq/Ollama don't overflow.
      // The same budget gates compaction, which does nothing until the context is under pressure.
      compactWithMetrics(messages);
      const preFlightTrim = runtime.contextTrimming
        ? trimOldestHistoryTurns(messages, {
            ...historyTrimBounds,
            maxTokens: historyTokenBudget,
          })
        : { trimmed: false as const, removedTurns: 0, tokensBefore: 0, tokensAfter: 0 };
      if (preFlightTrim.trimmed) {
        const postTrimEstimate = estimateMessagesTokens(messages) + toolTokens;
        console.log(
          `[AgentService] Pre-flight context trim (${config.model}): ` +
            `removed ${preFlightTrim.removedTurns} turn(s), ` +
            `~${Math.round(preFlightTrim.tokensBefore / 1000)}K → ~${Math.round(preFlightTrim.tokensAfter / 1000)}K message tokens ` +
            `(total est. ~${Math.round(postTrimEstimate / 1000)}K / ${Math.round(modelContextWindow / 1000)}K window)`,
        );
      }
      console.log(`[AgentService] ⏱️ Setup Timing:`);
      console.log(`  Ensure keys: ${timings.ensureKeys.toFixed(2)}ms`);
      console.log(`  Get session: ${timings.getSession.toFixed(2)}ms`);
      console.log(`  Save user msg: ${timings.saveUserMessage.toFixed(2)}ms`);
      console.log(`  Load history: ${timings.loadHistory.toFixed(2)}ms`);
      console.log(`  Load skills: ${timings.loadSkills.toFixed(2)}ms`);
      console.log(`  Build messages: ${timings.buildMessages.toFixed(2)}ms`);
      console.log(`  Get tools: ${timings.getTools.toFixed(2)}ms`);
      console.log(
        `  Total setup: ${(performance.now() - perfStart).toFixed(2)}ms`,
      );
      getStreamProfiler(chatId)?.mark("gateway.setup.complete");

      // Stream from AI SDK directly with abort signal and tools
      t = performance.now();

      console.log(`[AgentService] Setting maxTokens: ${effectiveMaxTokens}`);

      let cumulativeSteps = 0;
      /** Bounded by MAX_WIDTH_NUDGES_PER_TURN; recorded so the effect is measurable. */
      let widthNudgesIssued = 0;
      cumulativePromptTokens = 0; // Track actual token usage for adaptive truncation

      // Native provider search tools (OpenAI web_search, Gemini google_search) target
      // direct provider APIs — they break when the model routes through Papr proxy.
      const nativeSearchTools =
        config.usePaprProxy || !runtime.nativeWebSearch
          ? {}
          : await this.buildNativeSearchTools(config.provider);
      if (config.usePaprProxy) {
        console.log(
          `[AgentService] Skipping native provider search tools — using Papr AI proxy for ${config.provider}`,
        );
      }

      const streamTextOptions: any = {
        model,
        messages,
        tools: {
          ...(tools as unknown as ToolSet),
          ...nativeSearchTools, // Merge native search tools
        },
        // `ai` v6 renamed this from maxTokens. Passing the old name is not an error —
        // it is dropped as an unknown key with no warning, and @ai-sdk/anthropic then
        // substitutes its own 4096 default, silently truncating every reply.
        maxOutputTokens: effectiveMaxTokens,
        // Allow up to maxSteps tool roundtrips before stopping.
        // Hard limit at maxSteps (default 100), but we force stop at 95 to give
        // the model a chance to respond gracefully before hitting the limit.
        // Warnings start at 90 steps via prepareStep.
        stopWhen: (stopOptions: any) => {
          const stepCount = stopOptions.steps.length;
          const maxSteps = options?.maxSteps ?? 100;
          const FORCE_STOP = 95;

          // User sent a follow-up: finish this step (tool results kept) and
          // hand the floor back so their message runs next.
          if (shouldStopForYield(chatId, stepCount)) {
            console.log(
              `[TurnEnd:ai-sdk] ${JSON.stringify({
                ts: new Date().toISOString(),
                chatId,
                trigger: "yielded_to_user",
                stepCount,
              })}`,
            );
            return true;
          }

          // Pen asked the person something (ask_user): end the turn and wait for the answer.
          const last = stopOptions.steps[stepCount - 1];
          if (last?.toolCalls?.some((c: any) => c?.toolName === "ask_user")) {
            return true;
          }

          // Same call failing back to back with nothing changed: the model is
          // not reading the error. End the turn; the wrap-up writes the reply.
          const repeat = trailingFailedRepeat(stopOptions.steps);
          if (repeat.count >= MAX_IDENTICAL_FAILED_CALLS) {
            console.warn(
              `[TurnEnd:ai-sdk] ${JSON.stringify({
                ts: new Date().toISOString(),
                chatId,
                trigger: "repeated_failed_tool_call",
                toolName: repeat.toolName,
                repeats: repeat.count,
                stepCount,
              })}`,
            );
            return true;
          }

          if (stepCount >= FORCE_STOP) {
            console.warn(
              `[AgentService] 🛑 Force stopping at step ${stepCount} (threshold: ${FORCE_STOP}/${maxSteps})`,
            );
            console.warn(
              `[TurnEnd:ai-sdk] ${JSON.stringify({
                ts: new Date().toISOString(),
                chatId,
                trigger: "step_force_stop",
                stepCount,
                maxSteps,
              })}`,
            );
            return true;
          }

          return stepCount >= maxSteps;
        },
        // ⚡ NO TIMEOUT - Allow agents to work as long as needed
        // Protection mechanisms:
        // 1. Step limit prevents infinite loops
        // 2. trimOldestHistoryTurns drops oldest stored history at model-aware mid-turn cap
        // 3. Proactive Papr summarization before/after turns
        // 4. User can abort via UI (abortController)
        abortSignal: abortController.signal,
        ...(config.provider === "groq" ||
        config.provider === "moonshot" ||
        config.provider === "openrouter"
          ? { includeRawChunks: true }
          : {}),
        ...(providerOptions.openai ||
        providerOptions.google ||
        providerOptions.ollama ||
        providerOptions.anthropic ||
        config.provider === "zai" ||
        config.provider === "groq" ||
        config.provider === "moonshot" ||
        config.provider === "openrouter"
          ? { providerOptions }
          : {}),
        // Before each tool step: drop oldest stored history if mid-turn context exceeds model budget.
        prepareStep: async (stepOptions: {
          messages: any[];
          stepNumber: number;
          steps: Array<{
            usage?: { promptTokens?: number; completionTokens?: number };
            toolCalls?: unknown[];
          }>;
        }) => {
          const stepMessageTokens = estimateMessagesTokens(
            stepOptions.messages,
          );
          const totalPromptTokens =
            cumulativePromptTokens > 0
              ? cumulativePromptTokens
              : stepMessageTokens + toolTokens;
          recordStep(turnMetrics, {
            estimatedTokens: stepMessageTokens + toolTokens,
            historyTokenBudget,
          });
          console.log(
            `[prepareStep] Step ${stepOptions.stepNumber}: ${Math.round(totalPromptTokens / 1000)}K tokens, ` +
              `${stepOptions.messages.length} messages`,
          );

          // Check if approaching step limit and warn the model
          const maxSteps = options?.maxSteps ?? 100;
          const STEP_WARNING_THRESHOLD = 90;
          const stepNumber = stepOptions.stepNumber || 0;

          if (stepNumber >= STEP_WARNING_THRESHOLD) {
            console.warn(
              `[prepareStep] ⚠️ Step ${stepNumber}/${maxSteps}: Approaching step limit.`,
            );
            const warningMessage = {
              role: "user",
              content: `[SYSTEM NOTE: You've made ${stepNumber} tool calls out of ${maxSteps} maximum. Please complete your current task and provide a final response soon. Avoid unnecessary tool calls.]`,
            };
            const msgs = [...stepOptions.messages, warningMessage];
            compactWithMetrics(msgs);
            if (runtime.contextTrimming) {
              trimOldestHistoryTurns(msgs, {
                ...historyTrimBounds,
                maxTokens: historyTokenBudget,
              });
            }
            return { messages: msgs };
          }

          let msgs = [...stepOptions.messages];
          compactWithMetrics(msgs);
          if (runtime.contextTrimming) {
            trimOldestHistoryTurns(msgs, {
              ...historyTrimBounds,
              maxTokens: historyTokenBudget,
            });
          }
          if (steerFollowUp) {
            msgs = withSteerNote(msgs as any) as typeof msgs;
          }

          // A step is the billed unit — it re-sends the whole prefix — so a
          // turn that calls one tool per step pays N times for work that could
          // have gone out in one request. Appended after trimming so it cannot
          // be trimmed away, and before cache control so the breakpoint lands
          // on the real final message.
          const widthNudge = resolveParallelWidthNudge({
            stepNumber: stepOptions.stepNumber ?? 0,
            lastStepToolCalls:
              stepOptions.steps?.[stepOptions.steps.length - 1]?.toolCalls
                ?.length ?? 0,
            nudgesUsed: widthNudgesIssued,
            maxSteps,
          });
          if (widthNudge) {
            widthNudgesIssued += 1;
            recordWidthNudge(turnMetrics);
            msgs.push({ role: "user", content: widthNudge.text });
          }

          if (useAnthropicPromptCache) {
            const { applyAnthropicPromptCacheControl } =
              await import("./agent/promptCacheControl.js");
            const cached = applyAnthropicPromptCacheControl(msgs, {
              provider: config.provider,
              authType: config.authType,
            });
            msgs.splice(0, msgs.length, ...cached);
          }

          return { messages: msgs };
        },

        onStepFinish: async (step: StepResult<any>) => {
          cumulativeSteps++;
          // AI SDK route: the pi-ai loop records its own finish reason (recordLoopEnd).
          if (step.finishReason) turnMetrics.modelFinishReason = String(step.finishReason);
          // Published before the usage guard below: a provider that reports no
          // usage still ran a step, and the step count is the one number the
          // meter can always honestly show.
          updateLiveTurn(chatId, {
            steps: cumulativeSteps,
            toolCalls: toolCalls.length,
          });

          // Debug: log the actual step structure to see what we're getting
          if (!step.usage || step.usage.inputTokens === undefined) {
            console.log(
              `[AgentService] 📈 Step ${cumulativeSteps} - NO USAGE DATA`,
              "Available fields:",
              Object.keys(step),
            );
            return;
          }

          astraCost?.sdk(step.usage);
          const { inputTokens, outputTokens } = step.usage;

          // Update token tracking for next prepareStep. Whether inputTokens
          // already contains the cached portion is the provider's choice, not
          // ours to assume — see resolveStepContextTokens.
          cumulativePromptTokens = inputTokens;

          if (useAnthropicPromptCache) {
            const { extractCacheUsageFromStep } =
              await import("./agent/promptCacheControl.js");
            const { resolveStepContextTokens } =
              await import("./agent/stepContextTokens.js");
            const cache = extractCacheUsageFromStep(step);
            cumulativePromptTokens = resolveStepContextTokens({
              inputTokens,
              cacheReadTokens: cache.cacheReadTokens,
              cacheWriteTokens: cache.cacheWriteTokens,
            });
            if (cache.cacheReadTokens > 0 || cache.cacheWriteTokens > 0) {
              console.log(
                `[AgentService] 💾 Anthropic cache — read: ${cache.cacheReadTokens}, write: ${cache.cacheWriteTokens} tokens`,
              );
            }
          }

          peakContextTokens = Math.max(
            peakContextTokens,
            cumulativePromptTokens,
          );
          // The same figure the summarization decision uses. Recording it here
          // is what makes `turn_peak_context_tokens` the billed prompt rather
          // than the chars/4 estimate, which runs ~1.9× low on real turns.
          recordObservedContext(turnMetrics, cumulativePromptTokens);

          // Same numbers, published where a mid-turn read can see them. This
          // is the only write path for the live meter; everything else about
          // the turn is persisted once, at the end.
          updateLiveTurn(chatId, {
            steps: cumulativeSteps,
            toolCalls: toolCalls.length,
            peakContextTokens,
            billedPromptTokens: cumulativePromptTokens,
            billedCompletionTokens: outputTokens ?? 0,
          });

          console.log(
            `[AgentService] 📈 Step ${cumulativeSteps} - input: ${inputTokens} tokens, output: ${outputTokens} tokens (full context: ${cumulativePromptTokens})`,
          );
        },
      };

      // Choose streaming method based on provider and auth
      // OAuth → pi-ai (ChatGPT/Claude subscription). API key only → AI SDK/Mastra
      let fullStream: AsyncIterable<unknown>;
      let aiSdkStreamResult: Awaited<ReturnType<typeof streamText>> | undefined;
      let piWrapUpContext: { messages: unknown[] } | undefined;
      let piRefreshAuth: ((rejected?: string) => Promise<string | null>) | undefined;
      let piWrapUpDeps:
        | {
            streamSimple: (
              model: unknown,
              context: unknown,
              options: unknown,
            ) => AsyncIterable<unknown>;
            finalModel: unknown;
            streamOpts: Record<string, unknown>;
            /** Reasoning turned down, for a wrap-up retry that must produce text. */
            textFirstStreamOpts?: Record<string, unknown>;
          }
        | undefined;

      // Check if model is actually supported by pi-ai before using OAuth route
      const { isOpenAICodexModel } =
        await import("../utils/modelNormalizer.js");
      const modelSupportsPiAi =
        config.provider === "openai" || config.provider === "openai-codex"
          ? isOpenAICodexModel(config.model)
          : true; // Anthropic models always support pi-ai

      const usePiAiOpenAI =
        (config.provider === "openai" || config.provider === "openai-codex") &&
        config.authType === "oauth" &&
        modelSupportsPiAi; // Only use pi-ai if model is supported
      const usePiAiAnthropic =
        config.provider === "anthropic" && config.authType === "oauth";
      const usePiAi = usePiAiOpenAI || usePiAiAnthropic;

      console.log(
        `[AgentService] Routing decision: provider=${config.provider} authType=${config.authType} ` +
          `modelSupportsPiAi=${modelSupportsPiAi} usePiAiOpenAI=${usePiAiOpenAI} usePiAiAnthropic=${usePiAiAnthropic} usePiAi=${usePiAi}`,
      );

      if (usePiAi) {
        // Use pi-ai for OpenAI (ChatGPT OAuth) and Anthropic (Claude OAuth)
        const useCodex = usePiAiOpenAI;
        console.log(
          `[AgentService] 🔧 Using pi-ai ${useCodex ? "OpenAI Codex" : "Anthropic"} provider`,
        );
        const { getModel, streamSimple } = await import("@mariozechner/pi-ai");
        const { buildPiContext } = await import("./providers/piAiHelpers.js");
        const { createPiCodexStreamWithToolLoop } =
          await import("./providers/PiCodexStreamWithToolLoop.js");

        const piProvider = useCodex ? "openai-codex" : "anthropic";
        // For openai provider with OAuth, map model to pi-ai format (gpt-5.4-low -> gpt-5.4)
        let piModelId =
          useCodex && config.provider === "openai"
            ? (
                await import("../utils/modelNormalizer.js")
              ).normalizeOpenAIModelId(config.model)
            : config.model;
        const piApiId = useCodex
          ? "openai-codex-responses"
          : "anthropic-messages";
        const envKey = useCodex ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";

        // Use apiKey from config (which includes OAuth tokens)
        const token = config.apiKey || process.env[envKey];
        const errorHint = useCodex
          ? "Please connect your ChatGPT subscription."
          : "Please connect your Claude Pro/Max subscription or add an API key.";

        console.log(
          `[AgentService] Pi-ai token check: provider=${piProvider} ` +
            `hasConfigApiKey=${!!config.apiKey} hasEnvKey=${!!process.env[envKey]} ` +
            `tokenLength=${token?.length || 0}`,
        );

        if (!token) {
          throw new Error(
            `${piProvider === "anthropic" ? "Anthropic" : "OpenAI"} token not found. ${errorHint}`,
          );
        }

        // Set token in environment for pi-ai (it reads from process.env)
        const piToken =
          useCodex && config.authType === "oauth"
            ? (
                await import("../utils/resolveJobProviderModel.js")
              ).normalizeChatGptOAuthToken(token)
            : token;
        // This env var doubles as the Platform API key, so keep the real one
        // recoverable for when the user switches this provider to API key mode.
        (await import("../utils/keyResolver.js")).preserveEnvKeyBeforeOverwrite(
          envKey,
        );
        process.env[envKey] = piToken;
        console.log(
          `[AgentService] Set ${envKey} in process.env (length: ${piToken.length})`,
        );

        // Free / Go ChatGPT plans only get Luna through Codex; anything else is
        // a 400 with no fallback. Route by the plan in the token up front.
        if (useCodex && config.authType === "oauth") {
          const { readChatGptPlanType, resolveChatGptPlanModel } =
            await import("../utils/chatgptPlan.js");
          const planType = readChatGptPlanType(piToken);
          const planRoute = resolveChatGptPlanModel(piModelId, planType);
          console.log(
            `[AgentService] ChatGPT plan_type=${planType ?? "unknown"} requested=${piModelId}` +
              (planRoute.downgraded ? ` → ${planRoute.model} (plan restricted)` : ""),
          );
          piModelId = planRoute.model;
        }

        const piModel = (getModel as (p: string, m: string) => unknown)(
          piProvider,
          piModelId,
        );

        // If model not found in pi-ai registry, create it manually
        // Both ChatGPT and Claude backends support models not yet in pi-ai registry
        let finalModel = piModel;
        if (!piModel) {
          if (useCodex) {
            console.log(
              `[AgentService] Model ${piModelId} not in pi-ai registry, creating manually for ChatGPT backend`,
            );

            // Create model object matching pi-ai's Model interface
            // Manual registry entry when pi-ai has not listed the id yet
            const is63 = piModelId === "gpt-6.3-astra";
            const isMini = piModelId === "gpt-5.4-mini";
            const is56Luna = piModelId === "gpt-5.6-luna";
            const is56Terra = piModelId === "gpt-5.6-terra";
            const is56Sol =
              piModelId === "gpt-5.6-sol" ||
              piModelId === "gpt-5.6" ||
              piModelId.startsWith("gpt-5.6-sol");
            const is55 = piModelId.startsWith("gpt-5.5");
            const is55Pro = piModelId === "gpt-5.5-pro";

            const inputCost = is55Pro
              ? 30.0
              : is56Luna
                ? 1.0
                : is56Terra
                  ? 2.5
                  : is56Sol || is55
                    ? 5.0
                    : isMini
                      ? 0.75
                      : 2.5;
            const outputCost = is55Pro
              ? 180.0
              : is56Luna
                ? 6.0
                : is56Terra
                  ? 15.0
                  : is56Sol || is55
                    ? 30.0
                    : isMini
                      ? 4.5
                      : 15.0;
            const displayName = is56Luna
              ? "GPT-5.6 Luna"
              : is56Terra
                ? "GPT-5.6 Terra"
                : is56Sol
                  ? "GPT-5.6 Sol"
                  : is55Pro
                    ? "GPT-5.5 Pro"
                    : is55
                      ? "GPT-5.5"
                      : isMini
                        ? "GPT-5.4 mini"
                        : "GPT-5.4";

            finalModel = {
              id: piModelId,
              name: is63 ? "GPT-6.3 Astra" : displayName,
              api: piApiId,
              provider: piProvider,
              baseUrl: "https://chatgpt.com/backend-api",
              reasoning: true,
              input: ["text", "image"],
              cost: {
                input: is63 ? 8 : inputCost,
                output: is63 ? 40 : outputCost,
                cacheRead: is63 ? 0.4 : 0.25,
                cacheWrite: is63 ? 10 : 0,
              },
              contextWindow: is63 ? 1050000 : 1000000,
              maxTokens: 128000,
            };
          } else {
            // Create manual model for Anthropic
            console.log(
              `[AgentService] Model ${piModelId} not in pi-ai registry, creating manually for Anthropic backend`,
            );

            // Map model ID to display name and pricing
            const modelInfo = piModelId.includes("fable-5-2")
              ? {
                  name: "Claude Fable 5.2",
                  inputCost: 8.0,
                  outputCost: 40.0,
                  contextWindow: 1000000,
                }
              : piModelId.includes("fable")
              ? {
                  name: piModelId.includes("fable-5-2")
                    ? "Claude Fable 5.2"
                    : piModelId.includes("fable-5-1")
                      ? "Claude Fable 5.1"
                      : "Claude Fable 5",
                  inputCost: piModelId.includes("fable-5-2") ? 8.0 : 10.0,
                  outputCost: piModelId.includes("fable-5-2") ? 40.0 : 50.0,
                  contextWindow: 1000000,
                }
              : piModelId.includes("opus-5-5")
                ? {
                    name: "Claude Opus 5.5",
                    inputCost: 4.0,
                    outputCost: 20.0,
                    contextWindow: 1000000,
                  }
                : piModelId.includes("opus-5") || piModelId.includes("opus-4-8")
                  ? {
                      name: piModelId.includes("opus-5")
                        ? "Claude Opus 5"
                        : "Claude Opus 4.8",
                      inputCost: 5.0,
                      outputCost: 25.0,
                      contextWindow: 1000000,
                    }
                : piModelId.includes("opus-4-7")
                  ? {
                      name: "Claude Opus 4.7",
                      inputCost: 5.0,
                      outputCost: 25.0,
                      contextWindow: 1000000,
                    }
                  : piModelId.includes("opus")
                    ? {
                        name: "Claude Opus 4.6",
                        inputCost: 15.0,
                        outputCost: 75.0,
                        contextWindow: 200000,
                      }
                    : piModelId.includes("sonnet-5")
                      ? {
                          name: "Claude Sonnet 5",
                          inputCost: 3.0,
                          outputCost: 15.0,
                          contextWindow: 1000000,
                        }
                      : piModelId.includes("sonnet")
                        ? {
                            name: "Claude Sonnet 4.6",
                            inputCost: 3.0,
                            outputCost: 15.0,
                            contextWindow: 200000,
                          }
                        : {
                            name: "Claude Haiku 4.5",
                            inputCost: 0.8,
                            outputCost: 4.0,
                            contextWindow: 200000,
                          };

            const cacheReadMultiplier = piModelId.includes("opus-5-5")
              ? 0.05
              : piModelId.includes("fable-5-2")
                ? 0.025
                : 0.1;

            finalModel = {
              id: piModelId,
              name: modelInfo.name,
              api: piApiId, // CRITICAL: "anthropic-messages" routes to /v1/messages
              provider: piProvider,
              baseUrl: "https://api.anthropic.com",
              reasoning:
                piModelId.includes("fable") ||
                piModelId.includes("opus") ||
                piModelId.includes("sonnet"),
              input: ["text", "image"],
              cost: {
                input: modelInfo.inputCost,
                output: modelInfo.outputCost,
                cacheRead: modelInfo.inputCost * cacheReadMultiplier,
                cacheWrite: modelInfo.inputCost * 1.25, // 25% markup for write
              },
              contextWindow: modelInfo.contextWindow,
              maxTokens:
                piModelId.includes("fable") ||
                piModelId.includes("opus-5") ||
                piModelId.includes("opus-4-8") ||
                piModelId.includes("sonnet-5")
                  ? 128000
                  : 8192,
            };
          }
        }

        console.log(
          `[AgentService] Using pi-ai model: ${finalModel ? (finalModel as any).id : "null"} ` +
            `api=${finalModel ? (finalModel as any).api : "null"} ` +
            `baseUrl=${finalModel ? (finalModel as any).baseUrl : "null"}`,
        );

        const piContext = buildPiContext({
          // Steered follow-up: the model-only note rides right after the
          // user's message (never persisted; see agent/steerYield.ts).
          messages: (steerFollowUp
            ? withSteerNote(messages as any[])
            : messages) as any[],
          tools: tools as any,
          apiId: piApiId,
          providerId: piProvider,
          modelId: piModelId,
        });

        // 🔍 LOG EXACT CONTEXT SENT TO PI-AI
        console.log(`\n${"=".repeat(100)}`);
        console.log(`🟡 STAGE 3: SENDING CONTEXT TO LLM (PI-AI)`);
        console.log(`${"=".repeat(100)}`);
        console.log(`[STAGE 3] Model: ${piModelId}`);
        console.log(`[STAGE 3] Provider: ${piProvider}`);
        console.log(
          `[STAGE 3] Total messages: ${piContext.messages?.length || 0}`,
        );
        console.log(
          `[STAGE 3] System prompt length: ${piContext.systemPrompt?.length || 0} chars`,
        );
        console.log(`[STAGE 3] Tools available: ${Object.keys(tools).length}`);

        // Log role distribution
        if (piContext.messages && Array.isArray(piContext.messages)) {
          const roleCount = piContext.messages.reduce((acc: any, m: any) => {
            acc[m.role] = (acc[m.role] || 0) + 1;
            return acc;
          }, {});
          console.log(`[STAGE 3] Role distribution in context:`, roleCount);
        }

        console.log(`\n[STAGE 3] FIRST 5 MESSAGES (should be oldest):`);
        console.log(`${"─".repeat(100)}`);
        if (piContext.messages && Array.isArray(piContext.messages)) {
          piContext.messages.slice(0, 5).forEach((msg: any, i: number) => {
            const contentPreview =
              typeof msg.content === "string"
                ? msg.content.substring(0, 80)
                : Array.isArray(msg.content)
                  ? `Array[${msg.content.length}]: ${JSON.stringify(msg.content[0]).substring(0, 60)}...`
                  : JSON.stringify(msg.content).substring(0, 80);
            const timestamp = msg.timestamp || "no-timestamp";
            console.log(
              `  [${i}] ${msg.role.padEnd(12)} | ts:${timestamp} | ${contentPreview}`,
            );
          });
        }
        console.log(`\n[STAGE 3] LAST 10 MESSAGES (should be newest):`);
        console.log(`${"─".repeat(100)}`);
        if (piContext.messages && Array.isArray(piContext.messages)) {
          const startIdx = Math.max(0, piContext.messages.length - 10);
          piContext.messages.slice(startIdx).forEach((msg: any, i: number) => {
            const actualIdx = startIdx + i;
            const contentPreview =
              typeof msg.content === "string"
                ? msg.content.substring(0, 80)
                : Array.isArray(msg.content)
                  ? `Array[${msg.content.length}]: ${JSON.stringify(msg.content[0]).substring(0, 60)}...`
                  : JSON.stringify(msg.content).substring(0, 80);
            const timestamp = msg.timestamp || "no-timestamp";
            console.log(
              `  [${actualIdx}] ${msg.role.padEnd(12)} | ts:${timestamp} | ${contentPreview}`,
            );
          });
        }
        console.log(`${"=".repeat(100)}\n`);

        const piHistoryTrimBounds = {
          ...computeHistoryTrimBounds(
            (piContext.messages ?? []) as Array<{
              role?: unknown;
              content?: unknown;
            }>,
          ),
          // Same model-aware budget the AI SDK path trims to, so a user cap of
          // 200K means 200K on the OAuth route too.
          maxTokens: historyTokenBudget,
        };

        const reasoningLevel = (config.reasoning?.effort ?? "medium") as
          | "minimal"
          | "low"
          | "medium"
          | "high"
          | "xhigh";

        // IMPORTANT: OpenAI API has a 64-char limit on prompt_cache_key.
        // pi-ai uses sessionId as the cache key, so we need to hash long chatIds (e.g. agent jobs)
        // Job chatIds like "job:uuid:uuid-timestamp-a1" can be 94+ chars
        let sessionId = chatId;
        if (chatId.length > 64) {
          // Use first 32 chars + hash of remainder to stay under 64 chars
          const crypto = await import("crypto");
          const hash = crypto
            .createHash("sha256")
            .update(chatId)
            .digest("hex")
            .substring(0, 31);
          sessionId = `${chatId.substring(0, 32)}-${hash}`;
          console.log(
            `[AgentService] Shortened sessionId from ${chatId.length} to ${sessionId.length} chars for pi-ai`,
          );
        }

        const baseStreamOpts = {
          apiKey: token,
          sessionId,
          signal: abortController.signal,
          // Dev gateway only (PAPR_DEV_MAX_OUTPUT_TOKENS): pi-ai otherwise uses min(model max, 32K).
          ...(devCap ? { maxTokens: devCap } : {}),
          reasoning: reasoningLevel,
          ...(usePiAiAnthropic
            ? {
                cacheRetention: runtime.promptCaching
                  ? ("long" as const)
                  : ("none" as const),
              }
            : {}),
        };

        type PiAiStreamOptions =
          import("./providers/piAiCodexResponsesLite.js").PiAiCodexStreamOptions;

        let streamOpts: PiAiStreamOptions = baseStreamOpts;
        if (useCodex) {
          const { augmentPiAiCodexStreamOptions } =
            await import("./providers/piAiCodexResponsesLite.js");
          streamOpts = augmentPiAiCodexStreamOptions(piModelId, baseStreamOpts);
        } else {
          const { augmentPiAiAnthropicStreamOptions } =
            await import("./providers/piAiAnthropicAdaptiveThinking.js");
          streamOpts = augmentPiAiAnthropicStreamOptions(
            piModelId,
            reasoningLevel,
            baseStreamOpts,
            config.thinking !== false,
          );
        }
        // Provider web search rides on the request body (pi-ai only converts
        // function tools); see providers/piAiNativeWebSearch.ts.
        if (runtime.nativeWebSearch) {
          const { withPiAiNativeWebSearch } = await import(
            "./providers/piAiNativeWebSearch.js"
          );
          streamOpts = withPiAiNativeWebSearch(piProvider, streamOpts);
          console.log(`[AgentService] ✅ Native web search on (${piProvider}, pi-ai)`);
        }
        const apiKeys = getApiKeysForSanitization();
        const maxSteps = options?.maxSteps ?? 100;

        // A background refresh revokes the token this turn started with; fetch
        // the current one. Shared by the tool loop and the wrap-up path.
        // When the store still holds the refused token (revoked without
        // anything here renewing it — e.g. Claude Code renewed the shared
        // credential), ask main to renew it instead of failing the turn.
        piRefreshAuth = async (rejected?: string): Promise<string | null> => {
          const { clearKeyCache, getProviderAuthForModel, forceOAuthRefreshViaIPC } =
            await import("../utils/keyResolver.js");
          const { resolveReplacementToken } = await import(
            "./providers/oauthRevokedRetry.js"
          );
          const authProvider =
            config.provider === "openai-codex"
              ? "openai"
              : (config.provider as "openai" | "anthropic");
          return resolveReplacementToken({
            rejected,
            reread: async () => {
              clearKeyCache(envKey);
              const auth = await getProviderAuthForModel(authProvider, {
                modelId: config.model,
                modelProvider: config.provider,
              });
              return auth?.type === "oauth" ? auth.token : null;
            },
            renew: (refused) => forceOAuthRefreshViaIPC(authProvider, refused),
          });
        };

        fullStream = createPiCodexStreamWithToolLoop(
          streamSimple as any,
          finalModel,
          piContext,
          streamOpts,
          tools as Record<
            string,
            { execute?: (args: unknown) => Promise<unknown> }
          >,
          apiKeys,
          maxSteps,
          piHistoryTrimBounds,
          piToolContext,
          // Resume the loop when the model stops with plan work outstanding.
          async (stopInfo) => {
            if (abortController.signal.aborted) {
              return null;
            }
            const { decideTurnEnd, buildPlanContinuationNudge } =
              await import("./agent/turnContinuation.js");
            const planState = await this.loadPendingPlanState(chatId);
            const decision = decideTurnEnd({
              pendingPlanSteps: planState.pendingSteps,
              trailingText: stopInfo.trailingText,
              endsOnToolWithoutText: stopInfo.trailingText.trim().length === 0,
              toolCallCount: stopInfo.totalToolCalls,
              aborted: abortController.signal.aborted,
              hasInterruptedTools: false,
              continuationsUsed: stopInfo.continuationsUsed,
              yieldedToUser: isYieldRequested(chatId),
            });
            if (decision.action !== "continue") {
              return null;
            }
            return {
              nudge: buildPlanContinuationNudge({
                pendingSteps: planState.pendingSteps,
                nextStepDescription: planState.nextStepDescription,
              }),
              pendingSteps: planState.pendingSteps,
            };
          },
          // Lets a refusal name which credential it refused. The kind is read
          // from the token inside the loop, so only the provider is needed.
          { provider: config.provider, refreshAuth: piRefreshAuth },
        );
        piWrapUpContext = piContext;
        // Same credentials and session with reasoning turned down, for a
        // wrap-up retry that has to produce text (agent/finalReplyGuarantee.ts).
        let textFirstStreamOpts: PiAiStreamOptions | undefined;
        try {
          const textFirstBase = { ...baseStreamOpts, reasoning: "low" as const };
          if (useCodex) {
            const { augmentPiAiCodexStreamOptions } =
              await import("./providers/piAiCodexResponsesLite.js");
            textFirstStreamOpts = augmentPiAiCodexStreamOptions(
              piModelId,
              textFirstBase,
            );
          } else {
            // Adaptive models: thinking on at low effort — the setting that
            // measured as answering directly. Budget models: thinking off.
            const { augmentPiAiAnthropicStreamOptions } =
              await import("./providers/piAiAnthropicAdaptiveThinking.js");
            textFirstStreamOpts = augmentPiAiAnthropicStreamOptions(
              piModelId,
              "low",
              textFirstBase,
              anthropicModelUsesAdaptiveThinking(piModelId),
            );
          }
        } catch (textFirstError) {
          console.warn(
            `[AgentService] Text-first wrap-up options unavailable for ${piModelId}:`,
            textFirstError,
          );
        }
        piWrapUpDeps = {
          streamSimple: streamSimple as (
            model: unknown,
            context: unknown,
            options: unknown,
          ) => AsyncIterable<unknown>,
          finalModel,
          streamOpts: streamOpts as unknown as Record<string, unknown>,
          textFirstStreamOpts: textFirstStreamOpts as unknown as
            | Record<string, unknown>
            | undefined,
        };
        timings.streamTextInit = performance.now() - t;
        console.log(
          `  pi-ai ${piProvider} init: ${timings.streamTextInit.toFixed(2)}ms`,
        );
        getStreamProfiler(chatId)?.mark("gateway.piAiInit");
      } else {
        // Use AI SDK for standard providers (OpenAI Platform, Anthropic, Google)

        const streamProfiler = getStreamProfiler(chatId);
        await streamProfiler?.measure("gateway.aiSdk.contextLog", async () => {
          // 🔍 LOG EXACT CONTEXT SENT TO AI SDK (can be slow on large histories)
          console.log(`\n${"=".repeat(80)}`);
          console.log(`📤 [AI SDK] EXACT CONTEXT BEING SENT TO LLM`);
          console.log(`${"=".repeat(80)}`);
          console.log(`Model: ${config.model}`);
          console.log(`Provider: ${config.provider}`);
          console.log(`Total messages: ${streamTextOptions.messages.length}`);
          console.log(`\nFULL MESSAGE CONTENT (not truncated):`);
          console.log(`${"=".repeat(80)}`);
          streamTextOptions.messages.forEach((msg: ModelMessage, i: number) => {
            console.log(`\n[Message ${i}] Role: ${msg.role}`);
            console.log(`Content:\n${JSON.stringify(msg.content, null, 2)}`);
            console.log(`${"─".repeat(80)}`);
          });
          console.log(
            `\nTools available: ${Object.keys(streamTextOptions.tools || {}).length}`,
          );
          console.log(
            `Max output tokens: ${streamTextOptions.maxOutputTokens}`,
          );
          console.log(
            `Max steps: ${streamTextOptions.stopWhen ? "custom" : "default"}`,
          );
          console.log(`${"=".repeat(80)}\n`);
        });

        aiSdkStreamResult = await streamText(streamTextOptions);
        if (config.provider === "groq" || config.provider === "openrouter") {
          const { adaptGroqAISDKFullStream } =
            await import("../utils/groqProvider.js");
          fullStream = adaptGroqAISDKFullStream(aiSdkStreamResult.fullStream);
        } else if (config.provider === "moonshot") {
          const { adaptMoonshotAISDKFullStream } =
            await import("../utils/moonshotProvider.js");
          fullStream = adaptMoonshotAISDKFullStream(
            aiSdkStreamResult.fullStream,
          );
        } else {
          fullStream = aiSdkStreamResult.fullStream;
        }
        timings.streamTextInit = performance.now() - t;
        console.log(`  AI SDK init: ${timings.streamTextInit.toFixed(2)}ms`);
        getStreamProfiler(chatId)?.mark("gateway.streamTextInit");
      }

      const apiKeys = getApiKeysForSanitization();
      t = performance.now();
      // Hand the orchestrator our own `sequence` array so it is populated live.
      // Abort/checkpoint paths (persistIncompleteAssistant) read this variable;
      // previously it stayed [] until the generator returned, so any interrupted
      // turn was saved with sequence=NULL and the UI rendered the legacy
      // duplicate-narration layout.
      sequence = [];
      turnStage = "model_stream";
      const streamIterator = orchestrateModelStream(
        fullStream,
        chatId,
        apiKeys,
        {
          sequence,
          ...(config.provider === "groq" ||
          config.provider === "moonshot" ||
          config.provider === "openrouter"
            ? { textBufferMin: 1 }
            : {}),
        },
      );

      // Tell the UI the stable row id before any content chunks so reconnect /
      // history merge cannot fork one turn into two message ids.
      getStreamProfiler(chatId)?.mark("gateway.streamStart.yield");
      yield {
        type: "stream-start",
        chatId,
        payload: { messageId: assistantMessageId },
        timestamp: new Date().toISOString(),
      } as StreamChunk & { chatId: string };

      let firstChunkReceived = false;
      let firstTextDeltaMarked = false;
      let contextLengthErrorMessage: string | null = null;
      let rateLimitExhausted = false;
      // Auto only: the provider refused its credential before producing anything.
      let authFallbackConfig: AgentConfigInternal | null = null;
      let producedOutput = false;
      while (true) {
        const next = await streamIterator.next();

        if (!firstChunkReceived && !next.done) {
          timings.timeToFirstChunk = performance.now() - t;
          console.log(
            `[AgentService] ⚡ First chunk in ${timings.timeToFirstChunk.toFixed(2)}ms (type: ${next.value.type})`,
          );
          console.log(
            `[AgentService] 🎯 Time from request start to first chunk: ${(performance.now() - perfStart).toFixed(2)}ms`,
          );
          getStreamProfiler(chatId)?.mark(
            `gateway.firstChunk.${next.value.type}`,
          );
          firstChunkReceived = true;
        }

        if (
          !firstTextDeltaMarked &&
          !next.done &&
          next.value.type === "text-delta"
        ) {
          getStreamProfiler(chatId)?.mark("gateway.firstTextDelta");
          firstTextDeltaMarked = true;
        }

        if (next.done) {
          assistantText = next.value.assistantText;
          thinkingText = next.value.thinkingText;
          toolCalls = next.value.toolCalls;
          toolResults = next.value.toolResults;
          sequence = next.value.sequence; // Get V1-style sequence
          providerStreamFailed = Boolean(next.value.providerStreamFailed);

          // Log sequence for debugging
          console.log(
            `[AgentService] Sequence built: ${sequence.length} items`,
          );
          sequence.forEach((item, i) => {
            console.log(
              `  ${i + 1}. ${item.type}: ${
                item.type === "text"
                  ? `"${(item.data as string).substring(0, 50)}..."`
                  : item.type === "tool"
                    ? (item.data as any).name
                    : "thinking"
              }`,
            );
          });

          // Log why the stream finished
          console.log(`[AgentService] 🏁 Stream finished`);
          console.log(`  Assistant text length: ${assistantText.length} chars`);
          console.log(`  Thinking text length: ${thinkingText.length} chars`);
          console.log(`  Tool calls: ${toolCalls.length}`);
          console.log(`  Tool results: ${toolResults.length}`);

          if (
            toolCalls.length > 0 &&
            sequenceEndsWithToolWithoutTrailingText(sequence)
          ) {
            console.warn(
              `[AgentService] Turn ended on tool call(s) without trailing user text ` +
                `(chatId=${chatId}). ` +
                (providerStreamFailed
                  ? "Stream died in transport — wrap-up suppressed so the turn can resume."
                  : "Post-stream wrap-up will run if not aborted."),
            );
          }

          break;
        }

        if (next.value.type === "error") {
          const errorPayload = next.value.payload as ErrorPayload | undefined;
          const errorText =
            typeof errorPayload?.error === "string" ? errorPayload.error : "";
          if (errorText) turnError = errorText.slice(0, 300);
          // Your sign-in hit its limit: API key, or Papr credits once you've said yes (chatCreditsFallback).
          if (
            errorPayload?.code === PROVIDER_QUOTA_EXHAUSTED_ERROR_CODE &&
            !producedOutput &&
            !options?._isAuthFallbackRetry &&
            config.authType === "oauth"
          ) {
            const { chatCreditsFallback } = await import("./agent/chatCreditsFallback.js");
            const fb = await chatCreditsFallback({ chatId, provider: config.provider, why: "limit", errorText });
            if (fb?.kind === "retry") {
              console.warn(`[AgentService] Sign-in limit — retrying on ${fb.usePaprProxy ? "Papr credits" : "API key"}. chatId=${chatId}`);
              authFallbackConfig = {
                ...config,
                provider: config.provider === "openai-codex" ? "openai" : config.provider,
                apiKey: fb.apiKey, authType: fb.authType, usePaprProxy: fb.usePaprProxy,
              };
              if (fb.usePaprProxy) yield payerChunk(chatId, "limit", fb.resetsAt);
              break;
            }
            if (fb?.kind === "ask") {
              next.value.payload = { ...errorPayload, credits: { ask: true, why: "limit", resetsAt: fb.resetsAt } } as ErrorPayload;
            }
          }
          if (errorPayload?.code === RATE_LIMIT_EXHAUSTED_ERROR_CODE) {
            rateLimitExhausted = true;
            yield next.value;
            console.warn(
              `[AgentService] Rate limit retries exhausted for ${chatId} — leaving turn resumable`,
            );
            break;
          }
          // ChatGPT plan refused this model through Codex (Free / Go, or a plan
          // that lost it). Same provider, other credential: Platform key first,
          // then Papr proxy. No disconnect needed — the sign-in stays for models
          // the plan does include.
          if (
            !producedOutput &&
            !options?._isAuthFallbackRetry &&
            config.authType === "oauth" &&
            (config.provider === "openai" || config.provider === "openai-codex")
          ) {
            const { isChatGptModelUnsupported } = await import(
              "../utils/chatgptPlan.js"
            );
            if (isChatGptModelUnsupported(errorText)) {
              // Chat asks before spending Papr credits (chatCreditsFallback), same as a limit.
              const { chatCreditsFallback } = await import("./agent/chatCreditsFallback.js");
              const fb = await chatCreditsFallback({ chatId, provider: config.provider, why: "plan", errorText });
              if (fb?.kind === "ask") {
                next.value.payload = { ...errorPayload, error: errorText, credits: { ask: true, why: "plan" } } as ErrorPayload;
              }
              const retry = fb?.kind === "retry" ? fb : null;
              if (retry?.usePaprProxy) yield payerChunk(chatId, "plan");
              if (retry) {
                console.warn(
                  `[AgentService] ChatGPT plan refused ${config.model} — retrying via ` +
                    `${retry.usePaprProxy ? "Papr proxy" : "OpenAI API key"}. chatId=${chatId}`,
                );
                authFallbackConfig = {
                  ...config,
                  provider: "openai",
                  apiKey: retry.apiKey,
                  authType: retry.authType,
                  usePaprProxy: retry.usePaprProxy ?? false,
                };
                break;
              }
            }
          }
          if (
            autoRequested &&
            !producedOutput &&
            !options?._isAuthFallbackRetry
          ) {
            const { isProviderAuthError, markAutoProviderRefused, autoRefusedProviders } =
              await import("../utils/autoProviderHealth.js");
            if (isProviderAuthError(errorText)) {
              markAutoProviderRefused(config.provider);
              const { findReachableProvider } = await import("../utils/reachableProvider.js");
              let next = await findReachableProvider(autoRefusedProviders());
              if (next?.creds.usePaprProxy) {
                const { proxyFallbackAllowed } = await import("./notifications/proxyConsent.js");
                if (!(await proxyFallbackAllowed(`Your ${config.provider === "anthropic" ? "Claude" : "ChatGPT"} sign-in was refused.`))) next = null;
              }
              if (next) {
                console.warn(
                  `[AgentService] Auto: ${config.provider} refused its credential — retrying on ${next.provider}. chatId=${chatId}`,
                );
                authFallbackConfig = {
                  ...config,
                  provider: next.provider,
                  model: AUTO_MODEL_ID as typeof config.model,
                  apiKey: next.creds.apiKey,
                  authType: next.creds.authType,
                  usePaprProxy: next.creds.usePaprProxy ?? false,
                };
                delete authFallbackConfig.reasoning;
                delete authFallbackConfig.autoAllowedModels;
                delete authFallbackConfig.autoFallbackModelId;
                break;
              }
            }
          }
          // Cloud run: the vault's Claude/ChatGPT sign-in was refused (expired or
          // signed out elsewhere). Finish on Papr credits and report it so the
          // person is told to reconnect (cloudRunAuthExpiry.ts).
          if (!options?._isAuthFallbackRetry) {
            const { creditsAfterRefusedSignIn, markCloudRunSignInExpired } = await import(
              "./cloudAgentGateway/cloudRunAuthExpiry.js"
            );
            const credits = creditsAfterRefusedSignIn({
              auth: config,
              errorText,
              producedOutput,
              paprApiKey: process.env.PAPR_API_KEY,
            });
            if (credits) {
              markCloudRunSignInExpired(config.provider);
              authFallbackConfig = {
                ...config,
                provider: config.provider === "openai-codex" ? "openai" : config.provider,
                apiKey: credits.apiKey,
                authType: credits.authType,
                usePaprProxy: true,
              };
              break;
            }
          }
          if (
            !options?._isContextCompressRetry &&
            isContextLengthError(errorText)
          ) {
            contextLengthErrorMessage = errorText;
            console.warn(
              `[AgentService] Context length exceeded for ${config.model} — will compress and retry. chatId=${chatId}`,
            );
            break;
          }
        }

        // Extract token usage from done or step-usage chunks
        if (next.value.type === "done" || next.value.type === "step-usage") {
          const payload = next.value.payload as any;
          if (payload?.usage) {
            const streamUsage: StoredTokenUsage = {
              promptTokens: payload.usage.promptTokens || 0,
              completionTokens: payload.usage.completionTokens || 0,
              totalTokens: payload.usage.totalTokens || 0,
              cacheReadTokens: payload.usage.cacheReadTokens,
              cacheWriteTokens: payload.usage.cacheWriteTokens,
            };
            // This value is the running stream's total — the orchestrator folds
            // per-step provider reports so it is one — so it supersedes the
            // previous reading from the *same* stream and adds to earlier ones.
            tokenUsage = addTurnUsage(committedUsage, streamUsage);
            if (astraCost) tokenUsage.astraStepCostUsd = astraCost.total();
            // contextTokens = actual context window size from pi-ai (last step's
            // input + cacheRead + cacheWrite). Separate from billing totals.
            if (payload.usage.contextTokens) {
              piAiContextTokens = payload.usage.contextTokens;
            }
            console.log(
              `[AgentService] 💰 Token usage: ${tokenUsage.totalTokens} total ` +
                `(${tokenUsage.promptTokens} prompt + ${tokenUsage.completionTokens} completion` +
                (tokenUsage.cacheReadTokens || tokenUsage.cacheWriteTokens
                  ? `, cache read ${tokenUsage.cacheReadTokens ?? 0} / write ${tokenUsage.cacheWriteTokens ?? 0}`
                  : "") +
                (piAiContextTokens
                  ? `, context window: ${piAiContextTokens}`
                  : "") +
                `)`,
            );
          }
        }

        // ── Incremental checkpoint: track streaming state & persist ──
        // Accumulate state from pass-through chunks so checkpoints have
        // up-to-date content even though the orchestrator holds the
        // authoritative copy until it returns (next.done).
        const chunkType = next.value.type;
        if (
          chunkType === "text-delta" ||
          chunkType === "reasoning-delta" ||
          chunkType === "tool-call"
        ) {
          producedOutput = true;
        }
        if (chunkType === "text-delta") {
          const textPayload = next.value.payload as
            | { text?: string }
            | undefined;
          if (textPayload?.text) {
            assistantText += textPayload.text;
            checkpointBytesEstimate += textPayload.text.length;
          }
        } else if (chunkType === "reasoning-delta") {
          const reasonPayload = next.value.payload as
            | { text?: string }
            | undefined;
          if (reasonPayload?.text) {
            thinkingText += reasonPayload.text;
            checkpointBytesEstimate += reasonPayload.text.length;
          }
        } else if (chunkType === "tool-call") {
          const tcPayload = next.value.payload as
            | {
                toolCallId?: string;
                toolName?: string;
                args?: Record<string, unknown>;
              }
            | undefined;
          if (tcPayload?.toolCallId) {
            toolCalls.push({
              toolCallId: tcPayload.toolCallId,
              toolName: tcPayload.toolName ?? "unknown",
              args: (tcPayload.args ?? {}) as Record<string, any>,
            });
          }
          // First tool call in this turn → immediate checkpoint
          if (toolCalls.length === 1) {
            immediateCheckpoint();
          }
        } else if (chunkType === "tool-result") {
          const trPayload = next.value.payload as
            | {
                toolCallId?: string;
                toolName?: string;
                result?: unknown;
              }
            | undefined;
          if (trPayload?.toolCallId) {
            recordInFlightToolResult(
              chatId,
              trPayload.toolCallId,
              trPayload.toolName ?? "unknown",
              trPayload.result,
            );
            toolResults.push({
              toolCallId: trPayload.toolCallId,
              toolName: trPayload.toolName ?? "unknown",
              result: trPayload.result,
            });
            // Track result size toward checkpoint cap (cheap estimate)
            const r = trPayload.result;
            if (typeof r === "string") {
              checkpointBytesEstimate += r.length;
            } else if (r != null) {
              try {
                checkpointBytesEstimate += JSON.stringify(r).length;
              } catch {
                checkpointBytesEstimate += 1000;
              }
            }
          }
          // After each tool result, schedule a debounced checkpoint
          scheduleCheckpoint();
        }

        yield next.value;
      }

      // Cancel any pending checkpoint timer — the stream completed normally
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }

      if (authFallbackConfig) {
        for await (const chunk of this.streamAgentInternal(
          chatId,
          userMessage,
          authFallbackConfig,
          {
            ...options,
            _isAuthFallbackRetry: true,
            _skipSaveUserMessage: true,
            _reuseAssistantMessageId: assistantMessageId,
          },
        )) {
          // The retry skips the gate and runs under this turn's lease.
          if (chunk.type === "done") releaseConcurrencyLease();
          yield chunk;
        }
        this.sessionManager.setStreaming(chatId, false);
        return;
      }

      if (contextLengthErrorMessage) {
        yield {
          type: "compression-start",
          chatId,
          payload: {},
          timestamp: new Date().toISOString(),
        } as StreamChunk & { chatId: string };

        console.log(
          `[AgentService] 🔄 Forcing summarization after context overflow for ${chatId}`,
        );
        await this.triggerSummarization(chatId, { force: true });

        yield {
          type: "compression-complete",
          chatId,
          payload: {},
          timestamp: new Date().toISOString(),
        } as StreamChunk & { chatId: string };

        for await (const chunk of this.streamAgentInternal(
          chatId,
          userMessage,
          config,
          {
            ...options,
            _isContextCompressRetry: true,
            _skipSaveUserMessage: true,
            _reuseAssistantMessageId: assistantMessageId,
          },
        )) {
          // The retry skips the gate and runs under this turn's lease.
          if (chunk.type === "done") releaseConcurrencyLease();
          yield chunk;
        }

        this.sessionManager.setStreaming(chatId, false);
        return;
      }

      if (rateLimitExhausted) {
        this.sessionManager.setStreaming(chatId, false);
        return;
      }

      // pi-ai resumes a stopped-mid-plan turn inside its own tool loop. The AI
      // SDK route has no in-loop hook, so resume here instead. Plan state is
      // re-read each attempt, so finishing the plan ends the loop immediately.
      if (
        !usePiAi &&
        aiSdkStreamResult &&
        !abortController.signal.aborted &&
        !options?._isWrapUpContinuation
      ) {
        const {
          decideTurnEnd,
          buildPlanContinuationNudge,
          trailingTextAfterLastTool,
          MAX_PLAN_CONTINUATIONS_PER_TURN,
        } = await import("./agent/turnContinuation.js");
        const { runAiSdkPlanContinuation, mergeContinuationIntoState } =
          await import("./agent/wrapUpContinuation.js");

        // Widened from the SDK's narrower assistant|tool response type so the
        // continuation's own messages can be threaded back in.
        // Prompt + history first: the response alone opens on a model turn,
        // which Gemini rejects once it is sent back as the next request.
        let continuationMessages: ModelMessage[] = [
          ...((streamTextOptions.messages as ModelMessage[] | undefined) ?? []),
          ...(await aiSdkStreamResult.response).messages,
        ];

        for (
          let attempt = 0;
          attempt < MAX_PLAN_CONTINUATIONS_PER_TURN;
          attempt++
        ) {
          const planState = await this.loadPendingPlanState(chatId);
          const decision = decideTurnEnd({
            pendingPlanSteps: planState.pendingSteps,
            trailingText: trailingTextAfterLastTool(sequence),
            endsOnToolWithoutText:
              sequenceEndsWithToolWithoutTrailingText(sequence),
            toolCallCount: toolCalls.length,
            aborted: abortController.signal.aborted,
            hasInterruptedTools: false,
            continuationsUsed: attempt,
            yieldedToUser: isYieldRequested(chatId),
          });

          if (decision.action !== "continue") {
            break;
          }

          console.warn(
            `[TurnEnd:plan-continuation] ${JSON.stringify({
              ts: new Date().toISOString(),
              chatId,
              route: "ai-sdk",
              pendingSteps: planState.pendingSteps,
              continuation: attempt + 1,
            })}`,
          );

          // A continuation is a fresh stream that reports from zero, so close off
          // what this turn has already spent before it starts.
          committedUsage = tokenUsage;
          // Its context starts fresh too. The peak is kept separately, so
          // clearing this does not lose the turn's high-water mark.
          cumulativePromptTokens = 0;

          try {
            const continuationIterator = runAiSdkPlanContinuation({
              messages: continuationMessages,
              nudge: buildPlanContinuationNudge({
                pendingSteps: planState.pendingSteps,
                nextStepDescription: planState.nextStepDescription,
              }),
              streamTextOptions: streamTextOptions as {
                model: LanguageModel;
                [key: string]: unknown;
              },
              chatId,
              apiKeys: getApiKeysForSanitization(),
              provider: config.provider,
              abortSignal: abortController.signal,
            });

            let continuationResult: Awaited<
              ReturnType<typeof continuationIterator.next>
            >["value"] = null;
            while (true) {
              const nextChunk = await continuationIterator.next();
              if (nextChunk.done) {
                continuationResult = nextChunk.value;
                break;
              }
              yield nextChunk.value;
            }

            if (!continuationResult) {
              break;
            }

            const merged = mergeContinuationIntoState(
              { assistantText, thinkingText, toolCalls, toolResults, sequence },
              continuationResult.state,
            );
            assistantText = merged.assistantText;
            thinkingText = merged.thinkingText;
            toolCalls = merged.toolCalls;
            toolResults = merged.toolResults;
            sequence = merged.sequence;
            continuationMessages = continuationResult.messages;
          } catch (continuationError) {
            console.warn(
              `[AgentService] Plan continuation failed for ${chatId}:`,
              continuationError,
            );
            break;
          }
        }
      }

      // After the assistant stream fully finishes: if the turn ended on tool(s)
      // without trailing user text, one text-only summary step for the user.
      //
      // The wording depends on plan state. The default wrap-up asserts "this
      // turn is complete"; sending that while steps are still pending reports
      // unfinished work to the user as done, so pending steps switch it to an
      // honest status request instead.
      const { WRAP_UP_WITH_PLAN_INCOMPLETE } =
        await import("./agent/wrapUpContinuation.js");
      const turnEndPlanState = await this.loadPendingPlanState(chatId);
      const wrapUpNeeded = shouldRequestWrapUpSummary({
        sequence,
        toolCallCount: toolCalls.length,
        aborted: abortController.signal.aborted,
        isWrapUpContinuation: Boolean(options?._isWrapUpContinuation),
        providerStreamFailed,
        yieldedToUser: isYieldRequested(chatId),
      });
      const wrapUpMessage =
        turnEndPlanState.pendingSteps > 0
          ? WRAP_UP_WITH_PLAN_INCOMPLETE
          : undefined;

      let wrapUpOutcome: WrapUpOutcome = { kind: "not_attempted" };
      let wrapUpRefused = false;
      if (wrapUpNeeded) {
        console.log(
          `[AgentService] Running wrap-up summary for ${chatId} — tools completed without a user-facing reply` +
            (wrapUpMessage
              ? ` (${turnEndPlanState.pendingSteps} plan step(s) still pending — asking for status, not completion)`
              : ""),
        );

        yield {
          type: "wrap-up-start",
          chatId,
          timestamp: new Date().toISOString(),
        } as StreamChunk & { chatId: string };

        // Same as the plan continuation: the wrap-up runs a second stream, on
        // either route, so its totals have to add to this turn rather than replace.
        committedUsage = tokenUsage;
        cumulativePromptTokens = 0;

        // An empty or failed wrap-up is retried once text-first — reasoning
        // turned down, stricter instruction — before the turn is allowed to
        // close (agent/finalReplyGuarantee.ts).
        const wrapUpIterator = runWrapUpWithRetry({
          chatId,
          abortSignal: abortController.signal,
          onAttemptStart: (mode, attemptNumber) => {
            if (attemptNumber > 1) {
              // The retry is another stream; its totals add to the turn too.
              committedUsage = tokenUsage;
              cumulativePromptTokens = 0;
              console.log(
                `[AgentService] Wrap-up for ${chatId} produced no text — retrying ${mode}`,
              );
            }
          },
          attempt: (mode) => {
            const textFirst = mode === "text-first";
            const instruction = textFirst
              ? wrapUpMessage
                ? WRAP_UP_TEXT_FIRST_RETRY_PLAN_INCOMPLETE
                : WRAP_UP_TEXT_FIRST_RETRY
              : wrapUpMessage;
            if (usePiAi && piWrapUpContext && piWrapUpDeps) {
              // The text-first options were copied before the turn; carry over
              // any token the loop or the first wrap-up adopted since.
              if (textFirst && piWrapUpDeps.textFirstStreamOpts) {
                piWrapUpDeps.textFirstStreamOpts.apiKey =
                  piWrapUpDeps.streamOpts.apiKey;
              }
              return runPiAiWrapUpContinuation({
                piContext: piWrapUpContext,
                streamSimple: piWrapUpDeps.streamSimple,
                piModel: piWrapUpDeps.finalModel,
                streamOpts: textFirst
                  ? (piWrapUpDeps.textFirstStreamOpts ?? piWrapUpDeps.streamOpts)
                  : piWrapUpDeps.streamOpts,
                chatId,
                apiKeys: getApiKeysForSanitization(),
                abortSignal: abortController.signal,
                wrapUpMessage: instruction,
                refreshAuth: piRefreshAuth,
              });
            }
            if (aiSdkStreamResult) {
              const baseOptions = streamTextOptions as {
                model: LanguageModel;
                [key: string]: unknown;
              };
              return runAiSdkWrapUpContinuation({
                aiSdkResult: aiSdkStreamResult,
                streamTextOptions: textFirst
                  ? withTextFirstStreamTextOptions(baseOptions, config.model)
                  : baseOptions,
                chatId,
                apiKeys: getApiKeysForSanitization(),
                provider: config.provider,
                abortSignal: abortController.signal,
                wrapUpMessage: instruction,
              });
            }
            return null;
          },
        });
        let wrapUpResult: WrapUpRetryResult | undefined;
        while (true) {
          const wrapUpNext = await wrapUpIterator.next();
          if (wrapUpNext.done) {
            wrapUpResult = wrapUpNext.value;
            break;
          }
          yield wrapUpNext.value;
        }
        wrapUpOutcome = wrapUpResult?.outcome ?? wrapUpOutcome;
        if (wrapUpOutcome.kind === "transport") {
          // The wrap-up lost its connection: the turn is resumable, not
          // finished, so it gets no closing note (finalReplyGuarantee.ts).
          providerStreamFailed = true;
        }
        if (wrapUpOutcome.kind === "refused") {
          // The provider refused the credential even after a fresh token was
          // sought. The error already went to the client (the input's
          // reconnect pill); a second copy as raw JSON in the reply is noise.
          wrapUpRefused = true;
        }
        const wrapUpState = wrapUpResult?.state;
        if (wrapUpState?.assistantText.trim()) {
          const merged = mergeWrapUpTextIntoState(
            {
              assistantText,
              thinkingText,
              toolCalls,
              toolResults,
              sequence,
            },
            wrapUpState.assistantText,
          );
          assistantText = merged.assistantText;
          thinkingText = merged.thinkingText + wrapUpState.thinkingText;
          sequence = merged.sequence;
        }
      } else {
        const skip = explainPostStreamWrapUp({
          sequence,
          toolCallCount: toolCalls.length,
          aborted: abortController.signal.aborted,
          isWrapUpContinuation: Boolean(options?._isWrapUpContinuation),
          yieldedToUser: isYieldRequested(chatId),
        });
        if (toolCalls.length > 0 && skip.skipReason) {
          console.warn(
            `[TurnEnd:post-stream-wrap-up-skipped] ${JSON.stringify({
              ts: new Date().toISOString(),
              chatId,
              reason: skip.skipReason,
            })}`,
          );
        }
      }

      {
        const wrapUpDecision = explainPostStreamWrapUp({
          sequence,
          toolCallCount: toolCalls.length,
          aborted: abortController.signal.aborted,
          isWrapUpContinuation: Boolean(options?._isWrapUpContinuation),
          yieldedToUser: isYieldRequested(chatId),
        });
        // Re-read: a continuation step may have completed steps since the
        // pre-wrap-up snapshot.
        const finalPlanState = await this.loadPendingPlanState(chatId);
        const activePlanCount = finalPlanState.planCount;
        const activePlanPendingSteps = finalPlanState.pendingSteps;
        logAgentTurnEnd({
          chatId,
          route: usePiAi ? "pi-ai" : "ai-sdk",
          provider: config.provider,
          model: config.model,
          toolCallCount: toolCalls.length,
          assistantTextChars: assistantText.length,
          thinkingTextChars: thinkingText.length,
          sequenceItems: sequence.length,
          trailingTextAfterTools:
            toolCalls.length > 0 &&
            !sequenceEndsWithToolWithoutTrailingText(sequence),
          aborted: abortController.signal.aborted,
          contextTokens:
            piAiContextTokens > 0
              ? piAiContextTokens
              : tokenUsage?.promptTokens,
          postStreamWrapUpRequested: wrapUpDecision.requested,
          postStreamWrapUpSkipReason: wrapUpDecision.skipReason,
          activePlanCount,
          activePlanPendingSteps,
          assistantTextPreview: previewText(assistantText),
        });
      }

      // 4. Empty-completion silent self-heal
      // If the model returned literally nothing (no text, no thinking, no tool
      // calls), and this isn't an aborted/cancelled run, transparently retry
      // ONCE before persisting. The most common cause is malformed history
      // (orphaned tool_use blocks from a prior interrupted stream); since the
      // historyFormatter now injects synthetic tool_results for orphans on
      // every load, the second attempt will see a healed history and respond
      // normally. This recovery is invisible to the user — no error chunk,
      // no UI banner, no saved-empty message.
      const isEmpty =
        assistantText.length === 0 &&
        thinkingText.length === 0 &&
        toolCalls.length === 0 &&
        !abortController.signal.aborted;
      turnMetrics.emptyCompletion = isEmpty;

      // A usage limit is not an empty reply: retrying hits the same limit and
      // hides the reason. Say so instead (finalReplyGuarantee: usage_limit).
      const hitUsageLimit = isUsageLimitError({ message: turnError });
      if (
        isEmpty &&
        !hitUsageLimit &&
        !options?._isSilentRetry &&
        !options?._isContextCompressRetry
      ) {
        console.warn(
          `[AgentService] Empty completion detected (model returned 0 tokens of content). ` +
            `Silently retrying once to self-heal — likely caused by a stale orphaned tool_use ` +
            `in history that gets fixed on reload. chatId=${chatId} model=${config.model}`,
        );

        // Don't save the empty assistant message. Don't yield 'done'. Just
        // re-invoke ourselves with the same userMessage but flagged as a
        // silent retry so we don't loop, and skip re-saving the user msg.
        for await (const chunk of this.streamAgentInternal(
          chatId,
          userMessage,
          config,
          {
            ...options,
            _isSilentRetry: true,
            _skipSaveUserMessage: true,
            _reuseAssistantMessageId: assistantMessageId,
          },
        )) {
          // The retry skips the gate and runs under this turn's lease.
          if (chunk.type === "done") releaseConcurrencyLease();
          yield chunk;
        }

        // Reset streaming state and return — the recursive call handled everything.
        this.sessionManager.setStreaming(chatId, false);
        return;
      }

      if (isEmpty && options?._isSilentRetry) {
        // Second attempt also empty. This used to return without saving or
        // yielding "done", which left the user with no reply and no reason.
        // It now falls through: the final-reply guarantee below records a
        // short note and the turn completes like any other, so the parent
        // passes a non-empty message to the UI.
        console.warn(
          `[AgentService] Silent retry also returned empty completion — ` +
            `closing the turn with a visible note. chatId=${chatId}`,
        );
      }

      // 4.1. Final-reply guarantee (agent/finalReplyGuarantee.ts): never save a
      // turn the user cannot read. Tools ran or the model reasoned and no
      // visible text followed, even after the wrap-up and its text-first
      // retry, so close with a short note that says why and how to continue.
      // No model call — it cannot fail the way the model did.
      if (
        needsFinalReplyFallback({
          sequence,
          assistantText,
          toolCallCount: toolCalls.length,
          aborted: abortController.signal.aborted,
          isWrapUpContinuation: Boolean(options?._isWrapUpContinuation),
          providerStreamFailed: providerStreamFailed || wrapUpRefused,
        })
      ) {
        const reason = classifyNoReply({
          yieldedToUser: isYieldRequested(chatId),
          wrapUp: wrapUpOutcome,
          toolCallCount: toolCalls.length,
          thinkingText,
          providerError: turnError,
        });
        const { pendingSteps } = await this.loadPendingPlanState(chatId);
        const note = buildNoReplyFallback({
          reason,
          toolNames: toolCalls.map((call) => call.toolName),
          errorMessage:
            reason === "usage_limit"
              ? turnError
              : wrapUpOutcome.kind === "error"
                ? wrapUpOutcome.message
                : undefined,
          pendingPlanSteps: pendingSteps,
        });
        console.warn(
          `[TurnEnd:no-reply-fallback] ${JSON.stringify({
            ts: new Date().toISOString(),
            chatId,
            route: usePiAi ? "pi-ai" : "ai-sdk",
            provider: config.provider,
            model: config.model,
            reason,
            wrapUp: wrapUpOutcome.kind,
            toolCallCount: toolCalls.length,
            thinkingChars: thinkingText.length,
          })}`,
        );
        const lead = assistantText.trim() ? "\n\n" : "";
        const merged = mergeWrapUpTextIntoState(
          { assistantText, thinkingText, toolCalls, toolResults, sequence },
          note,
        );
        assistantText = merged.assistantText;
        sequence = merged.sequence;
        yield createChatStreamChunk(
          "text-delta",
          { text: lead + note },
          chatId,
        ) as StreamChunk & { chatId: string };
      }

      // Grade this turn's memory searches against the answer the agent
      // actually produced. Deliberately placed AFTER both empty-completion
      // early-returns: grading against an empty answer would mark every
      // retrieved memory as unused and mint false negatives at scale.
      //
      // Fire-and-forget — retrieval telemetry must never delay or fail a turn.
      if (assistantText.trim().length > 0) {
        // Chat turns stay fire-and-forget: the process outlives the turn, so a
        // detached submit completes. Job runs must AWAIT the same helper (see
        // runIsolatedJobSession) because their process can exit first.
        void gradeRunSearchOutcomes({
          runKey: chatId,
          answerText: assistantText,
          surface: "chat",
        });
      }

      // 4. Save assistant message with thinking and tool calls
      const assistantMsg: StoredMessage = createAssistantStoredMessage({
        chatId,
        model: config.model,
        assistantText,
        thinkingText,
        toolCalls,
        toolResults,
        sequence, // Pass V1-style sequence
        stableId: assistantMessageId, // Reuse the same ID from checkpoints
        usage: tokenUsage,
        delegationFinishFor: delegationFinishFor ?? undefined,
      });
      // Searches that ran this turn recorded their searchId by toolCallId; copy
      // them onto the stored tool calls so the local row and the synced row both
      // name the QueryLog each call produced.
      {
        const { applySearchTags } = await import("./storage/trainingSync.js");
        applySearchTags(assistantMsg.toolCalls);
      }
      const streamStorage = resolveStreamStorage();
      if (streamStorage) {
        if (checkpointInserted) {
          // Checkpoint row already exists — UPDATE to final (complete) state
          await streamStorage.updateMessage(
            chatId,
            assistantMessageId,
            assistantMsg,
          );
        } else {
          await streamStorage.saveMessage(chatId, assistantMsg);
        }
        assistantMessageSaved = true;
      }

      // 4.4. Attach turn measurements to the row that was just written, then
      // report the same numbers in aggregate.
      await recordTurnMetricsOnce("completed");

      // Export and summarization below are housekeeping; the turn ends here.
      releaseConcurrencyLease();

      // 4.5. Yield done chunk to signal stream completion to frontend
      // Include finalMessage so the UI finalizes with the server-assigned id.
      // agent:complete also delivers finalMessage — duplicate done is suppressed
      // in gateway.ts and useAgent.ts.
      yield {
        type: "done",
        chatId,
        // cutOff: the last model step hit the output limit. Cloud runs (memory agent_runs) use it to
        // resume or pause a build instead of treating Pen's last narration as the answer (#947).
        payload: {
          finalMessage: assistantMsg,
          ...(turnMetrics.modelFinishReason === "length" ? { cutOff: true } : {}),
        },
        timestamp: new Date().toISOString(),
      } as StreamChunk & { chatId: string };

      // 5. Export chat to ~/Papr/ folder
      const allMessages = await this.storageManager.loadMessages(chatId);
      const chatMeta = await this.storageManager.getChat(chatId);
      await this.chatExporter.exportChat(
        chatId,
        chatMeta?.title || null,
        allMessages,
      );

      // 6. Check if summarization is needed
      // Use actual context size (from AI SDK or tokenUsage) not just message tokens
      const stats = await this.storageManager.getChatStats(chatId);

      const actualContextTokens = this.resolveActualContextTokens({
        peakContextTokens,
        piAiContextTokens,
      });
      const messageTokens = stats.token_count;

      console.log(`[AgentService] 📊 Chat stats after stream:`);
      console.log(
        `  Messages in DB: ${stats.message_count}, has_summary: ${stats.has_summary}`,
      );
      console.log(`  Message tokens (DB): ${messageTokens}`);
      console.log(`  Actual context tokens: ${actualContextTokens}`);
      console.log(
        `  Context overhead: ${actualContextTokens - messageTokens} tokens (system prompts, tools, attachments, etc.)`,
      );

      const estimatedFullContextTokens = Math.ceil(
        JSON.stringify(messages).length / 4,
      );
      const contextSize = Math.max(
        actualContextTokens || 0,
        estimatedFullContextTokens,
      );

      this.scheduleBackgroundSummarization(chatId, {
        messageCount: stats.message_count,
        estimatedHistoryTokens: estimatedFullContextTokens,
        actualContextTokens: contextSize,
        hasSummary: stats.has_summary,
        provider: config.provider,
      });
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      turnError = errorMessage.slice(0, 300);
      const isAbort =
        abortController.signal.aborted ||
        errorMessage.toLowerCase().includes("abort") ||
        errorMessage.includes("aborted");

      await persistIncompleteAssistant({
        asAbort: isAbort,
        errorMessage: isAbort ? undefined : errorMessage,
      });

      if (!isAbort) {
        throw error;
      }
    } finally {
      // Clean up pending checkpoint timer before final persist
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
      await persistIncompleteAssistant({ asAbort: true });

      // Strictly after the persist above: on the interrupted path that call is
      // what writes the row these measurements annotate. A no-op when the
      // happy path already recorded them.
      await recordTurnMetricsOnce("interrupted");

      releaseConcurrencyLease();

      // Only clear session state if this stream still owns the abort controller.
      // If a new stream started (e.g. from the auto-send queue) it will have replaced
      // the controller already — don't clobber its state.
      // The lease is released at `done`, so the next turn can own the chat by now;
      // it cleared the in-flight map itself when it started.
      if (this.sessionManager.clearStreamingStateIfOwner(chatId, abortController)) {
        clearInFlightToolResults(chatId);
      }
      // Token-guarded for the same reason as the line above: by the time this
      // runs, the next turn may already own the chat.
      if (liveTurnToken !== null) endLiveTurn(chatId, liveTurnToken);

      if (!options?.isSubAgentTrigger) {
        void import("./SubAgentResponseTrigger.js")
          .then(({ flushPendingDelegationNotifications }) =>
            flushPendingDelegationNotifications(chatId),
          )
          .catch((err) => {
            console.warn(
              `[AgentService] Failed to flush delegation notifications for ${chatId}:`,
              err,
            );
          });
      }
    }
  }

  /**
   * Stop streaming for a specific chat.
   * Also releases the concurrency lease immediately so a new stream can start.
   */
  async stopStreaming(chatId: string): Promise<void> {
    markChatDiagnosticsCancelled(chatId);
    await this.sessionManager.abortSession(chatId);
    // Release concurrency lease immediately so replacement streams don't queue.
    // The generator's finally block will also call release(), but that's a no-op
    // if the lease was already released (token won't match).
    const { getAgentStreamConcurrencyGate } =
      await import("./agent/agentStreamConcurrency.js");
    getAgentStreamConcurrencyGate().forceReleaseByChatId(chatId);
  }

  private static readonly SUMMARIZE_MESSAGE_THRESHOLD = 40;
  private static readonly SUMMARIZE_HISTORY_TOKEN_THRESHOLD = 40_000;
  private static readonly SUMMARIZE_CONTEXT_THRESHOLD = 60_000;

  /** Fire-and-forget Papr /compress after a turn when size thresholds are met. */
  private scheduleBackgroundSummarization(
    chatId: string,
    params: {
      messageCount: number;
      estimatedHistoryTokens: number;
      actualContextTokens: number;
      hasSummary: boolean;
      provider?: Provider;
      force?: boolean;
    },
  ): void {
    if (
      !this.shouldTriggerSummarization({
        messageCount: params.messageCount,
        estimatedHistoryTokens: params.estimatedHistoryTokens,
        actualContextTokens: params.actualContextTokens,
        provider: params.provider,
      })
    ) {
      console.log(
        `[AgentService] ℹ️  Below summarization thresholds ` +
          `(context=${params.actualContextTokens}, msgs=${params.messageCount})`,
      );
      return;
    }

    console.log(
      `[AgentService] 🔄 Post-turn background summarization for ${chatId} ` +
        `(context=${params.actualContextTokens}, msgs=${params.messageCount}, ` +
        `has_summary=${params.hasSummary})`,
    );
    this.triggerSummarization(chatId, {
      force: params.force ?? params.hasSummary,
    }).catch(console.error);
  }

  /** Whether a chat needs summarization based on size thresholds. */
  private shouldTriggerSummarization(params: {
    messageCount: number;
    estimatedHistoryTokens: number;
    actualContextTokens?: number;
    provider?: Provider;
  }): boolean {
    if (params.messageCount >= AgentService.SUMMARIZE_MESSAGE_THRESHOLD) {
      return true;
    }
    const historyThreshold = params.provider
      ? resolveSummarizeHistoryTokenThreshold(params.provider)
      : AgentService.SUMMARIZE_HISTORY_TOKEN_THRESHOLD;
    if (params.estimatedHistoryTokens >= historyThreshold) {
      return true;
    }
    if (
      (params.actualContextTokens ?? 0) >=
      AgentService.SUMMARIZE_CONTEXT_THRESHOLD
    ) {
      return true;
    }
    return false;
  }

  /**
   * Full context window for summarization decisions.
   *
   * Takes the turn's peak rather than the last stream's: a wrap-up or plan
   * continuation runs on a fresh, small context, so reading the final figure
   * would report a 384K turn as 5K and never summarize.
   *
   * There is deliberately no fall back to the turn's token totals. Those are
   * sums over every billed request in the turn, so a 4-step turn holding a
   * 388K context reports 1.5M prompt tokens — a quantity, not a window size.
   * Both surviving sources are per-step, and if neither was ever populated then
   * no step was observed and there is no context to report.
   */
  private resolveActualContextTokens(params: {
    peakContextTokens: number;
    piAiContextTokens: number;
  }): number {
    if (params.piAiContextTokens > 0) {
      return params.piAiContextTokens;
    }
    return Math.max(0, params.peakContextTokens);
  }

  /** Manual or slash-command summarization. */
  async summarizeChat(chatId: string): Promise<{
    success: boolean;
    has_summary: boolean;
    error?: string;
  }> {
    try {
      await this.triggerSummarization(chatId);
      const stats = await this.storageManager.getChatStats(chatId);
      if (stats.has_summary) {
        return { success: true, has_summary: true };
      }
      return {
        success: false,
        has_summary: false,
        error:
          "Summarization did not produce a summary. Check API keys and gateway logs.",
      };
    } catch (error) {
      return {
        success: false,
        has_summary: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  /**
   * Trigger summarization for a chat (background operation).
   *
   * Strategy:
   * 1. Skip if a fresh summary (< 30 min old) already exists — prevents hammering
   *    the API every single turn once the threshold is crossed.
   * 2. Try the storage provider's built-in compress (Papr /compress for papr/hybrid modes).
   * 3. Try Papr /compress directly with a raw API key — covers the case where we're in
   *    local SQLite mode but a PAPR_API_KEY is still configured.
   * 4. Fall back to local LLM summarization (generateText with cheapest available model).
   */
  private async triggerSummarization(
    chatId: string,
    options?: { force?: boolean },
  ): Promise<void> {
    try {
      console.log(`🔄 Summarization triggered for chat ${chatId}`);

      // --- Step 0: Dedup — skip if a fresh summary exists (unless forced refresh) ---
      if (!options?.force) {
        const existing = await this.storageManager.getSummary(chatId);
        if (existing?.last_fetched_at) {
          const ageMs =
            Date.now() - new Date(existing.last_fetched_at).getTime();
          if (ageMs < 30 * 60 * 1000) {
            console.log(
              `✓ Summary already fresh for ${chatId} (${Math.round(ageMs / 60000)}m old), skipping`,
            );
            return;
          }
        }
      }

      // --- Step 1: Provider-native compress (works for papr + hybrid modes) ---
      const providerSummary =
        await this.storageManager.fetchAndCacheSummary(chatId);
      if (providerSummary) {
        console.log(
          `✓ Summary from storage provider for ${chatId}: topics=[${providerSummary.topics?.join(", ")}]`,
        );
        return;
      }

      // --- Step 2: Direct Papr /compress (local mode only — papr/hybrid already tried in step 1) ---
      const storageMode = this.storageManager.getMode() ?? "local";
      const { getApiKeys } = await import("../utils/keyResolver.js");
      const keys = await getApiKeys(["PAPR_API_KEY"]);
      if (storageMode === "local" && keys.PAPR_API_KEY) {
        try {
          const PaprModule = await import("@papr/memory");
          const PaprClient = PaprModule.default;
          const papr = new PaprClient({
            xAPIKey: keys.PAPR_API_KEY,
          });
          const { paprSessionUserQuery } = await import(
            "./storage/paprSessionScope.js"
          );
          const response = await papr.messages.sessions.compress(chatId, {
            maxRetries: 0,
            query: paprSessionUserQuery(),
          });
          if (response.summaries) {
            const s = response.summaries;
            const { extractEnhancedFields } =
              await import("./storage/summaryFormatting.js");
            const summary: import("./storage/IStorageProvider.js").StoredSummary =
              {
                short_term: s.short_term ?? "",
                medium_term: s.medium_term ?? "",
                long_term: s.long_term ?? "",
                topics: s.topics ?? [],
                last_updated: s.last_updated ?? new Date().toISOString(),
                enhanced: extractEnhancedFields(response),
                fetched_from_papr: true,
                last_fetched_at: new Date().toISOString(),
              };
            await this.storageManager.saveSummary(chatId, summary);
            console.log(
              `✓ Summary from Papr /compress for ${chatId}: topics=[${summary.topics.join(", ")}]`,
            );
            return;
          }
        } catch (paprError) {
          console.warn(
            `[AgentService] Papr /compress failed, using local LLM fallback:`,
            paprError,
          );
        }
      }

      // --- Step 3: Local LLM summarization fallback ---
      await this.generateAndSaveLocalSummary(chatId);
    } catch (error) {
      console.error(
        `[AgentService] Summarization failed for ${chatId}:`,
        error,
      );
    }
  }

  /**
   * Generate a hierarchical conversation summary using a local LLM call.
   *
   * Produces three levels (matching Papr's /compress structure):
   *   - short_term:  last 15 messages compressed
   *   - medium_term: last ~100 messages compressed
   *   - long_term:   full session compressed (key decisions, files, current focus)
   *   - topics:      5–10 key topics discussed
   *
   * Uses the cheapest available model (gpt-5-mini → claude-haiku-4-5 → gemini-flash).
   * Input capped at 50K chars to stay within context limits.
   */
  private async generateAndSaveLocalSummary(chatId: string): Promise<void> {
    console.log(`📦 Generating local LLM summary for ${chatId}`);

    const messages = await this.storageManager.loadMessages(chatId);
    if (messages.length < 10) {
      console.log(
        `[AgentService] Too few messages (${messages.length}) for local summary`,
      );
      return;
    }

    // Build plain-text representation — strip tool call JSON, keep text only
    const conversationText = messages
      .map((m) => {
        const role = m.role === "user" ? "User" : "Assistant";
        return `${role}: ${m.content || "(no text)"}`;
      })
      .join("\n\n");

    // Cap input — 50K chars ≈ 12K tokens, enough for a quality summary
    const MAX_INPUT_CHARS = 50_000;
    const last15 = messages
      .slice(-15)
      .map(
        (m) =>
          `${m.role === "user" ? "User" : "Assistant"}: ${m.content || "(no text)"}`,
      )
      .join("\n\n");
    const last100 = messages
      .slice(-100)
      .map(
        (m) =>
          `${m.role === "user" ? "User" : "Assistant"}: ${m.content || "(no text)"}`,
      )
      .join("\n\n");
    const fullText =
      conversationText.length > MAX_INPUT_CHARS
        ? conversationText.substring(conversationText.length - MAX_INPUT_CHARS)
        : conversationText;

    // Select cheapest available model (OAuth or API key)
    const { generateCheapSummaryText } =
      await import("../utils/cheapSummarizerModel.js");

    const systemPrompt = `You are a conversation summarizer. Produce a JSON object with exactly these four fields:

{
  "short_term": "1-2 paragraphs summarizing the last 15 messages. Focus on what just happened.",
  "medium_term": "3-5 paragraphs summarizing the last ~100 messages. Include key decisions and file changes.",
  "long_term": "Comprehensive summary of the full session. Cover: current focus, files accessed, key decisions, failed approaches, next steps, and important technical details.",
  "topics": ["array", "of", "5-10", "key", "topics"]
}

RULES:
- Always prefer RECENT context over older context.
- Be specific: include file paths, function names, error messages, API endpoints.
- Bias the long_term summary heavily towards what we are working on RIGHT NOW.
- Output ONLY the JSON object — no markdown, no explanation.`;

    const userPrompt = `Generate a summary for this conversation.

=== FULL SESSION (last 50K chars) ===
${fullText}

=== LAST 100 MESSAGES ===
${last100.substring(0, 20_000)}

=== LAST 15 MESSAGES ===
${last15.substring(0, 8_000)}`;

    let rawText = "";
    try {
      const result = await generateCheapSummaryText(
        systemPrompt,
        userPrompt,
        2000,
      );
      if (!result) {
        console.warn(
          `[AgentService] No provider available for local summarization (OAuth or API key required)`,
        );
        return;
      }
      rawText = result.trim();
    } catch (llmError) {
      console.error(`[AgentService] LLM summarization call failed:`, llmError);
      return;
    }

    // Parse — strip markdown fences if the model wrapped the JSON
    interface SummaryJson {
      short_term?: string;
      medium_term?: string;
      long_term?: string;
      topics?: unknown;
    }
    let parsed: SummaryJson | null = null;

    try {
      const cleaned = rawText
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```\s*$/, "")
        .trim();
      parsed = JSON.parse(cleaned) as SummaryJson;
    } catch {
      console.error(
        `[AgentService] Failed to parse local summary JSON:`,
        rawText.substring(0, 200),
      );
      return;
    }

    if (!parsed || typeof parsed.long_term !== "string" || !parsed.long_term) {
      console.error(`[AgentService] Parsed summary missing long_term field`);
      return;
    }

    const topics = Array.isArray(parsed.topics)
      ? (parsed.topics as unknown[]).filter(
          (t): t is string => typeof t === "string",
        )
      : [];

    const summary: import("./storage/IStorageProvider.js").StoredSummary = {
      short_term:
        typeof parsed.short_term === "string" ? parsed.short_term : "",
      medium_term:
        typeof parsed.medium_term === "string" ? parsed.medium_term : "",
      long_term: parsed.long_term,
      topics,
      last_updated: new Date().toISOString(),
      fetched_from_papr: false,
      last_fetched_at: new Date().toISOString(),
    };

    await this.storageManager.saveSummary(chatId, summary);
    console.log(
      `✓ Local summary saved for ${chatId} (${summary.long_term.length} chars, topics=[${topics.join(", ")}])`,
    );
  }

  // ===== Chat Operations =====

  /**
   * Get chat history
   */
  async getChatHistory(
    chatId: string,
    limit?: number,
    skip?: number,
  ): Promise<StoredMessage[]> {
    return await this.storageManager.loadMessages(chatId, limit, skip);
  }

  /**
   * Delete a chat
   */
  async deleteChat(chatId: string): Promise<void> {
    // Clear session if active
    await this.sessionManager.clearSession(chatId);

    getUserMemoryContextService().clearChatBootstrap(chatId);

    // Delete from storage
    await this.storageManager.deleteChat(chatId);
  }

  /**
   * List all chats
   */
  async listChats() {
    return await this.storageManager.listChats();
  }

  /**
   * Get chat stats
   */
  async getChatStats(chatId: string) {
    return await this.storageManager.getChatStats(chatId);
  }

  /**
   * Cheap read for the context meter: how full the window is, and what the
   * last turn cost.
   *
   * Deliberately does NOT build the system prompt or tool schemas — that is
   * `inspectContext`, which costs hundreds of milliseconds and is only needed
   * when the user opens the breakdown. Both numbers are provider-reported
   * rather than estimated, so the ring and the invoice cannot disagree — but
   * they are two different measurements, see the fill comment below.
   */
  async getContextMeter(
    chatId: string,
    selectedModel: string,
    uiContextLimit?: number,
  ) {
    const session = this.sessionManager.getSessionIfExists(chatId);
    const model = session?.config.model ?? selectedModel;
    const provider = session?.config.provider ?? resolveProviderForModel(model);
    const contextLimit =
      session?.config.contextLimit ??
      (typeof uiContextLimit === "number" &&
      Number.isFinite(uiContextLimit) &&
      uiContextLimit > 0
        ? uiContextLimit
        : undefined);

    const modelWindow = resolveModelContextWindow(provider, model);
    const effectiveWindow = resolveEffectiveContextWindow(
      provider,
      model,
      contextLimit,
    );

    let lastTurn: Awaited<
      ReturnType<StorageManager["getTurnUsage"]>
    >["lastTurn"] = null;
    let recentTurns: Awaited<
      ReturnType<StorageManager["getTurnUsage"]>
    >["recentTurns"] = [];
    let totals: Awaited<
      ReturnType<StorageManager["getTurnUsage"]>
    >["totals"] = {
      turns: 0,
      cost: 0,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
    };
    try {
      const usage = await this.storageManager.getTurnUsage(chatId);
      lastTurn = usage.lastTurn;
      recentTurns = usage.recentTurns;
      totals = usage.totals;
    } catch (error) {
      console.warn(
        "[AgentService] getContextMeter: turn usage unavailable:",
        error instanceof Error ? error.message : error,
      );
    }

    // Fill is the largest SINGLE request the turn made, not the turn's billed
    // total. Those diverge by step count: a 107-step turn in this workspace
    // billed 199,803 prompt tokens against a measured 148,410-token peak, and
    // the gap grows without bound as steps do. `prompt_tokens` sums every
    // step, so using it here would report the invoice as fullness and peg the
    // ring at 100% on any long turn.
    const measuredPeak = lastTurn?.peakContextTokens ?? 0;
    let fillSource: "live" | "measured" | "billed" | "none" = !lastTurn
      ? "none"
      : measuredPeak > 0
        ? "measured"
        : "billed";

    // A missing peak dates the row rather than just lacking a field: the peak
    // and step columns arrived in the same migration and are always both set
    // or both null (3,695 rows to 5 in this workspace, no mixed case). Those
    // older rows also predate the turn total being summed, so their
    // `prompt_tokens` still is one request and must NOT be divided by steps.
    // Clamped because a stale row may name a window the current model lacks.
    //
    // `prompt_tokens` alone is not the request size on Anthropic: cached
    // prefixes are billed and reported separately, so a well-cached turn
    // records 32 input tokens against 3.1M cache reads. Reading only the
    // first is how a full window measured 0%. Adding them back is what
    // `resolveStepContextTokens` does for the live path, for the same reason.
    const billedRequestTokens = lastTurn
      ? lastTurn.promptTokens +
        lastTurn.cacheReadTokens +
        lastTurn.cacheWriteTokens
      : 0;
    const fallback = Math.min(billedRequestTokens, effectiveWindow);

    // An in-flight turn outranks the last finished one: it is the context the
    // user is watching fill. Same measurement as `turn_peak_context_tokens`,
    // so the number does not jump when the turn lands and the row is written.
    // Before the first step lands there is nothing measured yet, and showing 0%
    // would be a visible drop from whatever the ring read a second ago. Hold
    // the previous turn's fill until the live number exists.
    const restingFill = fillSource === "measured" ? measuredPeak : fallback;
    const live = readFreshLiveTurn(chatId);
    if (live?.peakContextTokens) fillSource = "live";

    return {
      model,
      provider,
      modelWindow,
      effectiveWindow,
      userCap: contextLimit ?? null,
      // Never clamp peak — the ring may exceed 100% when the last request was
      // larger than the user's history cap (tools + system are not capped).
      // `||`, not `??`: a live turn starts at 0, which is not "measured".
      usedTokens: live?.peakContextTokens || restingFill,
      fillSource,
      lastTurn,
      recentTurns,
      totals,
      liveTurn: live
        ? {
            model: live.model,
            startedAt: new Date(live.startedAt).toISOString(),
            elapsedMs: Date.now() - live.startedAt,
            steps: live.steps,
            toolCalls: live.toolCalls,
            peakContextTokens: live.peakContextTokens,
          }
        : null,
    };
  }

  /** Last user message in history, for memory search query in context inspector. */
  private getLastUserMessageForInspect(history: unknown[]): string {
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i];
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const msg = entry as { role?: unknown; content?: unknown };
      if (msg.role !== "user" || typeof msg.content !== "string") {
        continue;
      }
      return msg.content;
    }
    return "[Next user message will appear here]";
  }

  /**
   * Get detailed context breakdown for inspection
   * Shows what will be sent to the LLM on next turn
   *
   * CRITICAL: This MUST use the exact same logic as streamText() to ensure
   * the context inspector shows exactly what the LLM sees
   */
  async inspectContext(
    chatId: string,
    selectedModel: string,
    uiFocus?: UiAgentFocusContext,
  ) {
    // Match streamAgent: lazy-load keys so hybrid mode + memory bootstrap work in /context
    await this.ensureKeysLoaded();

    // Get actual model from active session if it exists, otherwise use selectedModel
    let actualModel = selectedModel;
    const session = this.sessionManager.getSessionIfExists(chatId);
    if (session) {
      actualModel = session.config.model;
      console.log(
        `[AgentService] Context inspector: using session model ${actualModel} instead of UI model ${selectedModel}`,
      );
    } else {
      console.log(
        `[AgentService] Context inspector: no active session, using UI model ${selectedModel}`,
      );
    }

    // Load history - EXACTLY the same way as the actual agent run
    const historyRaw = await this.storageManager.loadMessagesForLLM(chatId);

    // Extract summary if present (injected by storage providers)
    // This MUST match the logic in streamText() to show exactly what LLM sees
    let conversationSummary: string | undefined;
    const history = historyRaw.filter((msg) => {
      if (typeof msg === "object" && msg !== null && "__summary" in msg) {
        conversationSummary = (msg as { __summary: string }).__summary;
        return false; // Remove __summary from history
      }
      return true; // Keep in history
    });

    // Load skills
    let enabledSkills: Array<{
      id: string;
      name: string;
      description: string;
    }> = [];
    try {
      const { getSkillService } = await import("./SkillService.js");
      const skillService = getSkillService();
      const skills = await skillService.listSkills();
      enabledSkills = skills
        .filter((s: any) => s.enabled)
        .map((s: any) => ({
          id: s.id,
          name: s.name,
          description: s.description,
        }));
    } catch {
      // Skills not initialized yet
    }

    // Build system prompt (same as actual agent run)
    const systemPrompt = await this.buildContextualSystemPrompt(
      chatId,
      history,
      enabledSkills,
      undefined, // No provider context in getContextSize
    );

    // Get all available tools
    const allTools = this.toolRegistry.getTools();
    // The payload the provider receives, not `JSON.stringify(tool.inputSchema)`
    // — that serializes Zod's internal `_def` tree, which both mis-sizes the
    // block (2.31x over) and shows the reader a schema no provider ever sees.
    const toolSchemas = Object.entries(allTools).map(
      ([id, tool]: [string, any]) => {
        const wire = toolWirePayload(id, tool);
        return {
          id,
          description: wire.description,
          parameters: wire.input_schema,
          tokens: estimateToolTokens(id, tool),
        };
      },
    );

    // Load workspace context separately for display
    // NOTE: Workspace files are ALREADY in the system prompt
    // We load them separately here just to show users what's included
    let workspaceFiles: Array<{ name: string; content: string; size: number }> =
      [];
    try {
      const workspaceService = getWorkspaceService();
      const ctx = await workspaceService.loadWorkspaceContext();
      workspaceFiles = ctx.files.map((f) => ({
        name: f.name,
        content: f.content,
        size: f.content.length,
      }));
      // Add daily logs
      ctx.dailyLogs.forEach((log) => {
        workspaceFiles.push({
          name: log.name,
          content: log.content,
          size: log.content.length,
        });
      });
    } catch {
      // No workspace context
    }

    // Load active plans
    let activePlans: Array<{
      planId: string;
      title: string;
      steps: Array<{ id: string; description: string; status: string }>;
    }> = [];
    try {
      const { getPlanService } = await import("./PlanService.js");
      const planService = getPlanService();
      await planService.initialize();
      const plans = await planService.getActivePlansForChat(chatId);
      activePlans = plans.map((p) => ({
        planId: p.planId,
        title: p.title,
        steps: p.steps,
      }));
    } catch {
      // No plans
    }

    const nextUserMessage = this.getLastUserMessageForInspect(history);
    const memoryContextService = getUserMemoryContextService();
    const memoryBootstrapOnNextTurn =
      memoryContextService.willInjectOnNextSend(chatId, history) ||
      shouldBootstrapUserMemory(history);

    let memoryContextBlocks: string[] = [];
    if (memoryBootstrapOnNextTurn) {
      try {
        memoryContextBlocks = await memoryContextService.getMemoryContextBlocks(
          chatId,
          nextUserMessage,
          history,
          { mode: "inspect" },
        );
      } catch (error) {
        console.warn(
          "[AgentService] Context inspector memory bootstrap failed:",
          error,
        );
      }
    }

    const activePlansContext = await this.loadActivePlansContext(chatId);
    const focusContextMessage =
      await getAgentFocusContextService().buildFocusMessage(uiFocus);
    const resolvedFocus =
      await getAgentFocusContextService().resolveFocusContext(uiFocus);

    // Format messages for model (same as actual run)
    const messages = buildModelMessages(
      history,
      "[Next user message will appear here]",
      systemPrompt,
      conversationSummary,
      memoryContextBlocks,
      activePlansContext,
      focusContextMessage,
    );

    // Count tokens (rough estimate: 1 token ≈ 4 chars)
    const estimateTokens = (text: string) => Math.ceil(text.length / 4);

    let goalsOkrsContent: string | null = null;
    let useCasesContent: string | null = null;
    let syncTiersContent: string | null = null;
    let relatedMemoryContent: string | null = null;
    for (const block of memoryContextBlocks) {
      const kind = classifyMemoryBlock(block);
      if (kind === "parse_goals") {
        goalsOkrsContent = block;
      } else if (kind === "parse_usecases") {
        useCasesContent = block;
      } else if (kind === "sync_tiers") {
        syncTiersContent = block;
      } else if (kind === "related_memory") {
        relatedMemoryContent = block;
      }
    }
    const goalsOkrsTokens = goalsOkrsContent
      ? estimateTokens(goalsOkrsContent)
      : 0;
    const useCasesTokens = useCasesContent
      ? estimateTokens(useCasesContent)
      : 0;
    const syncTiersTokens = syncTiersContent
      ? estimateTokens(syncTiersContent)
      : 0;
    const relatedMemoryTokens = relatedMemoryContent
      ? estimateTokens(relatedMemoryContent)
      : 0;
    const memoryBootstrapTokens =
      goalsOkrsTokens + useCasesTokens + syncTiersTokens + relatedMemoryTokens;

    // Break down token counts
    const systemPromptTokens = estimateTokens(systemPrompt);

    // Conversation summary is injected as a USER message, not in system prompt
    const conversationSummaryTokens = conversationSummary
      ? estimateTokens(conversationSummary)
      : 0;

    let historyTokens = 0;
    const messageBreakdown: Array<{
      role: string;
      tokens: number;
      preview: string;
    }> = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];

      // Skip system prompt (shown in separate section)
      if (msg.role === "system") {
        continue;
      }

      // Skip conversation summary user message (shown in separate section)
      if (
        msg.role === "user" &&
        typeof msg.content === "string" &&
        msg.content.startsWith("[CONVERSATION CONTEXT - Earlier messages")
      ) {
        continue;
      }

      // Skip Papr memory bootstrap blocks (shown in memoryBootstrap section)
      if (
        msg.role === "user" &&
        typeof msg.content === "string" &&
        isMemoryContextUserMessage(msg.content)
      ) {
        continue;
      }

      // Skip active plans block (shown in plans section)
      if (
        msg.role === "user" &&
        typeof msg.content === "string" &&
        msg.content.startsWith(ACTIVE_PLANS_MESSAGE_PREFIX)
      ) {
        continue;
      }

      // Skip focus context block (shown in focusContext section)
      if (
        msg.role === "user" &&
        typeof msg.content === "string" &&
        msg.content.startsWith(AGENT_FOCUS_CONTEXT_PREFIX)
      ) {
        continue;
      }

      // Skip tool messages - they'll be merged with their associated assistant message
      if (msg.role === "tool") {
        continue;
      }

      // Handle user and assistant messages
      let content = "";
      if (typeof msg.content === "string") {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        // Structured content (assistant with tool-calls)
        const textParts = msg.content.filter((p: any) => p.type === "text");
        const toolCallParts = msg.content.filter(
          (p: any) => p.type === "tool-call",
        );

        if (textParts.length > 0) {
          content = textParts.map((p: any) => p.text).join(" ");
        }

        // If this assistant message has tool-calls, look for the next tool message
        if (toolCallParts.length > 0) {
          const toolNames = toolCallParts
            .map((p: any) => p.toolName)
            .join(", ");
          content += `\n→ Called tools: ${toolNames}`;

          // Look ahead for the tool results message (should be next)
          if (i + 1 < messages.length && messages[i + 1].role === "tool") {
            const toolMsg = messages[i + 1];
            if (Array.isArray(toolMsg.content)) {
              const toolResultParts = toolMsg.content.filter(
                (p: any) => p.type === "tool-result",
              );
              if (toolResultParts.length > 0) {
                // Show more useful preview (500 chars per result - matches LLM history truncation)
                // This gives enough context to understand what happened without overwhelming the UI
                const resultSummaries = toolResultParts.map((p: any) => {
                  const resultStr = extractToolResultText(p);
                  const PREVIEW_LENGTH = 500; // ~125 tokens, matches history truncation
                  const truncated = resultStr.substring(0, PREVIEW_LENGTH);
                  const suffix =
                    resultStr.length > PREVIEW_LENGTH
                      ? `... [+${resultStr.length - PREVIEW_LENGTH} chars]`
                      : "";
                  return `${p.toolName}: ${truncated}${suffix}`;
                });
                content += `\n→ Tool results:\n${resultSummaries.join("\n")}`;
              }
            }
          }
        }
      }

      const tokens = estimateTokens(content);
      historyTokens += tokens;

      messageBreakdown.push({
        role: msg.role,
        tokens,
        preview: content.substring(0, 2000), // Allow longer preview for tool results
      });
    }

    const toolTokens = estimateToolBlockTokens(allTools);

    // Workspace files are ALREADY counted in systemPromptTokens
    // We don't add them separately to total
    // Just showing them for user visibility

    const focusContextTokens = focusContextMessage
      ? estimateTokens(focusContextMessage)
      : 0;

    const totalTokens =
      systemPromptTokens +
      conversationSummaryTokens +
      memoryBootstrapTokens +
      focusContextTokens +
      historyTokens +
      toolTokens;

    const chatStats = await this.storageManager.getChatStats(chatId);
    const syncStats = await this.storageManager.getChatSyncStats(chatId);
    const storageMode = this.storageManager.getMode() ?? "local";
    const paprConfigured = Boolean(this.storageManager.getConfig()?.paprApiKey);
    const paprUserId = getPaprUserId();

    return {
      model: actualModel,
      totalTokens,
      breakdown: {
        systemPrompt: {
          tokens: systemPromptTokens,
          content: systemPrompt,
          note: "Includes workspace files (MEMORY.md, IDENTITY.md, daily logs, etc.)",
        },
        conversationSummary: conversationSummary
          ? {
              tokens: conversationSummaryTokens,
              content: conversationSummary,
              note: "Injected as a user message before recent history",
            }
          : null,
        memoryBootstrap: {
          tokens: memoryBootstrapTokens,
          wouldRunOnNextTurn: memoryBootstrapOnNextTurn,
          deferredBootstrap: memoryContextService.willInjectOnNextSend(
            chatId,
            history,
          ),
          note: memoryBootstrapOnNextTurn
            ? memoryContextService.willInjectOnNextSend(chatId, history)
              ? "Deferred bootstrap ready — injects as user messages on your next send (after summary, before history)"
              : shouldBootstrapUserMemory(history)
                ? "First message starts background fetch — goals/memory inject on your second message (first response is not blocked)"
                : "Injected as user messages after summary, before chat history"
            : "Skipped on next turn (bootstrap already injected, or active chat with no pending fetch)",
          goalsOkrs: goalsOkrsContent
            ? { tokens: goalsOkrsTokens, content: goalsOkrsContent }
            : null,
          useCases: useCasesContent
            ? { tokens: useCasesTokens, content: useCasesContent }
            : null,
          syncTiers: syncTiersContent
            ? { tokens: syncTiersTokens, content: syncTiersContent }
            : null,
          relatedMemory: relatedMemoryContent
            ? { tokens: relatedMemoryTokens, content: relatedMemoryContent }
            : null,
        },
        messages: {
          tokens: historyTokens,
          count: messageBreakdown.length, // Count only what we actually show
          breakdown: messageBreakdown,
          note: "Each row is one message in the next prompt. Assistant rows include truncated tool results (~500 chars each) when that turn used tools.",
        },
        tools: {
          tokens: toolTokens,
          count: toolSchemas.length,
          schemas: toolSchemas,
        },
        workspaceFiles: {
          tokens: 0, // Already counted in system prompt
          count: workspaceFiles.length,
          files: workspaceFiles,
          note: "These files are embedded in the system prompt above (not counted separately)",
        },
        skills: {
          tokens: enabledSkills.reduce(
            (sum, s) => sum + estimateTokens(`${s.name}: ${s.description}`),
            0,
          ),
          count: enabledSkills.length,
          skills: enabledSkills,
          note: "Skill references are in system prompt (counted there)",
        },
        plans: {
          tokens: activePlansContext ? estimateTokens(activePlansContext) : 0,
          count: activePlans.length,
          plans: activePlans,
          note: "Injected as user message after history (not in cached system prompt)",
        },
        focusContext: {
          tokens: focusContextTokens,
          content: focusContextMessage ?? "",
          resolved: resolvedFocus ?? null,
          note: "Open mini-app / selected job + recent edits — injected as user message (volatile, cache-safe)",
        },
        paprSync: {
          tokens: 0,
          note: "Cloud sync status (memory tiers shown above when bootstrap runs)",
          storageMode,
          syncEnabled: storageMode === "hybrid" && paprConfigured,
          paprConfigured,
          paprUserId: paprUserId ?? null,
          hasLocalSummary: chatStats.has_summary,
          conversationSummaryInContext: Boolean(conversationSummary),
          memoryBootstrapOnNextTurn: memoryBootstrapOnNextTurn,
          messageCounts: {
            total: syncStats.total,
            synced: syncStats.synced,
            sync_pending: syncStats.sync_pending,
            sync_failed: syncStats.sync_failed,
            local: syncStats.local,
            papr_only: syncStats.papr_only,
          },
          recentSyncFailures: syncStats.recentFailures,
        },
      },
    };
  }

  // ===== Session Management =====

  /**
   * Get all active streaming sessions
   */
  getActiveSessions() {
    return this.sessionManager.getAllActiveSessions();
  }

  /**
   * Check if a chat is currently streaming
   */
  isStreaming(chatId: string): boolean {
    return this.sessionManager.isStreaming(chatId);
  }

  /**
   * Get tool registry
   */
  getToolRegistry(): ToolRegistry {
    return this.toolRegistry;
  }

  /**
   * Get storage manager
   */
  getStorageManager(): StorageManager {
    return this.storageManager;
  }

  /**
   * Get session manager
   */
  getSessionManager(): ChatSessionManager {
    return this.sessionManager;
  }

  /**
   * Check if two configs use the same provider (for API key reuse)
   */
  isSameProvider(
    config1: AgentConfigInternal,
    config2: Partial<AgentConfigInternal>,
  ): boolean {
    return config1.provider === config2.provider;
  }

  /**
   * Get title service
   */
  getTitleService(): TitleGenerationService | null {
    return this.titleService;
  }

  /**
   * Update OpenAI API key (for title generation)
   * Note: Title generation now handles OAuth/API key routing internally,
   * but keep this method for backwards compatibility
   */
  setOpenAIApiKey(_apiKey: string): void {
    if (!this.titleService) {
      this.titleService = new TitleGenerationService();
    }
    // No need to pass API key - service handles auth internally
  }

  /**
   * Shutdown service - cleanup all sessions
   */
  async shutdown(): Promise<void> {
    console.log("[AgentService] Shutting down");
    await this.sessionManager.clearAllSessions();
  }

  async runIsolatedJobSession(input: {
    jobId: string;
    runId: string;
    prompt: string;
    provider?: Provider;
    model?: string;
    fallbackProvider?: Provider;
    fallbackModel?: string;
    allowedToolIds?: string[];
    maxTurns?: number;
    appendLog?: (line: string) => Promise<void>;
    /** When set (sub-agent job), broadcast thinking/tool activity to MiniChatCard */
    delegationId?: string;
    /** Cloud agent gateway: skip IPC/keychain and use vault-resolved credentials */
    authOverride?: {
      apiKey: string;
      authType: "oauth" | "apiKey";
      usePaprProxy?: boolean;
    };
    /** Cloud agent gateway: Papr Memory API key for tool calls */
    paprApiKey?: string;
    /** Sub-agent runtime switches (memory/wiki/tools/search/caching/trimming). */
    runtime?: SubAgentRuntimeOptions;
    /** Replace-mode sub-agent: used as the whole system prompt. */
    systemPromptOverride?: string;
  }): Promise<{
    chatId: string;
    text: string;
    diagnostics: IsolatedJobRunDiagnostics;
  }> {
    if (!this.initialized) {
      throw new Error("AgentService not initialized");
    }

    const useSubagentHotPath =
      typeof input.delegationId === "string" &&
      input.delegationId.trim().length > 0;
    if (useSubagentHotPath) {
      const { enterInteractiveHotPath } = await import(
        "./gatewayInteractivePriority.js"
      );
      enterInteractiveHotPath("agent:subagent");
    }

    try {
    await this.ensureKeysLoaded();

    // Resolve default provider and model based on user's available authentication
    let provider = input.provider;
    let model = input.model;

    let apiKey: string | undefined;
    let authType: "oauth" | "apiKey" | undefined;
    let usePaprProxy: boolean | undefined;

    const isCloudGateway = process.env.GATEWAY_MODE === "cloud_agent";

    if (input.authOverride?.apiKey) {
      if (input.paprApiKey) {
        process.env.PAPR_API_KEY = input.paprApiKey;
      }

      if (isCloudGateway) {
        const cloudSession = await (
          await import("../utils/resolveJobProviderModel.js")
        ).resolveCloudAgentJobSessionFromAuthOverride({
          provider: input.provider,
          model: input.model,
          token: input.authOverride.apiKey,
          authType: input.authOverride.authType,
          usePaprProxy: input.authOverride.usePaprProxy,
        });
        provider = cloudSession.provider;
        model = cloudSession.model;
        apiKey = cloudSession.token;
        authType = cloudSession.authType;
        usePaprProxy = cloudSession.usePaprProxy;
      } else {
        apiKey = input.authOverride.apiKey;
        authType = input.authOverride.authType;
        usePaprProxy = input.authOverride.usePaprProxy;
      }
    }

    if (!isCloudGateway || !input.authOverride?.apiKey) {
      const resolved = await (
        await import("../utils/resolveJobProviderModel.js")
      ).resolveJobProviderModel({ provider, model });
      provider = resolved.provider;
      model = resolved.model;
    }

    if (!provider || !model) {
      throw new Error(
        "[AgentService] Failed to resolve provider/model for job session",
      );
    }

    console.log(
      `[AgentService] Resolved job provider/model: ${provider}/${model}`,
    );

    if (!input.authOverride?.apiKey) {
      const sessionAuth = await (
        await import("../utils/resolveJobSessionAuth.js")
      ).resolveJobSessionAuth({
        provider,
        model,
        requestedModel: input.model,
        fallbackProvider: input.fallbackProvider,
        fallbackModel: input.fallbackModel,
      });
      provider = sessionAuth.provider;
      model = sessionAuth.model;
      apiKey = sessionAuth.apiKey;
      authType = sessionAuth.authType;
      usePaprProxy = sessionAuth.usePaprProxy;
      console.log(
        `[AgentService] runIsolatedJobSession: provider=${provider} model=${model} ` +
          `authType=${authType} usePaprProxy=${Boolean(usePaprProxy)}`,
      );
    }

    if (apiKey === undefined) {
      throw new Error(
        `Failed to obtain API key for provider: ${provider}. Please configure authentication.`,
      );
    }

    const chatId = `job:${input.jobId}:${input.runId}`;
    const config: AgentConfigInternal = {
      provider,
      model,
      apiKey,
      authType,
      usePaprProxy,
      systemPrompt:
        input.systemPromptOverride ??
        `${this.systemPrompt}\n\n# Isolated Job Run\n- Session: ${chatId}\n- Keep output concise and actionable.`,
      contextLimit: DEFAULT_SESSION_CONTEXT_LIMIT,
    };

    let text = "";
    let retryWithApiKey = false;
    let thinkingBuffer = ""; // Accumulate thinking tokens for job logs
    let retryChatId: string | undefined;
    let toolCallCount = 0;
    let orphanToolCount = 0;
    let lastStreamError: string | undefined;
    // The provider refused its credential before producing anything: retry once
    // on the next provider this user can reach (same rule as Auto chat turns).
    let authRefusal = false;
    let producedOutput = false;

    try {
      try {
        for await (const chunk of this.streamAgent(
          chatId,
          input.prompt,
          config,
          {
            allowedToolIds: input.allowedToolIds,
            maxSteps: input.maxTurns,
            ...(input.runtime ? { runtime: input.runtime } : {}),
          },
        )) {
          if (chunk.type === "error") {
            const errMsg =
              (chunk.payload as { error?: string })?.error ?? "Model API error";
            lastStreamError = errMsg;

            // Check if this is an OAuth rate limit error
            if (
              authType === "oauth" &&
              (errMsg.includes("usage limit") ||
                errMsg.includes("rate limit") ||
                errMsg.includes("Try again in"))
            ) {
              console.log(
                `[AgentService] OAuth rate limit hit for ${provider}. Retrying with API key...`,
              );
              retryWithApiKey = true;
              break; // Exit the stream loop to retry
            }

            if (!producedOutput && !input.authOverride?.apiKey) {
              const { isProviderAuthError } = await import(
                "../utils/autoProviderHealth.js"
              );
              if (isProviderAuthError(errMsg)) {
                console.warn(
                  `[AgentService] Job ${input.jobId}: ${provider} refused its credential — trying the next provider`,
                );
                authRefusal = true;
                break;
              }
            }

            throw new Error(
              `Agent job model error (${provider}/${model}): ${errMsg}`,
            );
          }

          if (
            chunk.type === "text-delta" ||
            chunk.type === "reasoning-delta" ||
            chunk.type === "tool-call"
          ) {
            producedOutput = true;
          }

          // Log structured activity to job logs (thinking, tool calls, results)
          if (chunk.type === "tool-call") {
            toolCallCount += 1;
          } else if (chunk.type === "tool-result") {
            const payload = chunk.payload as ToolResultPayload;
            const resultRecord =
              payload.result != null && typeof payload.result === "object"
                ? (payload.result as Record<string, unknown>)
                : null;
            if (resultRecord?.__orphan === true) {
              orphanToolCount += 1;
            }
          }

          if (input.appendLog) {
            if (chunk.type === "reasoning-delta") {
              const payload = chunk.payload as ReasoningDeltaPayload;
              if (typeof payload.text === "string") {
                thinkingBuffer += payload.text;
              }
            } else if (chunk.type === "tool-call") {
              // Flush thinking buffer before logging tool call
              if (thinkingBuffer.trim()) {
                await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
                thinkingBuffer = "";
              }
              const payload = chunk.payload as ToolCallPayload;
              const argsStr = payload.args
                ? JSON.stringify(payload.args).slice(0, 200)
                : "";
              await input.appendLog(
                `🔧 Tool: ${payload.toolName}${argsStr ? `(${argsStr}${argsStr.length >= 200 ? "..." : ""})` : "()"}`,
              );
            } else if (chunk.type === "tool-result") {
              const payload = chunk.payload as ToolResultPayload;
              const resultStr =
                typeof payload.result === "string"
                  ? payload.result.slice(0, 300)
                  : JSON.stringify(payload.result).slice(0, 300);
              await input.appendLog(
                `✅ Result: ${resultStr}${resultStr.length >= 300 ? "..." : ""}`,
              );
            } else if (chunk.type === "tool-error") {
              const payload = chunk.payload as ErrorPayload;
              await input.appendLog(
                `❌ Error: ${typeof payload.error === "string" ? payload.error : JSON.stringify(payload.error)}`,
              );
            } else if (chunk.type === "text-delta") {
              // Flush thinking buffer when text starts (thinking is done)
              if (thinkingBuffer.trim()) {
                await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
                thinkingBuffer = "";
              }
            }
          }

          // Broadcast sub-agent activity to MiniChatCard (thinking, tool calls, results)
          if (input.delegationId) {
            const { broadcast } = await import("../websocket/index.js");
            broadcast({
              type: "subagent-chat:activity",
              data: {
                delegationId: input.delegationId,
                chunk: {
                  type: chunk.type,
                  payload: chunk.payload,
                  timestamp: chunk.timestamp,
                },
              },
            });
          }

          if (chunk.type !== "text-delta") {
            continue;
          }
          const payload = chunk.payload as TextDeltaPayload;
          if (typeof payload.text === "string") {
            text += payload.text;
          }
        }

        // Flush any remaining thinking buffer at end of stream
        if (input.appendLog && thinkingBuffer.trim()) {
          await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
          thinkingBuffer = "";
        }
      } catch (err) {
        // If error wasn't a rate limit or a credential refusal, rethrow
        if (!retryWithApiKey && !authRefusal) throw err;
      }

      // Retry: OAuth rate limit → API key / Papr proxy on the same provider;
      // credential refusal → the next provider the user can reach.
      if ((retryWithApiKey && authType === "oauth") || authRefusal) {
        let apiKeyConfig: AgentConfigInternal;
        if (authRefusal) {
          const { resolveAuthRefusalRetry } = await import(
            "../utils/resolveJobSessionAuth.js"
          );
          const next = await resolveAuthRefusalRetry(provider);
          if (!next) {
            throw new Error(
              `Agent job model error (${provider}/${model}): ${lastStreamError ?? "credential refused"}`,
            );
          }
          console.log(
            `[AgentService] Job ${input.jobId}: retrying on ${next.provider}/${next.model} after ${provider} refused its credential`,
          );
          provider = next.provider;
          model = next.model;
          apiKey = next.apiKey;
          authType = next.authType;
          usePaprProxy = next.usePaprProxy;
          const refusalRetryConfig: AgentConfigInternal = {
            ...config,
            provider: next.provider,
            model: next.model as typeof config.model,
            apiKey: next.apiKey,
            authType: next.authType,
            usePaprProxy: next.usePaprProxy,
          };
          apiKeyConfig = refusalRetryConfig;
        } else {
          const { resolveOAuthRateLimitRetryCredentials } =
            await import("../utils/resolveJobSessionAuth.js");
          const retryCreds = await resolveOAuthRateLimitRetryCredentials(
            provider,
            model,
          );

          if (!retryCreds) {
            throw new Error(
              `OAuth rate limit reached and no API key or Papr proxy available for ${provider}. ` +
                `Add an API key in Settings, sign in with Papr, or wait for rate limit to reset.`,
            );
          }

          console.log(
            `[AgentService] Retrying after OAuth rate limit for ${provider} (apiKey=${retryCreds.authType === "apiKey"} paprProxy=${Boolean(retryCreds.usePaprProxy)})`,
          );

          const rateLimitRetryConfig: AgentConfigInternal = {
            ...config,
            apiKey: retryCreds.apiKey,
            authType: retryCreds.authType,
            usePaprProxy: retryCreds.usePaprProxy,
          };
          apiKeyConfig = rateLimitRetryConfig;
        }

        // Create new chatId for retry to avoid session cache
        retryChatId = `${chatId}-retry`;
        thinkingBuffer = ""; // Reset thinking buffer for retry

        for await (const chunk of this.streamAgent(
          retryChatId,
          input.prompt,
          apiKeyConfig,
          {
            allowedToolIds: input.allowedToolIds,
            maxSteps: input.maxTurns,
            ...(input.runtime ? { runtime: input.runtime } : {}),
          },
        )) {
          if (chunk.type === "error") {
            const errMsg =
              (chunk.payload as { error?: string })?.error ?? "Model API error";
            throw new Error(
              `Agent job model error (${provider}/${model}) after ${authRefusal ? "provider fallback" : "API key fallback"}: ${errMsg}`,
            );
          }

          // Log structured activity to job logs (same as main path)
          if (input.appendLog) {
            if (chunk.type === "reasoning-delta") {
              const payload = chunk.payload as ReasoningDeltaPayload;
              if (typeof payload.text === "string") {
                thinkingBuffer += payload.text;
              }
            } else if (chunk.type === "tool-call") {
              if (thinkingBuffer.trim()) {
                await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
                thinkingBuffer = "";
              }
              const payload = chunk.payload as ToolCallPayload;
              const argsStr = payload.args
                ? JSON.stringify(payload.args).slice(0, 200)
                : "";
              await input.appendLog(
                `🔧 Tool: ${payload.toolName}${argsStr ? `(${argsStr}${argsStr.length >= 200 ? "..." : ""})` : "()"}`,
              );
            } else if (chunk.type === "tool-result") {
              const payload = chunk.payload as ToolResultPayload;
              const resultStr =
                typeof payload.result === "string"
                  ? payload.result.slice(0, 300)
                  : JSON.stringify(payload.result).slice(0, 300);
              await input.appendLog(
                `✅ Result: ${resultStr}${resultStr.length >= 300 ? "..." : ""}`,
              );
            } else if (chunk.type === "tool-error") {
              const payload = chunk.payload as ErrorPayload;
              await input.appendLog(
                `❌ Error: ${typeof payload.error === "string" ? payload.error : JSON.stringify(payload.error)}`,
              );
            } else if (chunk.type === "text-delta") {
              if (thinkingBuffer.trim()) {
                await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
                thinkingBuffer = "";
              }
            }
          }

          // Broadcast sub-agent activity to MiniChatCard (same as main path)
          if (input.delegationId) {
            const { broadcast } = await import("../websocket/index.js");
            broadcast({
              type: "subagent-chat:activity",
              data: {
                delegationId: input.delegationId,
                chunk: {
                  type: chunk.type,
                  payload: chunk.payload,
                  timestamp: chunk.timestamp,
                },
              },
            });
          }

          if (chunk.type !== "text-delta") {
            continue;
          }
          const payload = chunk.payload as TextDeltaPayload;
          if (typeof payload.text === "string") {
            text += payload.text;
          }
        }

        // Flush any remaining thinking buffer at end of retry stream
        if (input.appendLog && thinkingBuffer.trim()) {
          await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
          thinkingBuffer = "";
        }
      }

      const trimmed = text.trim();
      const diagnostics: IsolatedJobRunDiagnostics = {
        provider,
        model,
        authType,
        toolCallCount,
        orphanToolCount,
        streamError: lastStreamError,
        thinkingChars: thinkingBuffer.length,
        maxTurns: input.maxTurns,
      };
      if (trimmed.length === 0) {
        console.error(
          `[AgentService] runIsolatedJobSession produced no output. ` +
            `provider=${provider} model=${model} authType=${authType} ` +
            `toolCalls=${toolCallCount} orphans=${orphanToolCount} ` +
            `thinkingChars=${thinkingBuffer.length}` +
            (lastStreamError ? ` lastError=${lastStreamError}` : ""),
        );
      }
      // Grade this run's memory searches against the answer it produced.
      // Awaited, not fire-and-forget: a job process can exit immediately after
      // this returns, and a detached promise would be killed before the HTTP
      // submit lands. That is why job labels were missing even where the chat
      // path worked.
      await gradeRunSearchOutcomes({
        runKey: chatId,
        answerText: trimmed,
        surface: "job:agent",
      });
      return { chatId, text: trimmed, diagnostics };
    } finally {
      await this.sessionManager.clearSession(chatId);
      if (retryChatId) {
        await this.sessionManager.clearSession(retryChatId);
      }
    }
    } finally {
      if (useSubagentHotPath) {
        const { leaveInteractiveHotPath } = await import(
          "./gatewayInteractivePriority.js"
        );
        leaveInteractiveHotPath("agent:subagent");
      }
    }
  }

  /**
   * Cloud agent gateway — stream isolated job with vault-resolved auth (no IPC).
   */
  async *streamIsolatedJobSessionForCloud(input: {
    jobId: string;
    runId: string;
    prompt: string;
    chatId: string;
    userMessage: string;
    provider: Provider;
    model?: string;
    allowedToolIds?: string[];
    maxTurns?: number;
    authOverride: { apiKey: string; authType: "oauth" | "apiKey"; usePaprProxy?: boolean };
    paprApiKey?: string;
    systemPromptOverride?: string;
    runtime?: SubAgentRuntimeOptions;
    appendLog?: (line: string) => Promise<void>;
  }): AsyncGenerator<StreamChunk & { chatId: string }> {
    if (!this.initialized) {
      throw new Error("AgentService not initialized");
    }

    await this.ensureKeysLoaded();

    if (input.paprApiKey) {
      process.env.PAPR_API_KEY = input.paprApiKey;
    }

    const isCloudGateway = process.env.GATEWAY_MODE === "cloud_agent";
    let provider: Provider;
    let model: string;
    let apiKey: string;
    let authType: "oauth" | "apiKey";
    let usePaprProxy = false;

    if (isCloudGateway && input.authOverride?.apiKey) {
      const cloudSession = await (
        await import("../utils/resolveJobProviderModel.js")
      ).resolveCloudAgentJobSessionFromAuthOverride({
        provider: input.provider,
        model: input.model,
        token: input.authOverride.apiKey,
        authType: input.authOverride.authType,
        usePaprProxy: input.authOverride.usePaprProxy,
      });
      provider = cloudSession.provider;
      model = cloudSession.model;
      apiKey = cloudSession.token;
      authType = cloudSession.authType;
      usePaprProxy = cloudSession.usePaprProxy === true;
    } else {
      const resolved = await (
        await import("../utils/resolveJobProviderModel.js")
      ).resolveJobProviderModel({
        provider: input.provider,
        model: input.model,
      });
      provider = resolved.provider;
      model = resolved.model;
      apiKey = input.authOverride?.apiKey ?? "";
      authType = input.authOverride?.authType ?? "apiKey";
    }

    console.log(
      `[AgentService] Resolved job provider/model: ${provider}/${model}`,
    );

    const chatId = input.chatId;
    const isolatedRunNote = input.systemPromptOverride
      ? `- App-agent session: ${chatId}`
      : `- Session: ${chatId}`;
    const config: AgentConfigInternal = {
      provider,
      model,
      apiKey,
      authType,
      ...(usePaprProxy ? { usePaprProxy: true } : {}),
      systemPrompt:
        input.systemPromptOverride ??
        `${this.systemPrompt}\n\n# Isolated Job Run\n${isolatedRunNote}\n- Keep output concise and actionable.`,
      contextLimit: DEFAULT_SESSION_CONTEXT_LIMIT,
    };

    const { setToolContext, collectJobEnvFromProcess } =
      await import("../../core/tools/context.js");
    const jobEnv = collectJobEnvFromProcess();
    setToolContext(chatId, {
      ...(Object.keys(jobEnv).length > 0 ? { jobEnv } : {}),
      googleDataRoute: {
        provider: config.provider,
        authType: config.authType,
        usePaprProxy: config.usePaprProxy,
        accessToken: config.authType === "oauth" ? config.apiKey : undefined,
      },
    });

    let thinkingBuffer = "";
    for await (const chunk of this.streamAgent(
      chatId,
      input.userMessage,
      config,
      {
        allowedToolIds: input.allowedToolIds,
        maxSteps: input.maxTurns,
        ...(input.runtime ? { runtime: input.runtime } : {}),
      },
    )) {
      if (input.appendLog) {
        if (chunk.type === "reasoning-delta") {
          const payload = chunk.payload as ReasoningDeltaPayload;
          if (typeof payload.text === "string") {
            thinkingBuffer += payload.text;
          }
        } else if (chunk.type === "tool-call") {
          if (thinkingBuffer.trim()) {
            await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
            thinkingBuffer = "";
          }
          const payload = chunk.payload as ToolCallPayload;
          const argsStr = payload.args
            ? JSON.stringify(payload.args).slice(0, 200)
            : "";
          await input.appendLog(
            `🔧 Tool: ${payload.toolName}${argsStr ? `(${argsStr}${argsStr.length >= 200 ? "..." : ""})` : "()"}`,
          );
        } else if (chunk.type === "tool-result") {
          const payload = chunk.payload as ToolResultPayload;
          const resultStr =
            typeof payload.result === "string"
              ? payload.result.slice(0, 300)
              : JSON.stringify(payload.result).slice(0, 300);
          await input.appendLog(
            `✅ Result: ${resultStr}${resultStr.length >= 300 ? "..." : ""}`,
          );
        } else if (chunk.type === "tool-error") {
          const payload = chunk.payload as ErrorPayload;
          await input.appendLog(
            `❌ Error: ${typeof payload.error === "string" ? payload.error : JSON.stringify(payload.error)}`,
          );
        } else if (chunk.type === "text-delta" && thinkingBuffer.trim()) {
          await input.appendLog(`💭 Thinking: ${thinkingBuffer.trim()}`);
          thinkingBuffer = "";
        }
      }
      yield chunk;
    }
  }

  /**
   * Structured (JSON) output on the same agent path as chat and agent jobs (streamAgent:
   * ChatGPT/Claude OAuth via pi-ai, API keys, Papr proxy). Tries the requested model first;
   * on an OAuth rate limit retries that provider with its Platform key / Papr proxy (never the
   * OAuth token on an API-key route), then falls back to the other providers the user has set up.
   */
  async runStructuredJobSession(input: {
    jobId: string;
    runId: string;
    prompt: string;
    outputSchema: Record<string, unknown>;
    schemaName?: string;
    schemaDescription?: string;
    provider?: Provider;
    model?: string;
    /** Local image files (JPEG/PNG) the model should look at, e.g. rendered frames. */
    images?: string[];
    /** Try the user's other providers when the requested one fails (default true). */
    fallback?: boolean;
  }): Promise<{ chatId: string; object: unknown }> {
    if (!this.initialized) {
      throw new Error("AgentService not initialized");
    }
    await this.ensureKeysLoaded();

    const { resolveJobProviderModel } = await import("../utils/resolveJobProviderModel.js");
    const { resolveJobSessionAuth, resolveOAuthRateLimitRetryCredentials } =
      await import("../utils/resolveJobSessionAuth.js");
    const first = await resolveJobProviderModel({ provider: input.provider, model: input.model });

    const chatId = `job:${input.jobId}:${input.runId}`;
    const attachments = (input.images ?? []).map((filePath, i) => ({
      id: `${chatId}-img-${i}`,
      name: path.basename(filePath),
      kind: "file" as const,
      mimeType: /\.png$/i.test(filePath) ? "image/png" : "image/jpeg",
      filePath,
    }));
    const prompt = `${input.prompt}\n\nRespond with ONLY valid JSON matching this schema (no markdown, no explanation):\n${JSON.stringify(input.outputSchema, null, 2)}`;
    const systemPrompt = `${this.systemPrompt}\n\n# Structured Output Job\n- Session: ${chatId}\n- Return ONLY valid JSON matching the requested schema. No markdown code blocks, no explanation.`;

    const candidates: { provider: Provider; model: string }[] = [first];
    if (input.fallback !== false) {
      const { getAvailableProviders } = await import("../utils/defaultProvider.js");
      for (const p of await getAvailableProviders()) {
        if (p.hasAuth && p.provider !== first.provider && p.provider !== "ollama") {
          candidates.push({ provider: p.provider, model: p.model });
        }
      }
    }

    const isRateLimit = (m: string) => /usage limit|rate limit|try again in/i.test(m);
    const tried = new Set<string>();
    const errors: string[] = [];
    for (const [i, cand] of candidates.entries()) {
      let auth: Awaited<ReturnType<typeof resolveJobSessionAuth>>;
      try {
        auth = await resolveJobSessionAuth({ provider: cand.provider, model: cand.model, requestedModel: cand.model });
      } catch (err) {
        errors.push(`${cand.provider}/${cand.model}: ${(err as Error).message}`);
        continue;
      }
      const key = `${auth.provider}/${auth.model}`;
      if (tried.has(key)) continue;
      tried.add(key);
      const runId = i ? `${chatId}-fb${i}` : chatId;
      try {
        return await this.structuredAttempt(runId, prompt, systemPrompt, auth, attachments);
      } catch (err) {
        const msg = (err as Error).message;
        if (auth.authType === "oauth" && isRateLimit(msg)) {
          const retry = await resolveOAuthRateLimitRetryCredentials(auth.provider, auth.model);
          if (retry && retry.authType !== "oauth") {
            console.log(`[AgentService] Structured job: ${key} OAuth rate limited — retrying with ${retry.usePaprProxy ? "Papr proxy" : "API key"}`);
            try {
              return await this.structuredAttempt(`${runId}-retry`, prompt, systemPrompt, { ...auth, ...retry }, attachments);
            } catch (err2) {
              errors.push(`${key} (${retry.usePaprProxy ? "proxy" : "API key"}): ${(err2 as Error).message}`);
              console.warn(`[AgentService] Structured job ${key} retry failed: ${(err2 as Error).message.slice(0, 200)}`);
              continue;
            }
          }
        }
        errors.push(`${key}: ${msg}`);
        console.warn(`[AgentService] Structured job ${key} failed — trying next model: ${msg.slice(0, 200)}`);
      }
    }
    throw new Error(errors.length > 1 ? `Every model failed. ${errors.join(" | ")}` : (errors[0] ?? "No model available for this job."));
  }

  /** One structured call through streamAgent with resolved credentials. */
  private async structuredAttempt(
    runChatId: string,
    prompt: string,
    systemPrompt: string,
    auth: { provider: Provider; model: string; apiKey: string; authType: "oauth" | "apiKey"; usePaprProxy?: boolean },
    attachments: { id: string; name: string; kind: "file"; mimeType: string; filePath: string }[],
  ): Promise<{ chatId: string; object: unknown }> {
    const config: AgentConfigInternal = {
      provider: auth.provider,
      model: auth.model,
      apiKey: auth.apiKey,
      authType: auth.authType,
      usePaprProxy: auth.usePaprProxy,
      systemPrompt,
      contextLimit: DEFAULT_SESSION_CONTEXT_LIMIT,
    };
    let text = "";
    for await (const chunk of this.streamAgent(runChatId, prompt, config, {
      maxSteps: 10,
      ...(attachments.length ? { attachments } : {}),
    })) {
      if (chunk.type === "error") {
        const errMsg = (chunk.payload as { error?: string })?.error ?? "Model API error";
        throw new Error(`Structured job model error (${auth.provider}/${auth.model}): ${errMsg}`);
      }
      if (chunk.type === "text-delta") {
        const payload = chunk.payload as { text?: string };
        if (typeof payload.text === "string") text += payload.text;
      }
    }
    const parsed = this.parseJsonFromResponse(text);
    // Structured jobs still search memory, so they still owe labels.
    await gradeRunSearchOutcomes({ runKey: runChatId, answerText: JSON.stringify(parsed), surface: "job:structured" });
    return { chatId: runChatId, object: parsed };
  }

  /** Parse JSON from model response (handles markdown code blocks) */
  private parseJsonFromResponse(text: string): unknown {
    const trimmed = text.trim();
    const codeBlockMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
    const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : trimmed;
    try {
      return JSON.parse(jsonStr || "{}");
    } catch (e) {
      console.error("[AgentService] Failed to parse structured output:", e);
      throw new Error(
        `Structured output job returned invalid JSON. Raw response: ${text.slice(0, 200)}...`,
      );
    }
  }

  private async loadActivePlansContext(
    chatId: string,
  ): Promise<string | undefined> {
    try {
      const { getPlanService } = await import("./PlanService.js");
      const planService = getPlanService();
      await planService.initialize();
      const plans = await planService.getActivePlansForChat(chatId);
      if (plans.length === 0) return undefined;

      const activePlans: ActivePlanContext[] = plans.map((plan) => ({
        planId: plan.planId,
        title: plan.title,
        steps: plan.steps,
        createdAt: plan.createdAt,
      }));
      return formatActivePlansContext(activePlans);
    } catch (error) {
      console.warn("[AgentService] Failed to load active plans:", error);
      return undefined;
    }
  }

  /**
   * Unfinished plan work for this chat. Drives turn-end policy: a model that
   * stops while steps are pending is usually mid-task, not done.
   */
  private async loadPendingPlanState(chatId: string): Promise<{
    planCount: number;
    pendingSteps: number;
    totalSteps: number;
    completedSteps: number;
    nextStepDescription?: string;
  }> {
    try {
      const { getPlanService } = await import("./PlanService.js");
      const plans = await getPlanService().getActivePlansForChat(chatId);
      const allSteps = plans.flatMap((plan) => plan.steps);
      const unfinished = allSteps.filter(
        (step) => step.status !== "completed" && step.status !== "skipped",
      );
      // Prefer the step the model said it was working on.
      const next =
        unfinished.find((step) => step.status === "in_progress") ??
        unfinished[0];
      return {
        planCount: plans.length,
        pendingSteps: unfinished.length,
        totalSteps: allSteps.length,
        completedSteps: allSteps.length - unfinished.length,
        nextStepDescription: next?.description,
      };
    } catch {
      // Best-effort: an unavailable PlanService must not change turn behavior.
      return {
        planCount: 0,
        pendingSteps: 0,
        totalSteps: 0,
        completedSteps: 0,
      };
    }
  }

  private async buildContextualSystemPrompt(
    _chatId: string,
    history: unknown[],
    enabledSkills?: Array<{ id: string; name: string; description: string }>,
    provider?: Provider,
  ): Promise<string> {
    const includeExtendedAppPlaybook = this.hasAppAutomationContext(history);

    // Load workspace context (persistent memory, identity, daily logs)
    let workspaceContext: WorkspaceContextData | undefined;
    try {
      const workspaceService = getWorkspaceService();
      const ctx = await workspaceService.loadWorkspaceContext();
      // Only inject if there's meaningful content
      if (
        ctx.files.length > 0 ||
        ctx.dailyLogs.length > 0 ||
        ctx.onboardingPending
      ) {
        workspaceContext = ctx;
      }
    } catch (error) {
      console.warn("[AgentService] Failed to load workspace context:", error);
      // Continue without workspace context
    }

    return buildSystemPrompt({
      userDataPath: this.userDataPath,
      workspacePath: process.cwd(),
      availableTools: this.toolRegistry.getMainToolIds(),
      customKeys: [],
      includeExtendedAppPlaybook,
      activeSkills: enabledSkills,
      workspaceContext,
      paprWorkspacePaths: getPaprWorkspacePathsForAgent(),
      provider,
    });
  }

  private hasAppAutomationContext(history: unknown[]): boolean {
    // Check if any previous messages used app/job automation tools
    for (const entry of history) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }

      const candidate = entry as {
        content?: unknown;
        role?: string;
        tool_calls?: unknown;
        toolCalls?: unknown;
      };

      const toolCalls = Array.isArray(candidate.toolCalls)
        ? candidate.toolCalls
        : Array.isArray(candidate.tool_calls)
          ? candidate.tool_calls
          : [];
      for (const call of toolCalls) {
        if (typeof call !== "object" || call === null) {
          continue;
        }
        const name = (call as { name?: unknown }).name;
        if (typeof name === "string" && this.appAutomationToolIds.has(name)) {
          return true;
        }
      }

      if (typeof candidate.content === "string") {
        if (!candidate.content.includes("[tool_activity]")) {
          continue;
        }
        for (const toolId of this.appAutomationToolIds) {
          if (candidate.content.includes(toolId)) {
            return true;
          }
        }
      }
    }

    // Also check user messages for app/automation keywords
    // This ensures extended playbook loads on FIRST message about apps
    for (const entry of history) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }

      const candidate = entry as { content?: unknown; role?: string };

      if (candidate.role === "user" && typeof candidate.content === "string") {
        const content = candidate.content.toLowerCase();
        const appKeywords = [
          "build app",
          "build a app",
          "build an app",
          "create app",
          "create a app",
          "create an app",
          "mini-app",
          "mini app",
          "dashboard",
          "tracker",
          "monitor",
          "automation",
          "automate",
        ];

        if (appKeywords.some((keyword) => content.includes(keyword))) {
          return true;
        }
      }
    }

    return false;
  }

  async getGlobalCostStats(): Promise<{
    today: number;
    thisWeek: number;
    thisMonth: number;
    total: number;
    totalTokens: number;
    todayTokens: number;
    thisWeekTokens: number;
    thisMonthTokens: number;
    totalMessages: number;
    topModels: Array<{
      model: string;
      cost: number;
      tokens: number;
      count: number;
    }>;
  }> {
    return this.storageManager.getGlobalCostStats();
  }

  async getAgentsOverview(
    days?: number,
  ): Promise<import("../../core/types/agentsOverview.js").AgentsOverview> {
    return this.storageManager.getAgentsOverview(days);
  }

  async getChatCost(chatId: string): Promise<{
    total: number;
    byModel: Record<string, number>;
    messageCount: number;
    avgCostPerMessage: number;
  }> {
    return this.storageManager.getChatCost(chatId);
  }

  async getDailyCostTrends(
    days?: number,
  ): Promise<
    Array<{ date: string; cost: number; messages: number; tokens: number }>
  > {
    return this.storageManager.getDailyCostTrends(days);
  }

  async getModelDistribution(): Promise<
    Array<{ model: string; percentage: number; cost: number; messages: number }>
  > {
    return this.storageManager.getModelDistribution();
  }

  async getAgentStats(agentId: string): Promise<{
    totalMessages: number;
    totalTokens: number;
    totalCost: number;
    toolCallsCount: number;
    avgTokensPerMessage: number;
    avgCostPerMessage: number;
    mostUsedTools: Array<{ tool: string; count: number }>;
  }> {
    return this.storageManager.getAgentStats(agentId);
  }

  async getAllAgentStats(): Promise<
    Record<
      string,
      {
        totalMessages: number;
        totalTokens: number;
        totalCost: number;
        toolCallsCount: number;
        avgTokensPerMessage: number;
        avgCostPerMessage: number;
        mostUsedTools: Array<{ tool: string; count: number }>;
      }
    >
  > {
    return this.storageManager.getAllAgentStats();
  }

  async getAgentOutputs(agentId?: string): Promise<{
    documents: Array<{ id: string; title: string; createdAt: string }>;
    apps: Array<{ id: string; title: string; createdAt: string }>;
    plans: Array<{ planId: string; title: string; createdAt: string }>;
  }> {
    return this.storageManager.getAgentOutputs(agentId);
  }

  getContextEfficiencyStats() {
    return this.storageManager.getContextEfficiencyStats();
  }

  getToolUsageByAgent(): Record<
    string,
    {
      mostUsedTools: Array<{ tool: string; count: number }>;
      totalToolInvocations: number;
    }
  > {
    return this.storageManager.getToolUsageByAgent();
  }

  /**
   * Build native web search tools for supported providers (AI SDK format)
   *
   * Providers with native search:
   * - Google: google.tools.googleSearch({})
   * - OpenAI: openai.tools.webSearch({ maxUses: 10 })
   * - Anthropic: anthropic.tools.webSearch_20260209({ maxUses: 10 })
   */
  private async buildNativeSearchTools(
    provider: Provider,
  ): Promise<Record<string, any>> {
    const tools: Record<string, any> = {};

    switch (provider) {
      case "google":
        // Gemini: Google Search tool
        try {
          const { google } = await import("@ai-sdk/google");
          if (google.tools?.googleSearch) {
            // Keep the SDK's provider tool ID (`google.google_search`). The AI SDK
            // maps it to `{ googleSearch: {} }` in prepareTools — renaming the ID
            // breaks recognition and drops ALL tools on Gemini 3 when mixed with
            // function tools (provider tools are not subject to function-name regex).
            tools.google_search = google.tools.googleSearch({});
            console.log("[AgentService] ✅ Enabled Google Search for Gemini");
          } else {
            console.warn(
              "[AgentService] ⚠️  Google Search not available in this SDK version",
            );
          }
        } catch (error) {
          console.warn(
            "[AgentService] ⚠️  Failed to load Google Search tool:",
            (error as Error).message,
          );
        }
        break;

      case "openai":
        // OpenAI: web_search tool via AI SDK helper
        try {
          const { openai } = await import("@ai-sdk/openai");
          if (openai.tools?.webSearch) {
            const webSearchTool = openai.tools.webSearch({
              externalWebAccess: true, // Enable live web access
              searchContextSize: "high", // Use high context for search results
            });
            // Check if tool has ID property and sanitize it if needed
            // OpenAI tools may or may not expose 'id', use key name as fallback
            const hasId =
              webSearchTool && typeof (webSearchTool as any).id === "string";
            const toolId =
              hasId && (webSearchTool as any).id.includes(".")
                ? (webSearchTool as any).id.replace(/\./g, "_")
                : "web_search";

            // Override ID if it exists and has dots
            if (hasId && (webSearchTool as any).id.includes(".")) {
              tools.web_search = {
                ...webSearchTool,
                id: toolId,
              };
              console.log(
                "[AgentService] ✅ Enabled OpenAI web search (sanitized tool ID: " +
                  toolId +
                  ")",
              );
            } else {
              tools.web_search = webSearchTool;
              console.log("[AgentService] ✅ Enabled OpenAI web search");
            }
          } else {
            console.warn(
              "[AgentService] ⚠️  OpenAI web search not available in this SDK version",
            );
          }
        } catch (error) {
          console.warn(
            "[AgentService] ⚠️  Failed to load OpenAI web search tool:",
            (error as Error).message,
          );
        }
        break;

      case "anthropic":
        try {
          const { anthropic } = await import("@ai-sdk/anthropic");
          // 20250305: the version every current Claude model accepts.
          tools.web_search = anthropic.tools.webSearch_20250305({ maxUses: 5 });
          console.log("[AgentService] ✅ Enabled Anthropic web search");
        } catch (error) {
          console.warn(
            "[AgentService] ⚠️  Failed to load Anthropic web search tool:",
            (error as Error).message,
          );
        }
        break;

      case "ollama":
        // Ollama: No native search (local models)
        console.log(
          "[AgentService] ℹ️  Ollama: No native search (use browser tools instead)",
        );
        break;

      default:
        console.log(
          `[AgentService] ℹ️  Provider ${provider}: No native search support`,
        );
    }

    return tools;
  }
}

// Singleton instance
let agentServiceInstance: AgentService | null = null;

/**
 * True while any chat or agent job is mid-turn. Background maintenance
 * (turn_facts catch-up) checks this so it never competes with a live turn for
 * the single chat-storage read worker. Never constructs the service.
 */
export function isAnyAgentTurnActive(): boolean {
  return (agentServiceInstance?.getSessionManager().getStreamingSessions().length ?? 0) > 0;
}

/**
 * Get or create AgentService singleton
 */
const agentServiceCreatedListeners = new Set<(svc: AgentService) => void>();

/**
 * Run `fn` for every AgentService instance, now and after each reset
 * (workspace switch, Papr key change). Anything registered into the
 * ToolRegistry at runtime (e.g. MCP tools) must use this, because a reset
 * replaces the registry with an empty one.
 */
export function onAgentServiceCreated(fn: (svc: AgentService) => void): void {
  agentServiceCreatedListeners.add(fn);
  if (agentServiceInstance) fn(agentServiceInstance);
}

export function getAgentService(): AgentService {
  if (!agentServiceInstance) {
    agentServiceInstance = new AgentService();
    for (const fn of agentServiceCreatedListeners) {
      try {
        fn(agentServiceInstance);
      } catch (err) {
        console.warn("[AgentService] created-listener failed:", err);
      }
    }
  }
  return agentServiceInstance;
}

/** Reset singleton between unit tests or cloud per-run workspace reload. */
export function resetAgentServiceSingletonForTests(): void {
  agentServiceInstance = null;
}

/**
 * Initialize AgentService (call on app ready)
 */
export async function initializeAgentService(config: {
  mode: "local" | "papr" | "hybrid";
  userDataPath?: string;
  paprApiKey?: string;
  openaiApiKey?: string;
}): Promise<AgentService> {
  const service = getAgentService();
  await service.initialize(config);
  return service;
}

/** Tells the composer this turn now runs on Papr credits (model pill + chip). */
function payerChunk(chatId: string, why: "limit" | "plan", resetsAt?: string): StreamChunk & { chatId: string } {
  return {
    type: "payer",
    chatId,
    payload: { payer: "credits", why, ...(resetsAt ? { resetsAt } : {}) },
    timestamp: new Date().toISOString(),
  } as StreamChunk & { chatId: string };
}
