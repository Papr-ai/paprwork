/**
 * apps.papr.ai/chat: the real Pen in Papr Cloud, drawn with Papr Work's own chat components
 * (NewChatHome, InputBar, MessageList, ComposerDock) so web and desktop look and behave the same.
 * Each message starts a run in memory (agent-runs); the page follows it live over SSE and feeds
 * the desktop chat store, which those components read. /chat?c=web-… opens a saved chat.
 * Like the desktop, the chat fills the page: your chats live in the rail's Chats peek
 * (ui/web/shell), which opens them here via papr-webchat-open.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChatStore, defaultChatState } from "../../stores/chatStore";
import { useArtifactsStore } from "../../stores/artifactsStore";
import { useProfileStore } from "../../stores/profileStore";
import { InputBar } from "../../components/Chat/InputBar";
import { MessageList } from "../../components/Chat/MessageList";
import { setMessageExtras } from "../../components/Chat/MessageItem";
import { getModelById, type AIModel } from "../../constants/models";
import type { ChatModelSettings } from "../../utils/chatModelSettings";
import { BuildCardFrame, announceStopped } from "./BuildCardFrame";
import { WEB_MODELS, loadPick, savePick } from "./webModels";
import { ComposerDock } from "../../components/Chat/ComposerDock";
import { NewChatHomeBottom, NewChatHomeTop, useNewChatHome } from "../../components/Chat/NewChatHome";
import type { SequenceItem } from "../../types/chat";
import { chatApi, isLive, type Run, type Turn } from "./chatApi";
import { applyEvent, turnMessages, type ToolStep } from "./turnMessages";
import { webNotice } from "./webNotice";

type WTurn = Turn & { sequence?: SequenceItem[] | null };
const HOME = "web-new";
const chatFromUrl = () => new URLSearchParams(location.search).get("c") ?? undefined;
const setUrl = (id?: string) => history.replaceState(null, "", id ? `/chat?c=${encodeURIComponent(id)}` : "/chat");
const openLive = (url?: string) => url && window.open(url, "_blank", "noopener");

export function WebChat() {
  const [chatId, setChatId] = useState<string | undefined>(chatFromUrl);
  const [turns, setTurns] = useState<WTurn[]>([]);
  const [err, setErr] = useState("");
  const [sending, setSending] = useState(false);
  // Pen's model and thinking, picked in the composer like desktop (remembered in this browser).
  const [pick, setPick] = useState(loadPick);
  const model = getModelById(pick.model) ?? WEB_MODELS[0];
  const modelSettings = useMemo(() => ({ thinking: pick.thinking, contextLimit: 200_000, fast: false }), [pick.thinking]);
  const home = useNewChatHome();
  const key = chatId ?? HOME;
  const live = turns.find((t) => isLive(t.status));
  const waiting = turns[turns.length - 1]?.status === "needs_input" ? turns[turns.length - 1] : undefined;
  const busy = sending || Boolean(live);

  // Greeting name (NewChatHome reads the profile store, same as desktop).
  useEffect(() => { void useProfileStore.getState().loadProfile(); }, []);
  // Tell the rail's Chats list a chat was created or changed.
  const refreshList = useCallback(() => { window.dispatchEvent(new Event("papr-webchat-changed")); }, []);
  useEffect(() => {
    setErr("");
    if (!chatId) { setTurns([]); return; }
    chatApi.chat(chatId).then((t) => setTurns(t as WTurn[])).catch((e: Error) => { setTurns([]); setErr(e.message); });
  }, [chatId]);

  // The desktop components read the chat store: put this chat's turns there as messages.
  const messages = useMemo(() => turns.flatMap(turnMessages), [turns]);
  useEffect(() => {
    useChatStore.setState((s) => {
      const chatStates = new Map(s.chatStates);
      chatStates.set(key, { ...defaultChatState, ...(s.chatStates.get(key) ?? {}), messages, isSending: busy, isStreaming: Boolean(live) });
      return { chatStates };
    });
  }, [key, messages, busy, live]);

  // Follow the running turn live (memory pushes text, tool steps and the end; no polling).
  const liveId = live?.runId;
  useEffect(() => {
    if (!liveId) return;
    const patch = (f: (t: WTurn) => WTurn) => setTurns((ts) => ts.map((t) => (t.runId === liveId ? f(t) : t)));
    const es = new EventSource(`/chat-api/runs/${liveId}/events`, { withCredentials: true });
    es.onmessage = (e) => {
      let ev: { type: string; run?: Run & { sequence?: SequenceItem[] }; text?: string; tool?: ToolStep; runId?: string };
      try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.type === "run" && ev.run) patch((t) => ({ ...t, ...ev.run }));
      else if (ev.type === "text" || ev.type === "tool" || ev.type === "thinking") patch((t) => ({ ...t, sequence: applyEvent(t.sequence ?? [], ev) }));
      else if (ev.type === "handoff" && ev.runId) {
        const id = ev.runId;
        patch((t) => ({ ...t, handoffs: [...(t.handoffs ?? []).filter((x) => x !== id), id] }));
      }
      else if (ev.type === "end") {
        es.close();
        chatApi.run(liveId).then((r) => { patch((t) => ({ ...t, ...r })); refreshList(); }).catch(() => undefined);
      }
    };
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) chatApi.run(liveId).then((r) => patch((t) => ({ ...t, ...r }))).catch(() => undefined); };
    return () => es.close();
  }, [liveId, refreshList]);

  const send = useCallback(async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setErr(""); setSending(true);
    try {
      if (waiting) {
        const r = await chatApi.answer(waiting.runId, t);
        setTurns((ts) => [...ts.map((x) => (x.runId === waiting.runId ? { ...x, status: "answered" as const } : x)), { ...r, ask: t, status: "running" }]);
      } else {
        const r = await chatApi.send(t, chatId, { model: model.id, thinking: pick.thinking });
        setTurns((ts) => [...ts, { ...r, ask: t }]);
        if (r.chatId !== chatId) { setChatId(r.chatId); setUrl(r.chatId); }
      }
      refreshList();
    } catch (e) { setErr((e as Error).message); }
    finally { setSending(false); }
  }, [busy, waiting, chatId, refreshList, model.id, pick.thinking]);

  // Stop: the turn and every Pen task it started. What Pen said so far stays.
  const stop = useCallback(() => {
    if (!live) return;
    void chatApi.stop(live.runId)
      .then((r) => setTurns((ts) => ts.map((t) => (t.runId === r.runId ? { ...t, ...r } : t))))
      .catch((e: Error) => setErr(e.message))
      .finally(announceStopped);
  }, [live]);

  // Build cards under the message that handed work to Pen (MessageItem draws host extras).
  const sendRef = useRef(send);
  sendRef.current = send;
  const follow = useCallback((from: string, to: string) => {
    setTurns((ts) => ts.map((t) => (t.handoffs?.includes(from) ? { ...t, handoffs: t.handoffs.map((x) => (x === from ? to : x)) } : t)));
  }, []);
  useEffect(() => {
    setMessageExtras((m) => {
      const ids = (m as { webHandoffs?: string[] }).webHandoffs;
      if (!ids?.length) return null;
      return ids.map((id) => <BuildCardFrame key={id} runId={id} onSend={(x) => void sendRef.current(x)} onFollow={follow} />);
    });
    return () => setMessageExtras(null);
  }, [follow]);

  // Ask-user options (AskUserCard) and starters send the way they do on desktop.
  useEffect(() => {
    const h = (e: Event) => { const m = (e as CustomEvent<{ message?: string }>).detail?.message; if (m) void send(m); };
    window.addEventListener("papr-onboarding-send", h);
    return () => window.removeEventListener("papr-onboarding-send", h);
  }, [send]);

  const open = useCallback((id?: string) => { setChatId(id); setTurns([]); setUrl(id); }, []);
  // The rail's + and Chats rows open chats in place.
  useEffect(() => {
    const h = (e: Event) => open((e as CustomEvent<{ chatId?: string }>).detail?.chatId);
    window.addEventListener("papr-webchat-open", h);
    return () => window.removeEventListener("papr-webchat-open", h);
  }, [open]);
  // Your apps open live on the web (app:list carries each app's URL).
  const openApp = (id: string) => {
    const a = useArtifactsStore.getState().artifacts.find((x) => x.id === id) as { liveUrl?: string } | undefined;
    if (a?.liveUrl) window.location.assign(a.liveUrl); else window.location.assign("/my-apps");
  };
  const isHome = !chatId && turns.length === 0;

  // Failures show as the desktop composer's status chip. The latest turn's error, else a send error.
  const [dismissed, setDismissed] = useState("");
  const lastTurn = turns[turns.length - 1];
  const failure = err || (lastTurn?.status === "failed" ? lastTurn.error || "Pen couldn't finish that. Try again." : "");
  const notice = useMemo(
    () => (failure && failure !== dismissed
      ? webNotice(failure, {
        provider: model.provider, modelName: model.name, canRetry: Boolean(lastTurn?.ask) && !busy,
        ...(!err && lastTurn?.status === "failed" ? { kind: lastTurn.errorKind, detail: lastTurn.errorDetail } : {}),
      })
      : null),
    [failure, dismissed, model.provider, model.name, lastTurn?.ask, lastTurn?.status, lastTurn?.errorKind, lastTurn?.errorDetail, err, busy],
  );
  const retry = () => { setDismissed(failure); setErr(""); if (lastTurn?.ask) void send(lastTurn.ask); };

  return (
    <div className="wchat">
      <div className={`chat-container${isHome ? " chat-container--home" : ""}`}>
        {isHome ? <NewChatHomeTop home={home} /> : null}
        {!isHome && <MessageList chatId={key} messages={messages} isSending={busy} agentTurnInFlight={Boolean(live)} />}
        {!isHome ? <ComposerDock chatId={key} /> : null}
        <InputBar
          chatId={key}
          onSend={(m) => void send(m)}
          isSending={busy}
          onStop={stop}
          selectedModel={model}
          pickerModels={WEB_MODELS}
          onModelChange={(m: AIModel) => setPick((p) => savePick({ ...p, model: m.id }))}
          placeholder={waiting ? "Answer Pen…" : isHome ? "Ask Pen anything, or describe what to build" : "Reply to Pen…"}
          modelSettings={modelSettings}
          onChangeModelSettings={(patch: ChatModelSettings) => {
            if (typeof patch.thinking === "boolean") setPick((p) => savePick({ ...p, thinking: patch.thinking! }));
          }}
          onOpenSettings={() => window.location.assign("/settings")}
          providerNotice={notice}
          onResumeStream={retry}
          onDismissProviderNotice={() => { setDismissed(failure); setErr(""); }}
        />
        {isHome ? <NewChatHomeBottom home={home} onGet={(e) => openLive(e.liveUrl ?? undefined)} onOpenApp={openApp} /> : null}
      </div>
    </div>
  );
}
