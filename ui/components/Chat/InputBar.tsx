/**
 * InputBar Component - Message input with send button
 * Handles textarea auto-resize, keyboard shortcuts, context artifacts, and slash commands
 */

import * as React from "react";
import type { PlanProvider } from "../../utils/subscriptionPlanUsage";
import {
  useState,
  useRef,
  KeyboardEvent,
  useEffect,
  forwardRef,
  useImperativeHandle,
  useCallback,
} from "react";
import { CHAT_MODELS } from "../../constants/models";
import type { AIModel } from "../../constants/models";
import { ModelSettingsButton } from "./ModelSettingsButton";
import type { ChatModelSettings } from "../../utils/chatModelSettings";
import type { ResolvedModelSettings } from "../../utils/buildAgentConfig";
import { ContextDropdown } from "./ContextDropdown";
import { ContextMeter } from "./ContextMeter";
import type { ChatPayer } from "./ChatPayer";
import { ProviderErrorChip } from "./ProviderErrorChip";
import type { ProviderNotice } from "../../utils/providerErrorPresentation";
import type { ContextInfo } from "./ContextInspectorModal";
import { ContextPills } from "./ContextPills";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { MentionMenu, cachedTeammates, insertMention, mentionQueryAt, type Teammate } from "./MentionMenu";
import { mentionSegments } from "./mentionText";
import type { Artifact } from "../../stores/artifactsStore";
import {
  createArtifactsFromIncomingFiles,
  readIncomingFiles,
  classifyAttachmentFiles,
  describeRejectedAttachments,
} from "../../utils/chatAttachmentFiles";
import { useChatStore } from "../../stores/chatStore";
import { useOllama } from "../../hooks/useOllama";
import { useDebouncedCallback } from "../../hooks/useDebouncedCallback";
import { useDismissOnOutsideClick } from "../../hooks/useDismissOnOutsideClick";
import { getUnavailableModelMessage } from "../../utils/modelAvailabilityMessage";
import "./InputBar.css";

interface InputBarProps {
  chatId: string; // Chat ID for persisting draft messages
  onSend: (
    message: string,
    context?: Artifact[],
  ) => void | Promise<void>;
  /** Stop the in-flight turn, then send immediately (double-enter shortcut). */
  onInterruptAndSend?: (
    message: string,
    context?: Artifact[],
  ) => void | Promise<void>;
  onQueue?: (message: string, context?: Artifact[]) => void;
  /** Number of messages currently queued for this chat. */
  queuedCount?: number;
  /** Stop the in-flight turn and send the first queued message (double-enter on empty input). */
  onSendFirstQueuedNow?: () => void | Promise<void>;
  onStop?: () => void;
  onSlashCommand?: (commandId: string) => void;
  isSending?: boolean;
  placeholder?: string;
  selectedModel?: AIModel;
  onModelChange?: (model: AIModel) => void;
  /** Returns true if user has API key or OAuth for this model */
  isModelAvailable?: (model: AIModel) => boolean;
  /** Called when user clicks a locked model - open settings to add key/OAuth */
  onOpenSettings?: () => void;
  /** Open Settings → model picker visibility section */
  onOpenSettingsModels?: () => void;
  /** Models pinned to the chat picker (from Settings) */
  pickerModels?: AIModel[];
  /** Effective thinking/effort/context/fast for this chat and model. */
  modelSettings: ResolvedModelSettings;
  onChangeModelSettings: (patch: ChatModelSettings) => void;
  /** Fast mode is API-key only — pi-ai carries no `speed` parameter. */
  authType?: "oauth" | "apiKey";
  /** Subscription OAuth hides API-dollar estimates in the context panel. */
  billingMode?: "metered" | "subscription";
  /** Who pays: provider mark on the pill, word next to the context circle. */
  payer?: ChatPayer;
  /** Switched to Papr credits after a limit (chatCredits running). */
  switchedToCredits?: boolean;
  /** Whose subscription allowance the context panel should read. */
  planProvider?: PlanProvider | null;
  /** Fires after file context pills are added (e.g. drag-drop) so parent can clear drag-over UI */
  onFileAttachmentsAdded?: () => void;
  /** Bump to open the context panel from outside (the /context command). */
  contextPanelSignal?: number;
  /** Hand the loaded breakdown to the parent's full inspector. */
  onOpenContextInspector?: (info: ContextInfo, sectionId?: string) => void;
  /**
   * The current provider failure, already phrased for a person, or null.
   *
   * It renders here rather than above the transcript because a failed turn is
   * a fact about the message you just sent: the answer belongs next to the
   * send button and the context dial, not pinned to the top of the window
   * where it outranks the conversation.
   */
  providerNotice?: ProviderNotice | null;
  /** Retry in flight, so the notice's one button can show its own progress. */
  isResumingStream?: boolean;
  onResumeStream?: () => void;
  onDismissProviderNotice?: () => void;
  onCreditsGo?: (always: boolean) => void;
  onCreditsStop?: () => void;
  /** Apps pill for the bottom left (once the chat has started; the new chat shows the full panel). */
  appsMenu?: React.ReactNode;
  /** Pill shown first among the context pills (a pending Get from Apps). */
  contextLead?: React.ReactNode;
  /** A one-line problem shown above the context pills (e.g. why a Get failed). */
  contextNotice?: string | null;
}

export interface InputBarRef {
  focus: () => void;
  /** Add dropped or pasted files as the same context attachments as "Attach file". */
  attachFiles: (files: File[]) => void;
  /** Put a queued follow-up back in the composer to change it (kept above any draft). */
  editText: (text: string) => void;
  /** Put an app or document in this message's context, as a pill. */
  addContext: (artifact: Artifact) => void;
}

export const InputBar = forwardRef<InputBarRef, InputBarProps>(
  (
    {
      chatId,
      onSend,
      onInterruptAndSend,
      onQueue,
      queuedCount = 0,
      onSendFirstQueuedNow,
      onStop,
      onSlashCommand,
      isSending = false,
      placeholder = "Type a message...",
      selectedModel,
      onModelChange,
      isModelAvailable,
      onOpenSettings,
      onOpenSettingsModels,
      onFileAttachmentsAdded,
      pickerModels,
      modelSettings,
      onChangeModelSettings,
      authType,
      billingMode = "metered",
      payer = null,
      switchedToCredits = false,
      planProvider = null,
      contextPanelSignal,
      onOpenContextInspector,
      providerNotice = null,
      isResumingStream = false,
      onResumeStream,
      onDismissProviderNotice,
      onCreditsGo,
      onCreditsStop,
      appsMenu,
      contextLead,
      contextNotice = null,
    },
    ref,
  ) => {
    // Draft lives outside chatStates so debounced saves do not re-render MessageList.
    const setDraftMessage = useChatStore((state) => state.setDraftMessage);
    const clearDraftMessage = useChatStore((state) => state.clearDraftMessage);

    // Ollama status for showing install indicator
    const { hasModel, hostTotalRamGb } = useOllama({
      subscribeDownloadProgress: false,
    });

    // Seeded through the store's getter, which falls back to the durable copy:
    // after a reload or a crash the in-memory map is empty, and reading it
    // directly would paint an empty composer over a draft that still exists.
    const [message, setMessage] = useState(() =>
      useChatStore.getState().getDraftMessage(chatId),
    );
    const [, setIsFocused] = useState(false);
    const [showContextDropdown, setShowContextDropdown] = useState(false);
    const [showModelSettings, setShowModelSettings] = useState(false);
    const [showSlashMenu, setShowSlashMenu] = useState(false);
    const [slashQuery, setSlashQuery] = useState("");
    /** Text after "@" at the cursor while picking a teammate; null when not picking. */
    const [mentionQuery, setMentionQuery] = useState<string | null>(null);
    /** Names picked from the @ menu this session (the team cache may still be loading). */
    const [pickedNames, setPickedNames] = useState<string[]>([]);
    const mirrorRef = useRef<HTMLDivElement>(null);
    const [mentionOpen, setMentionOpen] = useState(false);
    const [selectedArtifacts, setSelectedArtifacts] = useState<Artifact[]>([]);
    const [isSavingAttachments, setIsSavingAttachments] = useState(false);
    const [attachmentError, setAttachmentError] = useState<string | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const inputBarRef = useRef<HTMLDivElement>(null);
    const contextAddBtnRef = useRef<HTMLButtonElement>(null);
    const contextDropdownRef = useRef<HTMLDivElement>(null);
    const lastSendAttemptRef = useRef<number>(0);
    const resizeRafRef = useRef<number | null>(null);

    const scheduleTextareaResize = useCallback(() => {
      if (resizeRafRef.current != null) return;
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = null;
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
      });
    }, []);

    useEffect(() => {
      return () => {
        if (resizeRafRef.current != null) {
          cancelAnimationFrame(resizeRafRef.current);
        }
      };
    }, []);

    // Use first model as default if none selected
    const currentModel = selectedModel || CHAT_MODELS[0];
    const visiblePickerModels = pickerModels ?? [currentModel];
    const modelAvailable = isModelAvailable?.(currentModel) ?? true;
    const unavailableMessage = getUnavailableModelMessage(currentModel);

    // Sync message state with store when chatId changes
    useEffect(() => {
      const draft = useChatStore.getState().getDraftMessage(chatId);
      setMessage(draft);
    }, [chatId]);

    // Debounced save to store - only saves 300ms after user stops typing
    const debouncedSaveDraft = useDebouncedCallback(
      (chatId: string, draft: string) => {
        setDraftMessage(chatId, draft);
      },
      300,
    );

    // Save draft message to store (debounced to avoid lag on every keystroke)
    useEffect(() => {
      debouncedSaveDraft(chatId, message);
    }, [message, chatId, debouncedSaveDraft]);

    // The debounce leaves a 300ms window in which the newest keystrokes exist
    // only in component state. Flush on the way out so that window does not
    // include the moment the pane unmounts or the page goes away.
    const pendingDraftRef = useRef({ chatId, message });
    pendingDraftRef.current = { chatId, message };
    useEffect(() => {
      const flush = () => {
        const pending = pendingDraftRef.current;
        setDraftMessage(pending.chatId, pending.message);
      };
      window.addEventListener("pagehide", flush);
      return () => {
        window.removeEventListener("pagehide", flush);
        flush();
      };
    }, [setDraftMessage]);

    const appendFileArtifacts = useCallback(
      async (incoming: File[]) => {
        if (incoming.length === 0) return;

        // Classify here rather than at each drop target: the drop surfaces
        // (whole chat, message list, input bar) and paste all funnel through
        // this one function, and it is the only one of them that owns an error
        // surface to report a rejection on.
        const { accepted, rejected } = classifyAttachmentFiles(incoming);
        const rejectionMessage = describeRejectedAttachments(rejected);

        if (accepted.length === 0) {
          setAttachmentError(
            rejectionMessage ??
              "Could not attach file. Try again or check that Paprwork can access the file.",
          );
          return;
        }

        setIsSavingAttachments(true);
        setAttachmentError(null);
        try {
          const newArtifacts = await createArtifactsFromIncomingFiles(
            accepted,
            chatId,
          );
          if (newArtifacts.length === 0) {
            setAttachmentError(
              "Could not attach file. Try again or check that Paprwork can access the file.",
            );
            return;
          }
          if (newArtifacts.length < accepted.length) {
            // A partial failure used to be invisible: some files attached and
            // the rest vanished with nothing said.
            setAttachmentError(
              `Attached ${newArtifacts.length} of ${accepted.length} files. The rest could not be read.`,
            );
          } else if (rejectionMessage) {
            setAttachmentError(rejectionMessage);
          }
          setSelectedArtifacts((prev) => {
            const out = [...prev];
            for (const a of newArtifacts) {
              if (!out.some((x) => x.id === a.id)) out.push(a);
            }
            return out;
          });
          setIsFocused(true);
          onFileAttachmentsAdded?.();
          queueMicrotask(() => textareaRef.current?.focus());
        } catch (error) {
          // This was a try/finally with no catch, so anything thrown on the way
          // in — the base64 encode running out of stack on a large file, an IPC
          // rejection — became an unhandled rejection and the drop looked like
          // it had simply been ignored.
          console.error("[InputBar] Failed to attach files:", error);
          setAttachmentError(
            `Could not attach file: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        } finally {
          setIsSavingAttachments(false);
        }
      },
      [chatId, onFileAttachmentsAdded],
    );

    const handleFileDragOver = useCallback((e: React.DragEvent) => {
      if ([...e.dataTransfer.types].includes("Files")) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }
    }, []);

    const handleFileDrop = useCallback(
      (e: React.DragEvent) => {
        const files = readIncomingFiles(e.dataTransfer);
        if (files.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        void appendFileArtifacts(files);
      },
      [appendFileArtifacts],
    );

    const handlePaste = useCallback(
      (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const files = readIncomingFiles(e.clipboardData);
        if (files.length === 0) return;
        e.preventDefault();
        void appendFileArtifacts(files);
      },
      [appendFileArtifacts],
    );

    // Expose focus + file attach for drag-drop on parent (whole chat surface)
    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          textareaRef.current?.focus();
        },
        attachFiles: (files: File[]) => {
          void appendFileArtifacts(files);
        },
        editText: (text: string) => {
          setMessage((current) => {
            const next = current.trim() ? `${text}\n\n${current}` : text;
            setDraftMessage(chatId, next);
            return next;
          });
          scheduleTextareaResize();
          textareaRef.current?.focus();
        },
        addContext: (artifact: Artifact) => {
          setSelectedArtifacts((prev) => (prev.some((a) => a.id === artifact.id) ? prev : [...prev, artifact]));
          textareaRef.current?.focus();
        },
      }),
      [appendFileArtifacts, chatId, setDraftMessage, scheduleTextareaResize],
    );

    // Auto-focus on mount
    useEffect(() => {
      textareaRef.current?.focus();
    }, []);

    useDismissOnOutsideClick(
      showContextDropdown,
      () => setShowContextDropdown(false),
      contextAddBtnRef,
      contextDropdownRef,
    );

    // Context artifact management
    const handleSelectArtifact = useCallback((artifact: Artifact) => {
      setSelectedArtifacts((prev) => {
        if (prev.some((a) => a.id === artifact.id)) return prev;
        return [...prev, artifact];
      });
      setShowContextDropdown(false);
    }, []);

    const handleRemoveArtifact = useCallback((id: string) => {
      setSelectedArtifacts((prev) => prev.filter((a) => a.id !== id));
    }, []);

    // Slash command selection
    const handleSlashSelect = useCallback(
      (commandId: string) => {
        setShowSlashMenu(false);
        setSlashQuery("");
        setMessage("");
        onSlashCommand?.(commandId);
      },
      [onSlashCommand],
    );

    const restoreComposerAfterFailedSend = (
      text: string,
      artifacts: Artifact[],
    ) => {
      setMessage(text);
      setDraftMessage(chatId, text);
      setSelectedArtifacts(artifacts);
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
        scheduleTextareaResize();
      }
    };

    const handleSend = () => {
      const trimmedMessage = message.trim();
      const hasAttachments = selectedArtifacts.length > 0;
      // A pending Get is enough to send: the install is the message.
      if (!trimmedMessage && !hasAttachments && !contextLead) return;

      const messageToSend =
        trimmedMessage ||
        (hasAttachments ? "Please review the attached file(s)." : "");
      const artifactsToSend =
        selectedArtifacts.length > 0 ? [...selectedArtifacts] : undefined;
      const now = Date.now();
      const timeSinceLastAttempt = now - lastSendAttemptRef.current;

      // If agent is working
      if (isSending) {

        // Double-enter / double-click within 1s: stop the current turn and send now.
        if (timeSinceLastAttempt < 1000) {
          const sendNow = onInterruptAndSend ?? onSend;
          void sendNow(messageToSend, artifactsToSend);
          setMessage("");
          clearDraftMessage(chatId);
          setSelectedArtifacts([]);

          if (textareaRef.current) {
            textareaRef.current.style.height = "auto";
          }
          lastSendAttemptRef.current = 0;
        } else {
          // First attempt while agent is working - queue the message
          if (onQueue) {
            onQueue(messageToSend, artifactsToSend);
          }
          setMessage("");
          clearDraftMessage(chatId);
          setSelectedArtifacts([]);

          if (textareaRef.current) {
            textareaRef.current.style.height = "auto";
          }
          lastSendAttemptRef.current = now;
        }
      } else {
        // Agent not working - send normally; restore the composer if send fails
        // before the user message is committed (e.g. stuck prior send lock).
        setMessage("");
        clearDraftMessage(chatId);
        setSelectedArtifacts([]);

        if (textareaRef.current) {
          textareaRef.current.style.height = "auto";
        }
        lastSendAttemptRef.current = 0;

        void (async () => {
          try {
            await onSend(messageToSend, artifactsToSend);
          } catch (error) {
            console.warn("[InputBar] Send failed, restoring composer:", error);
            restoreComposerAfterFailedSend(
              messageToSend,
              artifactsToSend ?? [],
            );
          }
        })();
      }
    };

    const handleStop = () => {
      if (onStop) {
        onStop();
      }
    };

    const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      // The @ picker handles its own keys (window listener), like the slash menu.
      if (mentionOpen && ["ArrowUp", "ArrowDown", "Tab", "Enter"].includes(e.key)) return;
      if (mentionQuery !== null && e.key === "Escape") { setMentionQuery(null); return; }
      // Let the slash command menu handle navigation keys
      if (
        showSlashMenu &&
        (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Tab")
      ) {
        return; // SlashCommandMenu handles these via window event
      }
      if (showSlashMenu && e.key === "Enter") {
        return; // Let SlashCommandMenu handle Enter
      }
      if (showSlashMenu && e.key === "Escape") {
        setShowSlashMenu(false);
        return;
      }

      // Send on Enter (without Shift)
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        // Double-Enter shortcut: first Enter queued the message + cleared
        // the input. A second Enter on an empty input while the agent is
        // still working should stop and send the queued message now.
        if (
          !message.trim() &&
          isSending &&
          queuedCount > 0 &&
          onSendFirstQueuedNow
        ) {
          void onSendFirstQueuedNow();
          lastSendAttemptRef.current = 0;
          return;
        }
        handleSend();
      }
    };

    const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const value = e.target.value;
      setMessage(value);

      setMentionQuery(value.startsWith("/") ? null : mentionQueryAt(value, e.target.selectionStart ?? value.length));

      // Detect slash commands: must start with "/" and have no spaces before the query
      if (value.startsWith("/") && !value.includes(" ")) {
        setSlashQuery(value.slice(1));
        setShowSlashMenu(true);
      } else {
        setShowSlashMenu(false);
        setSlashQuery("");
      }

      // Auto-resize textarea (deferred to next frame to avoid blocking input paint)
      scheduleTextareaResize();
    };

    const handleMentionSelect = (m: Teammate) => {
      const el = textareaRef.current;
      const next = insertMention(message, el?.selectionStart ?? message.length, m.displayName);
      setMessage(next.text);
      setPickedNames((p) => (p.includes(m.displayName) ? p : [...p, m.displayName]));
      setMentionQuery(null);
      requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(next.cursor, next.cursor); });
    };

    // Handle blur - only hide if clicking outside the entire input bar
    const handleBlur = (e: React.FocusEvent<HTMLTextAreaElement>) => {
      // Check if the new focus target is within the input bar
      const relatedTarget = e.relatedTarget as Node | null;
      if (!relatedTarget || !inputBarRef.current?.contains(relatedTarget)) {
        setIsFocused(false);
        setShowModelSettings(false);
        setShowContextDropdown(false);
      }
    };

    return (
      <div
        className="input-bar"
        ref={inputBarRef}
        style={{ position: "relative" }}
      >
        {mentionQuery !== null && !showSlashMenu && (
          <MentionMenu query={mentionQuery} onSelect={handleMentionSelect} onClose={() => setMentionQuery(null)} onVisible={setMentionOpen} />
        )}

        {/* Slash command menu */}
        {showSlashMenu && (
          <SlashCommandMenu
            query={slashQuery}
            onSelect={handleSlashSelect}
            onClose={() => setShowSlashMenu(false)}
          />
        )}

        <div
          className="input-bar__wrapper"
          onDragOver={handleFileDragOver}
          onDrop={handleFileDrop}
        >
          {/* Context pills - shown when artifacts are selected */}
          {(selectedArtifacts.length > 0 || Boolean(contextLead) || Boolean(attachmentError || contextNotice)) && (
            <div className="input-context-section">
              {attachmentError || contextNotice ? (
                <div className="input-context-section__error" role="alert">
                  {attachmentError || contextNotice}
                </div>
              ) : null}
              {selectedArtifacts.length > 0 || contextLead ? (
                <ContextPills artifacts={selectedArtifacts} onRemove={handleRemoveArtifact} lead={contextLead} chatId={chatId} />
              ) : null}
            </div>
          )}

          {showContextDropdown && (
            <ContextDropdown
              chatId={chatId}
              isOpen={showContextDropdown}
              onClose={() => setShowContextDropdown(false)}
              onSelectArtifact={handleSelectArtifact}
              selectedIds={selectedArtifacts.map((a) => a.id)}
              dropdownRef={contextDropdownRef}
            />
          )}

          {/* Input row */}
          <div className="input-row">
            {(() => {
              const segs = mentionSegments(message, [...pickedNames, ...cachedTeammates().map((m) => m.displayName)]);
              const hasPill = segs.some((x) => x.mention);
              return (
            <div className={`input-textarea-wrap${hasPill ? " input-textarea-wrap--pills" : ""}`}>
            {hasPill ? (
              <div ref={mirrorRef} className="input-mirror" aria-hidden="true">
                {segs.map((x, i) => (x.mention ? <span key={i} className="input-mirror__pill">{x.text}</span> : <span key={i}>{x.text}</span>))}
                {"\u200b"}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              onScroll={(e) => { if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop; }}
              className="input-textarea"
              data-testid="chat-input"
              value={message}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              onFocus={() => setIsFocused(true)}
              onBlur={handleBlur}
              onPaste={handlePaste}
              onDragOver={handleFileDragOver}
              onDrop={handleFileDrop}
              placeholder={placeholder}
              rows={1}
            />
            </div>
              );
            })()}
            {providerNotice ? (
              <ProviderErrorChip
                notice={providerNotice}
                isResuming={isResumingStream}
                onResume={onResumeStream}
                onDismiss={onDismissProviderNotice}
                onCreditsGo={onCreditsGo}
                onCreditsStop={onCreditsStop}
                onOpenSettings={onOpenSettings}
              />
            ) : null}
            {selectedModel ? (
              <ContextMeter
                chatId={chatId}
                model={selectedModel.id}
                contextLimit={modelSettings.contextLimit}
                isSending={isSending}
                openSignal={contextPanelSignal}
                billingMode={billingMode}
                planProvider={planProvider}
                payer={payer}
                onOpenFullInspector={(info, sectionId) =>
                  onOpenContextInspector?.(info, sectionId)
                }
              />
            ) : null}
          </div>

          {/* Footer: + and Apps (after the first message) on the left; model and send on the right. */}
          {(

            <div className="input-footer">
              <div className="model-controls">
                <button
                  ref={contextAddBtnRef}
                  type="button"
                  className={`context-add${showContextDropdown ? " is-on" : ""}`}
                  data-testid="add-context"
                  aria-label="Add context"
                  title="Add files, docs or apps"
                  onClick={() => {
                    setShowModelSettings(false);
                    setShowContextDropdown(!showContextDropdown);
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </button>
                {appsMenu}
                {!modelAvailable && (
                  <p className="model-unavailable-notice">
                    {unavailableMessage}
                  </p>
                )}
              </div>
              <div className="input-footer__actions">
                <ModelSettingsButton
                  model={currentModel}
                  resolved={modelSettings}
                  authType={authType}
                  payer={payer}
                  switchedToCredits={switchedToCredits}
                  onChangeSettings={onChangeModelSettings}
                  pickerModels={visiblePickerModels}
                  isModelAvailable={isModelAvailable}
                  hasModel={hasModel}
                  hostTotalRamGb={hostTotalRamGb}
                  onSelectModel={(model) => onModelChange?.(model)}
                  onOpenSettings={() => onOpenSettings?.()}
                  onOpenSettingsModels={() => onOpenSettingsModels?.()}
                  open={showModelSettings}
                  onOpenChange={(next) => {
                    if (next) setShowContextDropdown(false);
                    setShowModelSettings(next);
                  }}
                  onDismissed={() => textareaRef.current?.focus()}
                />
                <button
                  className={`send-button ${isSending ? "send-button-stop" : message.trim() || selectedArtifacts.length > 0 || contextLead ? "send-button-active" : ""}`}
                  data-testid={isSending ? "stop-button" : "send-button"}
                  onClick={isSending ? handleStop : handleSend}
                  disabled={
                    isSavingAttachments ||
                    (!isSending &&
                      !message.trim() &&
                      selectedArtifacts.length === 0 &&
                      !contextLead)
                  }
                  type="button"
                  aria-label={isSending ? "Stop agent" : "Send message"}
                  title={
                    isSending
                      ? "Stop agent (or press Enter to stop & send new message)"
                      : "Send message"
                  }
                >
                  {isSending ? (
                    // Stop icon (square)
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                      <rect
                        x="5"
                        y="5"
                        width="10"
                        height="10"
                        fill="currentColor"
                        rx="1"
                      />
                    </svg>
                  ) : (
                    // Send icon (paper plane)
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                      <path
                        d="M2.5 10L17.5 3.33333L10.8333 18.3333L9.16667 11.6667L2.5 10Z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  },
);

InputBar.displayName = "InputBar";
