/**
 * apps.papr.ai/chat: the real Pen in Papr Cloud, drawn with Papr Work's own chat components
 * (NewChatHome, InputBar, MessageList, ComposerDock) so web and desktop look and behave the same.
 * Each message starts a run in memory (agent-runs); the page follows it live over SSE and feeds
 * the desktop chat store, which those components read. /chat?c=web-… opens a saved chat.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useChatStore, defaultChatState } from "../../stores/chatStore";
import { useArtifactsStore } from "../../stores/artifactsStore";
import { useProfileStore } from "../../stores/profileStore";
import { InputBar } from "../../components/Chat/InputBar";
import { MessageList } from "../../components/Chat/MessageList";
import { ComposerDock } from "../../components/Chat/ComposerDock";
import { NewChatHomeBottom, NewChatHomeTop, useNewChatHome } from "../../components/Chat/NewChatHome";
import type { SequenceItem } from "../../types/chat";
import { chatApi, isLive, type ChatSummary, type Run, type Turn } from "./chatApi";
import { applyEvent, turnMessages, type ToolStep } from "./turnMessages";

type WTurn = Turn & { sequence?: SequenceItem[] | null };
const HOME = "web-new";
const MODEL_SETTINGS = { thinking: false, contextLimit: 200_000, fast: false };
const chatFromUrl = () => new URLSearchParams(location.search).get("c") ?? undefined;
const setUrl = (id?: string) => history.replaceState(null, "", id ? `/chat?c=${encodeURIComponent(id)}` : "/chat");
const openLive = (url?: string) => url && window.open(url, "_blank", "noopener");

export function WebChat() {
  const [chatId, setChatId] = useState<string | undefined>(chatFromUrl);
  const [turns, setTurns] = useState<WTurn[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [err, setErr] = useState("");
  const [sending, setSending] = useState(false);
  const home = useNewChatHome();
  const key = chatId ?? HOME;
  const live = turns.find((t) => isLive(t.status));
  const waiting = turns[turns.length - 1]?.status === "needs_input" ? turns[turns.length - 1] : undefined;
  const busy = sending || Boolean(live);

  // Greeting name (NewChatHome reads the profile store, same as desktop).
  useEffect(() => { void useProfileStore.getState().loadProfile(); }, []);
  const refreshList = useCallback(() => { chatApi.chats().then(setChats).catch(() => undefined); }, []);
  useEffect(refreshList, [refreshList]);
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
      let ev: { type: string; run?: Run & { sequence?: SequenceItem[] }; text?: string; tool?: ToolStep };
      try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.type === "run" && ev.run) patch((t) => ({ ...t, ...ev.run }));
      else if (ev.type === "text" || ev.type === "tool") patch((t) => ({ ...t, sequence: applyEvent(t.sequence ?? [], ev) }));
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
        const r = await chatApi.send(t, chatId);
        setTurns((ts) => [...ts, { ...r, ask: t }]);
        if (r.chatId !== chatId) { setChatId(r.chatId); setUrl(r.chatId); }
      }
      refreshList();
    } catch (e) { setErr((e as Error).message); }
    finally { setSending(false); }
  }, [busy, waiting, chatId, refreshList]);

  // Ask-user options (AskUserCard) and starters send the way they do on desktop.
  useEffect(() => {
    const h = (e: Event) => { const m = (e as CustomEvent<{ message?: string }>).detail?.message; if (m) void send(m); };
    window.addEventListener("papr-onboarding-send", h);
    return () => window.removeEventListener("papr-onboarding-send", h);
  }, [send]);

  const open = (id?: string) => { setChatId(id); setUrl(id); };
  // Your apps open live on the web (app:list carries each app's URL).
  const openApp = (id: string) => {
    const a = useArtifactsStore.getState().artifacts.find((x) => x.id === id) as { liveUrl?: string } | undefined;
    if (a?.liveUrl) window.location.assign(a.liveUrl); else window.location.assign("/my-apps");
  };
  const isHome = !chatId && turns.length === 0;

  return (
    <div className="wchat">
      {chats.length > 0 && (
        <aside className="wchat__side" aria-label="Your chats">
          <button className="wchat__new" onClick={() => open(undefined)}>New chat</button>
          {chats.map((c) => (
            <button key={c.chatId} className={`wchat__item${c.chatId === chatId ? " is-on" : ""}`} onClick={() => open(c.chatId)} title={c.title}>
              <span className="wchat__item-t">{c.title}</span>
              {(c.status === "running" || c.status === "needs_input") && <span className="wchat__dot is-run" />}
            </button>
          ))}
        </aside>
      )}
      <div className={`chat-container${isHome ? " chat-container--home" : ""}`}>
        {isHome ? <NewChatHomeTop home={home} /> : null}
        {!isHome && <MessageList chatId={key} messages={messages} isSending={busy} agentTurnInFlight={Boolean(live)} />}
        {!isHome ? <ComposerDock chatId={key} /> : null}
        {err && <div className="wchat__err" role="alert">{err}</div>}
        <InputBar
          chatId={key}
          onSend={(m) => void send(m)}
          isSending={busy}
          placeholder={waiting ? "Answer Pen…" : isHome ? "Ask Pen anything, or describe what to build" : "Reply to Pen…"}
          modelSettings={MODEL_SETTINGS}
          onChangeModelSettings={() => undefined}
          onOpenSettings={() => window.location.assign("/settings")}
        />
        {isHome ? <NewChatHomeBottom home={home} onGet={(e) => openLive(e.liveUrl ?? undefined)} onOpenApp={openApp} /> : null}
      </div>
    </div>
  );
}
