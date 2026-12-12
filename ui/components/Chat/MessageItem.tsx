/**
 * MessageItem Component - Individual chat message
 * Displays user or assistant messages with streaming support, thinking, and tool calls
 * Matches Paprwork v1 design with sequence-based rendering
 */

import React, { useEffect } from "react";
import { isLandingFollowUp } from "../../utils/followUpLanding";
import { LandingStatus } from "./QueuedMessages";
import type { ChatMessage } from "../../stores/chatStore";
import { useChatStore } from "../../stores/chatStore";
import { useCustomKeysStore } from "../../stores/customKeysStore";
import { UserAvatar } from "../common/UserAvatar";
import { useProfileStore } from "../../stores/profileStore";
import { ThinkingCard } from "./ThinkingCard";
import { ExploringCard } from "./ExploringCard";
import { FileWritePreview, hasFilePreview } from "./FileWritePreview";
import {
  AppToolPreview,
  collectWebviewSessionPreview,
  hasAppToolPreview,
  isWebviewSessionPreviewTool,
  shouldShowWebviewSessionPreview,
  WebviewSessionPreview,
} from "./AppToolPreview";
import { GeneratedMediaGallery } from "./GeneratedMediaGallery";
import "./FileWritePreview.css";
import "./AppToolPreview.css";
import "./GeneratedMediaGallery.css";
import { WorkingCard } from "./WorkingCard";
import {
  ToolCallResultFeedback,
  ToolCallStatusIcon,
} from "./ToolCallStatus";
import { PlanCard, parsePlanFromToolResult } from "./PlanCard";
import { JobStatusCard, parseJobStatusFromToolResult } from "./JobStatusCard";
import { DelegationCard } from "./DelegationCard";
import {
  KeyRequestCard,
  parseKeyRequestFromToolResult,
  saveRequestedKey,
} from "./KeyRequestCard";
import { MiniChatCard } from "./MiniChatCard";
import { GoogleDataBlockedCard, parseGoogleDataBlocked, type GoogleDataBlockedData } from "./GoogleDataBlockedCard";
import { AskUserCard, parseAskUser, type AskUserData } from "./AskUserCard";
import { Markdown } from "../common/Markdown";
import { MessageAttachments } from "./MessageAttachments";
import "./MessageAttachments.css";
import { resolveToolCallStatus } from "../../../src/core/utils/interruptedToolResult";
import { getToolDisplayLabel } from "../../utils/toolDisplay";
import {
  delegateTaskArgsFromToolCall,
  isDelegateTaskInvocation,
  parseDelegationFromToolCall,
} from "../../utils/delegationFromToolCall";
import {
  parseGeneratedMediaGalleryItem,
  type GeneratedMediaGalleryItem,
} from "../../utils/generatedMediaPreview";
import { useJobLiveLogsStore } from "../../stores/jobLiveLogsStore";
import { useSubagentJobStore, type SubagentJobInfo } from "../../stores/subagentJobStore";
import { useSubAgentNameStore } from "../../stores/subAgentNameStore";
import { MessageCopyButton } from "./MessageCopyButton";
import { getAssistantCopyText } from "../../utils/getAssistantCopyText";
import { assistantMessageHasVisibleContent } from "../../utils/assistantMessageVisibility";
import { AgentLoadingDots } from "./AgentLoadingDots";
import { AgentGlyph } from "../Agent/AgentGlyph";
import { useAgentIdentity, useAgentName } from "../Agent/agentIdentityStore";
import { MentionCard, parseMentionCard } from "./MentionCard";
import { MentionAskCard, parseMentionAsk, type MentionAskData } from "./MentionAskCard";
import { BrandChangeCard, parseBrandChange, type BrandChangeData } from "./BrandChangeCard";
import "./MessageItem.css";

function resolveDelegationAgentDisplay(
  requestedAgentId: string | undefined,
  subagentJob: SubagentJobInfo | undefined,
  getAgentName: (agentId: string) => string,
): { agentId: string; agentName: string } {
  const trimmedId = requestedAgentId?.trim();
  const agentId = trimmedId || subagentJob?.subAgentId || "unknown";
  const agentName =
    subagentJob?.agentName ||
    (trimmedId ? getAgentName(trimmedId) : undefined) ||
    trimmedId ||
    "Sub-agent";
  return { agentId, agentName };
}

interface MessageItemProps {
  chatId: string;
  message: ChatMessage;
  delegationFollowUps?: ChatMessage[];
  /** Gateway turn still running but this row lost isStreaming. */
  turnInFlight?: boolean;
}

/**
 * Render V1-style sequence (interleaved text and tool calls)
 * Expected output:
 * - Thinking card (if present)
 * - Exploring card with: text1 → tool1 → text2 → tool2 → etc (interleaved)
 * - Final text outside (if any text after last tool)
 */
function renderSequence(
  sequence: Array<{ type: string; data: unknown }>,
  message: ChatMessage,
  chatId: string,
  subagentJobForChat: SubagentJobInfo | undefined,
  getJobName: (jobId: string) => string | undefined,
  getAgentName: (agentId: string) => string,
  connectionPaused = false,
  isFinishingWork = false,
  delegationFollowUps: ChatMessage[] = [],
  askOpen = false,
  isKeyDocked: (k: { name: string; status?: string }) => boolean = () => false,
): React.ReactNode {


  const elements: React.ReactNode[] = [];

  // Define handlers for key request cards
  const handleKeySubmit = saveRequestedKey;

  const handleKeyCancel = () => {
    // Card will update to "cancelled" status
    // TODO: Optionally trigger a re-render to show cancelled state immediately
  };

  // Find if there are any tools in the sequence
  const hasTools = sequence.some((item) => item.type === "tool");
  const hasThinking = sequence.some((item) => item.type === "thinking");

  // Get reasoning content (streaming or final from sequence)
  const reasoning = message.isStreaming
    ? message.streamingReasoning || message.reasoning
    : message.reasoning;

  // Extract thinking from sequence OR streaming state (show at top)
  if (hasThinking) {
    const thinkingItem = sequence.find((item) => item.type === "thinking");
    if (thinkingItem && typeof thinkingItem.data === "string") {
      elements.push(
        <ThinkingCard
          key="thinking"
          content={thinkingItem.data}
          isStreaming={false}
        />,
      );
    }
  } else if (reasoning && reasoning.trim()) {
    // Thinking is still streaming (not in sequence yet)
    elements.push(
      <ThinkingCard
        key="thinking"
        content={reasoning}
        isStreaming={message.isStreaming}
      />,
    );
  }

  if (hasTools) {
    // Build exploring card with interleaved text and tools
    const exploringItems: React.ReactNode[] = [];
    const webviewSessionToolCalls: Array<{
      toolName: string;
      args?: Record<string, unknown>;
      result?: unknown;
      status?: string;
    }> = [];
    // Map of planId → latest PlanData — ensures one card per plan per response
    const planCardMap = new Map<
      string,
      Parameters<typeof PlanCard>[0]["data"]
    >();
    // Map of jobId → latest JobStatusData — ensures one card per job per response
    const jobStatusCardMap = new Map<
      string,
      Parameters<typeof JobStatusCard>[0]["data"]
    >();
    // Map of delegationId → latest DelegationData — for cards OUTSIDE working card
    const delegationCardMap = new Map<
      string,
      Parameters<typeof DelegationCard>[0]["data"] | Parameters<typeof MiniChatCard>[0]
    >();
    // Map of keyName → latest KeyRequestData — ensures one card per key per response
    const keyRequestCardMap = new Map<
      string,
      Parameters<typeof KeyRequestCard>[0]["data"]
    >();
    let askUserData: AskUserData | null = null;
    let googleBlocked: GoogleDataBlockedData | null = null;
    const generatedMediaItems: GeneratedMediaGalleryItem[] = [];
    // Track which jobs/delegations we've already added to exploringItems (to prevent duplicates)
    const addedJobIds = new Set<string>();
    const addedDelegationIds = new Set<string>();
    let finalTextAfterAllTools: string | null = null;

    // Find the index of the last tool
    let lastToolIndex = -1;
    for (let i = sequence.length - 1; i >= 0; i--) {
      if (sequence[i].type === "tool") {
        lastToolIndex = i;
        break;
      }
    }

    sequence.forEach((item, index) => {
      if (item.type === "thinking") {
        // Already rendered above
        return;
      }

      if (
        item.type === "text" &&
        typeof item.data === "string" &&
        item.data.trim()
      ) {
        // Text after last tool goes outside
        if (index > lastToolIndex) {
          finalTextAfterAllTools =
            (finalTextAfterAllTools || "") + item.data.trim();
        } else {
          // Text before/between tools → goes inside exploring card
          exploringItems.push(
            <div key={`text-${index}`} className="exploring-narration">
              <Markdown mentions>{item.data.trim()}</Markdown>
            </div>,
          );
        }
      } else if (item.type === "tool") {
        const toolData = item.data as {
          name?: string;
          input?: Record<string, unknown>;
          output?: unknown;
          status?: string;
          error?: string;
        };
        const toolStatus = resolveToolCallStatus({
          explicitStatus:
            typeof toolData.status === "string" ? toolData.status : undefined,
          result: toolData.output,
        });
        const toolCall = {
          id: `tool-${index}`,
          toolName: toolData.name || "tool",
          args: toolData.input || {},
          status: toolStatus,
          result: toolStatus === "interrupted" ? undefined : toolData.output,
          error: toolData.error,
        };

        if (isWebviewSessionPreviewTool(toolCall.toolName, toolCall.args)) {
          webviewSessionToolCalls.push({
            toolName: toolCall.toolName,
            args: toolCall.args,
            result: toolCall.result,
            status: toolCall.status,
          });
        }

        // Check if this is a plan tool and extract plan data
        // Use a Map so multiple create_plan/update_plan calls for the same plan
        // within one response show only once (the latest state).
        const toolName = toolData.name;
        if (
          (toolName === "create_plan" ||
            toolName === "update_plan" ||
            toolName === "delete_plan") &&
          toolCall.result
        ) {
          const planData = parsePlanFromToolResult(
            toolName,
            typeof toolCall.result === "string"
              ? toolCall.result
              : JSON.stringify(toolCall.result),
          );
          if (planData) {
            planCardMap.set(planData.planId, planData);
          }
        }

        if (toolName === "ask_user" && toolCall.result) {
          askUserData = parseAskUser(toolCall.result) ?? askUserData;
        }

        // Gmail/Drive refused (model may train on it) — one card per message
        if (toolName && toolCall.result) {
          googleBlocked = parseGoogleDataBlocked(toolName, toolCall.result) ?? googleBlocked;
        }

        // Parse request_key – show card when key is requested
        if (toolName === "request_key" && toolCall.result) {
          const keyRequestData = parseKeyRequestFromToolResult(
            toolName,
            toolCall.result,
          );
          if (keyRequestData) {
            keyRequestCardMap.set(keyRequestData.name, keyRequestData);
          }
        }

        // Parse run_job – show card when running (no result) OR when finished (with result)
        let runJobData: Parameters<typeof JobStatusCard>[0]["data"] | null =
          null;
        if (toolName === "run_job") {
          if (toolCall.result) {
            runJobData = parseJobStatusFromToolResult(
              toolName,
              toolCall.result,
            );
            if (runJobData) jobStatusCardMap.set(runJobData.jobId, runJobData);
          } else {
            // Job is running – try to get job name from store
            const jobId = (toolCall.args?.jobId as string) || "unknown";
            const jobName = getJobName(jobId);

            // If name not in store yet, fetch it in background
            // The broadcast will update the UI when it arrives
            if (!jobName && jobId !== "unknown") {
              const fetchJobName = useJobLiveLogsStore.getState().fetchJobName;
              void fetchJobName(jobId);
            }

            runJobData = {
              type: "job_status",
              jobId,
              jobName: jobName || jobId, // Use jobId as fallback until name arrives
              runId: "running",
              status: "running",
              startedAt: new Date().toISOString(),
              runtime: toolCall.args?.runtime === "cloud" ? "cloud" : "local",
            };
            jobStatusCardMap.set(jobId, runJobData);
          }
        }

        // Parse delegate_task (or run_deferred_tool wrapping it) – MiniChat outside Working card
        let delegationData:
          | Parameters<typeof DelegationCard>[0]["data"]
          | null = null;
        if (isDelegateTaskInvocation(toolCall.toolName, toolCall.args)) {
          const delegateArgs = delegateTaskArgsFromToolCall(
            toolCall.toolName,
            toolCall.args,
          );
          if (toolCall.result) {
            delegationData = parseDelegationFromToolCall(
              toolCall.toolName,
              typeof toolCall.result === "string"
                ? toolCall.result
                : toolCall.result,
            );
          } else {
            const task =
              (delegateArgs?.task as string) || "Delegated task";
            const requestedAgentId = delegateArgs?.useAgentId as
              | string
              | undefined;
            const { agentId, agentName } = resolveDelegationAgentDisplay(
              requestedAgentId,
              subagentJobForChat,
              getAgentName,
            );
            const jobIdFromStore = subagentJobForChat?.jobId;
            const placeholderId =
              jobIdFromStore || toolCall.id || `delegation-${index}`;
            delegationData = {
              id: placeholderId,
              agentId,
              agentName,
              task,
              context: (delegateArgs?.context as string) || undefined,
              status: "running",
              reportChatId: chatId,
            };
          }
        }

        const _showFilePreview = hasFilePreview(
          toolCall.toolName,
          toolCall.args,
          typeof toolCall.result === "string" ? toolCall.result : undefined,
        );
        const _showAppPreview = hasAppToolPreview(
          toolCall.toolName,
          toolCall.args,
          toolCall.result,
          toolCall.status,
        );
        const mediaItem = parseGeneratedMediaGalleryItem({
          toolName: toolCall.toolName,
          result: toolCall.result,
          status: toolCall.status,
          args: toolCall.args,
          fallbackId: `tool-${index}`,
        });
        if (mediaItem) {
          generatedMediaItems.push(mediaItem);
        }

        exploringItems.push(
          <div key={`tool-${index}`} className="exploring-tool-row">
            <div className="exploring-tool-item">
              <span className="exploring-tool-arrow">→</span>
              <span className="exploring-tool-name">
                {getToolDisplayLabel(toolCall)}
              </span>
              <ToolCallStatusIcon status={toolCall.status} />
            </div>
            <ToolCallResultFeedback
              status={toolCall.status}
              result={toolData.output}
              toolError={toolCall.error}
            />
            {_showFilePreview && (
              <FileWritePreview
                toolName={toolCall.toolName}
                args={toolCall.args}
                result={
                  typeof toolCall.result === "string"
                    ? toolCall.result
                    : undefined
                }
              />
            )}
            {_showAppPreview && (
              <AppToolPreview
                toolName={toolCall.toolName}
                args={toolCall.args}
                result={toolCall.result}
                status={toolCall.status}
              />
            )}
          </div>,
        );

        if (runJobData) {
          // Only add if we haven't already added this jobId
          if (!addedJobIds.has(runJobData.jobId)) {
            exploringItems.push(
              <JobStatusCard
                key={`job-inline-${runJobData.jobId}`}
                data={runJobData}
              />,
            );
            addedJobIds.add(runJobData.jobId);
          }
        }

        if (delegationData) {
          // Only add if we haven't already added this delegation ID
          if (!addedDelegationIds.has(delegationData.id)) {
            // Build MiniChatCard props for OUTSIDE working card
            const hasResult = !!toolCall.result;
            const hasRealJobId =
              hasResult ||
              !!delegationData.reportChatId ||
              !!subagentJobForChat?.jobId;
            const useMiniChat = hasRealJobId;
            const miniStatus =
              delegationData.status === "pending" ||
              delegationData.status === "running"
                ? "active"
                : delegationData.status === "completed"
                  ? "completed"
                  : "failed";
            
            // Store delegation data to render OUTSIDE working card
            if (useMiniChat) {
              delegationCardMap.set(delegationData.id, {
                delegationId: delegationData.id,
                subAgentName: delegationData.agentName ?? delegationData.agentId,
                task: delegationData.task,
                status: miniStatus,
                context: delegationData.context,
                resultText: delegationData.resultText,
                error: delegationData.error,
                subAgentIcon: delegationData.agentIcon,
              });
            } else {
              delegationCardMap.set(delegationData.id, delegationData);
            }
            
            addedDelegationIds.add(delegationData.id);
          }
        }
      }
    });

    // Render one plan card per planId (latest state wins)
    if (planCardMap.size > 0) {
      planCardMap.forEach((planData, planId) => {
        elements.push(<PlanCard key={`plan-${planId}`} data={planData} />);
      });
    }

    // Render key request cards (OUTSIDE exploring card, always visible)
    if (keyRequestCardMap.size > 0) {
      keyRequestCardMap.forEach((keyRequestData, keyName) => {
        // Still waiting on the user: the card is docked above the composer (ComposerDock).
        if (isKeyDocked(keyRequestData)) return;
        elements.push(
          <KeyRequestCard
            key={`key-request-${keyName}`}
            data={keyRequestData}
            chatId={chatId}
            onSubmit={handleKeySubmit}
            onCancel={handleKeyCancel}
            closed
          />,
        );
      });
    }

    // Open questions are docked above the composer; history keeps the answered copy.
    if (askUserData && !askOpen) {
      elements.push(<AskUserCard key="ask-user" data={askUserData} chatId={chatId} open={askOpen} />);
    }

    if (googleBlocked) {
      elements.push(<GoogleDataBlockedCard key="google-data-blocked" data={googleBlocked} chatId={chatId} />);
    }

    // Job status cards are rendered INLINE inside exploring card (after run_job tool)

    const delegationCardElements: React.ReactNode[] = [];
    if (delegationCardMap.size > 0) {
      delegationCardMap.forEach((delegationData, delegationId) => {
        if ("delegationId" in delegationData) {
          delegationCardElements.push(
            <MiniChatCard
              key={`delegation-${delegationId}`}
              delegationId={delegationData.delegationId}
              subAgentName={delegationData.subAgentName}
              task={delegationData.task}
              status={delegationData.status}
              context={delegationData.context}
              resultText={delegationData.resultText}
              error={delegationData.error}
              subAgentIcon={delegationData.subAgentIcon}
              defaultExpanded={false}
            />,
          );
        } else {
          delegationCardElements.push(
            <DelegationCard
              key={`delegation-${delegationId}`}
              data={delegationData}
            />,
          );
        }
      });
    }

    const hasActiveDelegation = Array.from(delegationCardMap.values()).some(
      (delegationData) => {
        if ("delegationId" in delegationData) {
          return delegationData.status === "active";
        }
        return (
          delegationData.status === "running" ||
          delegationData.status === "pending"
        );
      },
    );

    // Extract last activity for header
    let lastActivity = "Working";
    // Find the last tool or text item in the sequence
    for (let i = sequence.length - 1; i >= 0; i--) {
      const item = sequence[i];
      if (item.type === "tool") {
        const toolData = item.data as any;
        const toolName = toolData.name || "tool";
        const resolvedStatus = resolveToolCallStatus({
          explicitStatus:
            typeof toolData.status === "string" ? toolData.status : undefined,
          result: toolData.output,
        });
        const isRunning = resolvedStatus === "calling";
        
        // Special handling for run_job to show job name
        if (toolName === "run_job") {
          const jobId = (toolData.input?.jobId as string) || "unknown";
          const jobName = getJobName(jobId) || jobId;
          lastActivity = isRunning ? `Running job: ${jobName}` : `Job finished: ${jobName}`;
        } else {
          // Use the display label helper
          lastActivity = getToolDisplayLabel({
            toolName,
            args: toolData.input || {},
            status: resolvedStatus,
          });
        }
        break;
      } else if (item.type === "text" && typeof item.data === "string" && item.data.trim()) {
        // Text after the last tool is the user-facing reply (rendered below Working)
        if (i > lastToolIndex) {
          continue;
        }
        // Use first 50 chars of in-progress narration as activity
        const text = item.data.trim();
        lastActivity = text.length > 50 ? text.substring(0, 50) + "..." : text;
        break;
      }
    }

    // Working card holds tool activity; delegation cards render below (always visible)
    const webviewSessionPreviewState = collectWebviewSessionPreview(
      webviewSessionToolCalls,
      message.isStreaming,
    );
    const hasWorkingContent =
      exploringItems.length > 0 ||
      shouldShowWebviewSessionPreview(webviewSessionPreviewState);

    if (hasWorkingContent || delegationCardElements.length > 0) {
      const hasCallingTool = sequence.some((item) => {
        if (item.type !== "tool") return false;
        const data = item.data as {
          status?: string;
          output?: unknown;
          result?: unknown;
          input?: Record<string, unknown>;
          name?: string;
        };
        const status = resolveToolCallStatus({
          explicitStatus:
            typeof data.status === "string" ? data.status : undefined,
          result: data.output ?? data.result,
        });
        return status === "calling";
      });
      const isExploring =
        message.isStreaming || hasCallingTool || hasActiveDelegation;

      // Detect if the message was stopped by checking for stopped tools
      const wasStopped = sequence.some(
        (item) =>
          item.type === "tool" &&
          (item.data as { status?: string; error?: string }).status === "stopped" ||
          (item.data as { error?: string }).error === "Stopped by user",
      );

      if (hasWorkingContent) {
        const workingChildren: React.ReactNode[] = [...exploringItems];
        if (shouldShowWebviewSessionPreview(webviewSessionPreviewState)) {
          workingChildren.push(
            <WebviewSessionPreview
              key="webview-session-preview"
              state={webviewSessionPreviewState!}
            />,
          );
        }

        elements.push(
          <WorkingCard
            key="working"
            isExploring={isExploring}
            lastActivity={lastActivity}
            wasStopped={wasStopped}
            connectionPaused={connectionPaused}
            wasInterrupted={!!message.interrupted}
            isFinishingWork={isFinishingWork}
            contentRevision={workingChildren.length}
          >
            {workingChildren}
          </WorkingCard>,
        );
      }

      if (delegationCardElements.length > 0) {
        elements.push(...delegationCardElements);
      }
    }

    if (generatedMediaItems.length > 0) {
      elements.push(
        <GeneratedMediaGallery
          key="generated-media-gallery"
          items={generatedMediaItems}
          isStreaming={message.isStreaming}
        />,
      );
    }

    // User-facing response text stays below Working (not inside the collapsible)
    if (finalTextAfterAllTools) {
      elements.push(
        <div key="final-text" className="message-text">
          <Markdown mentions>{finalTextAfterAllTools}</Markdown>
        </div>,
      );
    }

    for (const followUp of delegationFollowUps) {
      const followUpText =
        getAssistantCopyText(followUp) || followUp.content.trim();
      if (!followUpText) continue;
      elements.push(
        <div
          key={`delegation-followup-${followUp.id}`}
          className="message-text"
        >
          <Markdown mentions>{followUpText}</Markdown>
        </div>,
      );
    }
  } else {
    // No tools - just render all text items
    const textItems = sequence.filter((item) => item.type === "text");
    const fullText = textItems.map((item) => item.data).join("\n\n");
    if (fullText.trim()) {
      elements.push(
        <div key="text" className="message-text">
          <Markdown mentions>{fullText}</Markdown>
        </div>,
      );
    }
  }

  return <>{elements}</>;
}

const MessageItemInner: React.FC<MessageItemProps> = ({
  chatId,
  message,
  delegationFollowUps = [],
  turnInFlight = false,
}) => {
  const isUser = message.role === "user";
  // A follow-up that was shown as a pending ghost finishes ghost → solid
  // instead of fading in from nothing. Decided once at mount.
  const [isLanding] = React.useState(() =>
    isLandingFollowUp(chatId, message),
  );
  const content = message.isStreaming
    ? message.streamingContent || message.content
    : message.content;

  // Get reasoning content (streaming or final)
  const reasoning = message.isStreaming
    ? message.streamingReasoning || message.reasoning
    : message.reasoning;

  // Load user profile from settings.
  //
  // Selected field by field rather than `useProfileStore()` whole: this
  // component is rendered once per message, so subscribing to the entire store
  // meant a write to any field — `plan`, say, which the billing refresh
  // re-asserts on every poll — re-rendered every message in the transcript.
  // Per-field selectors let zustand compare the primitive and bail out.
  const userName = useProfileStore((s) => s.name);
  const userEmail = useProfileStore((s) => s.email);
  const userImageUrl = useProfileStore((s) => s.imageUrl);
  const agentName = useAgentName();
  const agentLook = useAgentIdentity((s) => s.look);
  const openAgentSheet = useAgentIdentity((s) => s.openSheet);
  const loadProfile = useProfileStore((s) => s.loadProfile);
  const profileLoaded = useProfileStore((s) => s.loaded);
  useEffect(() => {
    if (!profileLoaded) {
      void loadProfile();
    }
  }, [loadProfile, profileLoaded]);

  // Get job name lookup from store
  const getJobName = useJobLiveLogsStore((state) => state.getJobName);

  // Subscribe to subagent job metadata so we re-render when subagent-job-started arrives
  const subagentJobForChat = useSubagentJobStore((s) =>
    s.getJobForChat(chatId),
  );

  // Resolve sub-agent name for delegation cards (shared store — single IPC subscription)
  const getAgentName = useSubAgentNameStore((s) => s.getAgentName);
  const connectionPaused =
    useChatStore((s) => s.chatStates.get(chatId)?.connectionPaused) ?? false;
  const isFinishingWork =
    useChatStore((s) => s.chatStates.get(chatId)?.isFinishingWork) ?? false;
  // Pen's ask_user options stay tappable until the user replies (this is still the last message).
  const askOpen = useChatStore((s) => s.chatStates.get(chatId)?.messages.at(-1)?.id === message.id);
  // A key request is docked above the composer only while it is unanswered; once the key is
  // saved the dock drops it, so the thread shows the "saved" receipt instead of nothing.
  const savedKeys = useCustomKeysStore((s) => s.keys);
  const isKeyDocked = (k: { name: string; status?: string }) =>
    askOpen && k.status === "awaiting_user_input" && !savedKeys.some((s) => s.name === k.name);

  const copyText = !isUser && !message.isStreaming ? getAssistantCopyText(message) : "";
  const showCopyButton = copyText.length > 0;

  // A teammate's mention: the card replaces the text (the text is for Pen's context).
  const mentionCards = isUser
    ? []
    : (message.toolCalls ?? []).flatMap((tc) => {
        const d = parseMentionCard(tc.toolName, tc.result);
        return d ? [d] : [];
      });
  const isMention = mentionCards.length > 0;
  // Pen's "Ask Shawkat?" suggestions (mention_person results), from the stored tool calls or the live sequence.
  const askCards = (() => {
    if (isUser) return [] as MentionAskData[];
    const seen = new Map<string, MentionAskData>();
    const add = (name: string | undefined, result: unknown) => {
      const d = name ? parseMentionAsk(name, result) : null;
      if (d) seen.set(d.mentioned.map((m) => m.mentionId).join(","), d);
    };
    (message.toolCalls ?? []).forEach((tc) => add(tc.toolName, tc.result));
    (message.sequence ?? []).forEach((it) => {
      if (it.type === "tool" && typeof it.data === "object") add((it.data as { name?: string }).name, (it.data as { output?: unknown }).output);
    });
    return [...seen.values()];
  })();
  // Pen's brand change cards (update_brand): before/after, Apply / Undo.
  const brandCards = (() => {
    if (isUser) return [] as Array<[string, BrandChangeData]>;
    const seen = new Map<string, BrandChangeData>();
    const add = (name: string | undefined, args: unknown, result: unknown) => {
      const d = name ? parseBrandChange(name, args, result) : null;
      if (d) seen.set(d.changeId ?? d.diff.map((x) => x.field + x.after).join("|"), d);
    };
    (message.toolCalls ?? []).forEach((tc) => add(tc.toolName, tc.args, tc.result));
    (message.sequence ?? []).forEach((it) => {
      if (it.type === "tool" && typeof it.data === "object") {
        const t = it.data as { name?: string; input?: unknown; args?: unknown; output?: unknown };
        add(t.name, t.input ?? t.args, t.output);
      }
    });
    return [...seen.entries()];
  })();

  // Check if message has V1-style sequence
  const hasSequence = message.sequence && message.sequence.length > 0;
  const showStreamingPlaceholder =
    !isUser &&
    !assistantMessageHasVisibleContent(message) &&
    (!!message.isStreaming || turnInFlight);

  return (
    <div
      className={`message-item${isLanding ? " message-item--landing" : ""}`}
      data-testid={`message-item-${isUser ? "user" : "assistant"}`}
    >
      {/* Avatar - matches v1 exactly */}
      <div className="message-avatar-container">
        {isUser ? (
          <UserAvatar
            imageUrl={userImageUrl}
            displayName={userName}
            email={userEmail}
            alt={userName || "User"}
            size={32}
          />
        ) : (
          // Assistant avatar — your agent (Papr mark in Papr blue by default). Click to personalize.
          <button
            type="button"
            className={`message-avatar-assistant message-avatar-assistant--agent${agentLook === "papr" ? "" : " message-avatar-assistant--face"}`}
            onClick={openAgentSheet}
            title="Personalize your agent"
            aria-label={`Personalize ${agentName}`}
            data-agent-hover
          >
            <AgentGlyph size={agentLook === "papr" ? 22 : 30} />
          </button>
        )}
      </div>

      {/* Message content */}
      <div
        className={`message-content${!isUser ? " message-content--assistant" : ""}`}
      >
        {/* Name label */}
        <span className="message-sender-name">
          {isUser ? (userName || "You") : agentName}
        </span>

        {isUser && message.attachments && message.attachments.length > 0 && (
          <MessageAttachments attachments={message.attachments} />
        )}

        {showStreamingPlaceholder ? <AgentLoadingDots /> : null}

        {/* V1-STYLE SEQUENCE RENDERING */}
        {hasSequence && !isUser ? (
          renderSequence(
            message.sequence!,
            message,
            chatId,
            subagentJobForChat,
            getJobName,
            getAgentName,
            connectionPaused && !!message.isStreaming,
            isFinishingWork && !!message.isStreaming,
            delegationFollowUps,
            askOpen,
            isKeyDocked,
          )
        ) : (
          /* FALLBACK: OLD FORMAT (no sequence) */
          <>
            {/* Thinking card - only for assistant messages */}
            {!isUser && reasoning && (
              <ThinkingCard
                content={reasoning}
                isStreaming={
                  message.isStreaming && !!message.streamingReasoning
                }
              />
            )}

            {/* Plan cards - one per planId (latest state wins) */}
            {!isUser &&
              (() => {
                const planMap = new Map<
                  string,
                  Parameters<typeof PlanCard>[0]["data"]
                >();
                message.toolCalls?.forEach((tc) => {
                  const plan = parsePlanFromToolResult(tc.toolName, tc.result);
                  if (plan) planMap.set(plan.planId, plan);
                });
                return Array.from(planMap.values()).map((plan) => (
                  <PlanCard key={plan.planId} data={plan} />
                ));
              })()}

            {/* Key request cards - one per keyName (latest state wins) */}
            {!isUser &&
              (() => {
                const keyRequestMap = new Map<
                  string,
                  Parameters<typeof KeyRequestCard>[0]["data"]
                >();
                message.toolCalls?.forEach((tc) => {
                  const keyRequest = parseKeyRequestFromToolResult(
                    tc.toolName,
                    tc.result,
                  );
                  if (keyRequest) keyRequestMap.set(keyRequest.name, keyRequest);
                });

                // Define handlers for fallback section
                const handleKeySubmit = saveRequestedKey;

                const handleKeyCancel = () => {
                  // Card will update to "cancelled" status
                };

                return Array.from(keyRequestMap.values())
                  .filter((k) => !isKeyDocked(k))
                  .map((keyRequest) => (
                  <KeyRequestCard
                    key={`key-request-fallback-${keyRequest.name}`}
                    data={keyRequest}
                    chatId={chatId}
                    onSubmit={handleKeySubmit}
                    onCancel={handleKeyCancel}
                    closed
                  />
                ));
              })()}

            {mentionCards.map((d) => <MentionCard key={`mention-${d.itemId}`} data={d} chatId={chatId} />)}

            {!isUser && !askOpen && !message.sequence?.length && (() => {
              const call = [...(message.toolCalls ?? [])].reverse().find((t) => (t.toolName ?? (t as { name?: string }).name) === "ask_user" && t.result);
              const ask = call ? parseAskUser(call.result) : null;
              return ask ? <AskUserCard data={ask} chatId={chatId} open={askOpen} /> : null;
            })()}

            {/* Tool calls - only for assistant messages */}
            {!isUser && !isMention && message.toolCalls && message.toolCalls.length > 0 && (
              <>
                <ExploringCard
                  toolCalls={message.toolCalls}
                  isStreaming={message.isStreaming}
                  narration={content} // Show agent's explanation after tool calls
                />
                {(() => {
                  const mediaItems: GeneratedMediaGalleryItem[] = [];
                  message.toolCalls.forEach((tc, index) => {
                    const item = parseGeneratedMediaGalleryItem({
                      toolName: tc.toolName,
                      result: tc.result,
                      status: tc.status,
                      args: tc.args,
                      fallbackId: tc.id ?? `fallback-${index}`,
                    });
                    if (item) mediaItems.push(item);
                  });
                  if (mediaItems.length === 0) return null;
                  return (
                    <GeneratedMediaGallery
                      key="generated-media-gallery-fallback"
                      items={mediaItems}
                      isStreaming={message.isStreaming}
                    />
                  );
                })()}
                {/* Job cards for run_job (fallback when no sequence) — one per
                    jobId, latest state wins. A message can call run_job twice
                    on the same job (a retry, or a finished run followed by an
                    in-flight one); rendering both emitted two cards under one
                    key, which React may drop, with contradictory status. The
                    sequence path above already dedupes via addedJobIds. */}
                {(() => {
                  const jobMap = new Map<
                    string,
                    Parameters<typeof JobStatusCard>[0]["data"]
                  >();
                  message.toolCalls.forEach((tc) => {
                    if (tc.toolName !== "run_job") return;
                    if (tc.result && tc.status === "success") {
                      const jobData = parseJobStatusFromToolResult(
                        tc.toolName,
                        tc.result,
                      );
                      if (jobData) jobMap.set(jobData.jobId, jobData);
                      return;
                    }
                    if (tc.status === "calling" && tc.args?.jobId) {
                      const jobId = tc.args.jobId as string;
                      jobMap.set(jobId, {
                        type: "job_status",
                        jobId,
                        jobName: getJobName(jobId) || jobId,
                        runId: "running",
                        status: "running",
                        startedAt: new Date().toISOString(),
                        runtime: tc.args?.runtime === "cloud" ? "cloud" : "local",
                      });
                    }
                  });
                  return Array.from(jobMap.entries()).map(([jobId, data]) => (
                    <JobStatusCard key={`job-fallback-${jobId}`} data={data} />
                  ));
                })()}
                {/* Delegation cards — one per delegationId, latest state wins.
                    The in-flight branch identifies a card by the chat's
                    subagent job, which is the same value for every concurrent
                    delegate_task, so two would otherwise share one key. */}
                {(() => {
                  const delegationMap = new Map<
                    string,
                    React.ComponentProps<typeof MiniChatCard>
                  >();

                  message.toolCalls.forEach((tc, index) => {
                    if (!isDelegateTaskInvocation(tc.toolName, tc.args)) {
                      return;
                    }

                    if (tc.result) {
                      const delegationData = parseDelegationFromToolCall(
                        tc.toolName,
                        tc.result,
                      );
                      if (!delegationData) return;
                      const miniStatus =
                        delegationData.status === "pending" ||
                        delegationData.status === "running"
                          ? "active"
                          : delegationData.status === "completed"
                            ? "completed"
                            : "failed";
                      delegationMap.set(delegationData.id, {
                        delegationId: delegationData.id,
                        subAgentName:
                          delegationData.agentName ?? delegationData.agentId,
                        task: delegationData.task,
                        status: miniStatus,
                        context: delegationData.context,
                        resultText: delegationData.resultText,
                        error: delegationData.error,
                        subAgentIcon: delegationData.agentIcon,
                        defaultExpanded: false,
                      });
                      return;
                    }

                    if (tc.status === "calling") {
                      const delegateArgs = delegateTaskArgsFromToolCall(
                        tc.toolName,
                        tc.args,
                      );
                      const task =
                        (delegateArgs?.task as string) || "Delegated task";
                      const requestedAgentId = delegateArgs?.useAgentId as
                        | string
                        | undefined;
                      const { agentId, agentName } =
                        resolveDelegationAgentDisplay(
                          requestedAgentId,
                          subagentJobForChat,
                          getAgentName,
                        );
                      const jobIdFromStore = subagentJobForChat?.jobId;
                      const placeholderId =
                        jobIdFromStore || tc.id || `delegation-${index}`;
                      if (!chatId && !jobIdFromStore) return;
                      delegationMap.set(placeholderId, {
                        delegationId: placeholderId,
                        subAgentName: agentName ?? agentId,
                        task,
                        status: "active",
                        context: (delegateArgs?.context as string) || undefined,
                        defaultExpanded: false,
                      });
                    }
                  });

                  return Array.from(delegationMap.entries()).map(
                    ([delegationId, props]) => (
                      <MiniChatCard
                        key={`delegation-fallback-${delegationId}`}
                        {...props}
                      />
                    ),
                  );
                })()}
              </>
            )}

            {/* Main message text */}
            {content && !isMention && (
              <div className="message-text">
                <Markdown mentions>{content}</Markdown>
                {message.isStreaming && !message.streamingReasoning && (
                  <span className="streaming-cursor">▊</span>
                )}
              </div>
            )}

            {delegationFollowUps.map((followUp) => {
              const followUpText =
                getAssistantCopyText(followUp) || followUp.content.trim();
              if (!followUpText) return null;
              return (
                <div
                  key={`delegation-followup-fallback-${followUp.id}`}
                  className="message-text"
                >
                  <Markdown mentions>{followUpText}</Markdown>
                </div>
              );
            })}
          </>
        )}

        {askCards.map((d) => <MentionAskCard key={`ask-${d.mentioned[0].mentionId}`} data={d} />)}
        {brandCards.map(([k, d]) => <BrandChangeCard key={`brand-${k}`} data={d} />)}

        {showCopyButton && <MessageCopyButton text={copyText} />}

        {/* Same status line the queued message had; it folds away as the message lands. */}
        {isUser && isLanding && <LandingStatus />}
      </div>
    </div>
  );
};

// Memoize to prevent re-renders of unchanged messages during streaming
export const MessageItem = React.memo(MessageItemInner, (prev, next) => {
  // Only re-render if the message actually changed
  if (prev.message.id !== next.message.id) return false;
  if (prev.message.content !== next.message.content) return false;
  if (prev.message.streamingContent !== next.message.streamingContent) return false;
  if (prev.message.streamingReasoning !== next.message.streamingReasoning) return false;
  if (prev.message.reasoning !== next.message.reasoning) return false;
  if (prev.message.isStreaming !== next.message.isStreaming) return false;
  if (prev.message.attachments !== next.message.attachments) return false;
  if (prev.message.sequence !== next.message.sequence) return false;
  if (prev.message.toolCalls !== next.message.toolCalls) return false;
  if (prev.chatId !== next.chatId) return false;
  if (prev.delegationFollowUps !== next.delegationFollowUps) return false;
  if (prev.turnInFlight !== next.turnInFlight) return false;
  return true;
});
