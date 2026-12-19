/**
 * apps.papr.ai/chat: the real Pen, running in Papr Cloud (same engine as Pen SMS and the Claude
 * connector). Each message starts a run in memory; the page follows it until Pen answers. Chats are
 * saved in the cloud, so they survive reloads and other devices: /chat?c=web-… opens one.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { chatApi, isLive, type ChatSummary, type Run, type Turn } from "./chatApi";
import { Markdown } from "./markdown";
import { TurnProgress } from "./TurnProgress";
import { openInDesktop } from "../desktop";

const POLL_MS = 1500;
const chatFromUrl = () => new URLSearchParams(location.search).get("c") ?? undefined;
const setUrl = (chatId?: string) => history.replaceState(null, "", chatId ? `/chat?c=${encodeURIComponent(chatId)}` : "/chat");

export function WebChat() {
  const [chatId, setChatId] = useState<string | undefined>(chatFromUrl);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState("");
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const live = turns.find((t) => isLive(t.status) || t.status === "needs_input");
  const busy = sending || Boolean(live && isLive(live.status));

  const refreshList = useCallback(() => { chatApi.chats().then(setChats).catch(() => undefined); }, []);
  useEffect(refreshList, [refreshList]);

  useEffect(() => {
    setErr("");
    if (!chatId) { setTurns([]); return; }
    chatApi.chat(chatId).then(setTurns).catch((e: Error) => { setTurns([]); setErr(e.message); });
  }, [chatId]);

  // Follow the turn Pen is working on. The run lives in the cloud; this only reads it.
  const liveId = live && isLive(live.status) ? live.runId : undefined;
  useEffect(() => {
    if (!liveId) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await chatApi.run(liveId);
        if (stop) return;
        setTurns((ts) => ts.map((t) => (t.runId === liveId ? { ...t, ...r } : t)));
        if (!isLive(r.status)) { refreshList(); return; }
      } catch { /* a blip: try again */ }
      if (!stop) setTimeout(() => void tick(), POLL_MS);
    };
    const h = setTimeout(() => void tick(), POLL_MS);
    return () => { stop = true; clearTimeout(h); };
  }, [liveId, refreshList]);

  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [turns.length, live?.progress?.say, live?.status]);

  const add = (r: Run, ask: string) => {
    setTurns((ts) => [...ts, { ...r, ask }]);
    if (r.chatId !== chatId) { setChatId(r.chatId); setUrl(r.chatId); }
  };

  const send = async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setDraft(""); setErr(""); setSending(true);
    try { add(await chatApi.send(t, chatId), t); refreshList(); }
    catch (e) { setErr((e as Error).message); setDraft(t); }
    finally { setSending(false); }
  };

  const answer = async (runId: string, a: string) => {
    setErr(""); setSending(true);
    try {
      const r = await chatApi.answer(runId, a);
      setTurns((ts) => [...ts.map((t) => (t.runId === runId ? { ...t, status: "answered" as const } : t)), { ...r, ask: a, status: "running" }]);
    } catch (e) { setErr((e as Error).message); }
    finally { setSending(false); }
  };

  const open = (id?: string) => { setChatId(id); setUrl(id); };

  return (
    <div className="wchat">
      <aside className="wchat__side" aria-label="Your chats">
        <button className="wchat__new" onClick={() => open(undefined)}>New chat</button>
        {chats.map((c) => (
          <button key={c.chatId} className={`wchat__item${c.chatId === chatId ? " is-on" : ""}`} onClick={() => open(c.chatId)} title={c.title}>
            <span className="wchat__item-t">{c.title}</span>
            {(c.status === "running" || c.status === "needs_input") && <span className="wchat__dot is-run" />}
          </button>
        ))}
      </aside>
      <main className="wchat__main">
        <header className="wchat__head">
          <span className="wchat__title">{chats.find((c) => c.chatId === chatId)?.title ?? "Chat"}</span>
          <span className="wchat__badge" title="Pen runs in Papr Cloud and keeps working if you close this tab. Work that needs your Mac opens in Papr Work.">Cloud</span>
          <span className="wchat__grow" />
          <button className="wchat__ghost" onClick={() => openInDesktop(draft)}>Open in Papr Work</button>
        </header>
        <div className="wchat__list">
          {!turns.length && !chatId && (
            <div className="wchat__empty">
              <h1>What should Pen do?</h1>
              <p>Pen works in the cloud with your apps, data and automations, and keeps going if you close this tab.</p>
              <div className="wchat__chips">
                {["What apps do I have?", "Build a tracker for my reading list", "Summarize what changed this week"].map((s) => (
                  <button key={s} onClick={() => void send(s)}>{s}</button>
                ))}
              </div>
            </div>
          )}
          {turns.map((t) => (
            <div key={t.runId} className="wchat__turn">
              <div className="wchat__msg wchat__msg--user">{t.ask}</div>
              {t.status === "done" && t.message ? <div className="wchat__msg wchat__md"><Markdown text={t.message} /></div>
                : t.status === "failed" ? <div className="wchat__msg wchat__err">{t.error || "Pen couldn't finish that. Try again."}</div>
                : t.status === "answered" ? null
                : <TurnProgress run={t} onAnswer={(a) => void answer(t.runId, a)} disabled={sending} />}
            </div>
          ))}
          {err && <div className="wchat__msg wchat__err">{err}</div>}
          <div ref={end} />
        </div>
        <form className="wchat__composer" onSubmit={(e) => { e.preventDefault(); void send(draft); }}>
          <textarea
            value={draft} rows={1} aria-label="Message"
            placeholder={busy ? "Pen is working… you can close this tab" : "Ask Pen…"}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(draft); } }}
          />
          <button type="submit" disabled={!draft.trim() || busy}>Send</button>
        </form>
      </main>
    </div>
  );
}
