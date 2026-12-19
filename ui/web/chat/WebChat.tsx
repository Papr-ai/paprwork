/**
 * apps.papr.ai/chat: Pen on the web. Messages stream from /chat-api/turn; tools that carry a card
 * render it inline (McpCardFrame), the same cards Claude shows from the Papr connector.
 * This first cut keeps the conversation in this tab (sessionStorage); cloud chat history is next.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { streamTurn, type ChatEvent, type ChatMessage, type Json } from "./chatApi";
import { McpCardFrame, type CardPayload } from "./McpCardFrame";
import { Markdown } from "./markdown";
import { openInDesktop } from "../desktop";

type Item =
  | { kind: "user"; id: string; text: string }
  | { kind: "text"; id: string; text: string }
  | { kind: "tool"; id: string; name: string; title?: string; args: Json; done: boolean; isError?: boolean; result?: Json; card?: CardPayload }
  | { kind: "error"; id: string; text: string };

const KEY = "papr.webchat.v1";
const uid = () => Math.random().toString(36).slice(2);
const label = (name: string, title?: string) => title || name.replace(/^papr_/, "").replace(/_/g, " ");

function load(): { items: Item[]; history: ChatMessage[] } {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "") as { items: Item[]; history: ChatMessage[] }; } catch { return { items: [], history: [] }; }
}

export function WebChat() {
  const [state, setState] = useState(load);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => { try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch { /* full */ } }, [state]);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [state.items.length]);

  const onEvent = useCallback((e: ChatEvent) => {
    setState((s) => {
      const items = [...s.items];
      if (e.type === "text") items.push({ kind: "text", id: uid(), text: e.text });
      else if (e.type === "tool") items.push({ kind: "tool", id: e.id, name: e.name, title: e.title, args: e.args, done: false });
      else if (e.type === "tool_result") {
        const i = items.findIndex((x) => x.kind === "tool" && x.id === e.id);
        if (i >= 0) items[i] = { ...(items[i] as Extract<Item, { kind: "tool" }>), done: true, isError: e.isError, result: e.result, card: e.card as CardPayload | undefined };
      } else if (e.type === "error") items.push({ kind: "error", id: uid(), text: e.message });
      else if (e.type === "done") return { items, history: e.messages };
      return { ...s, items };
    });
  }, []);

  const send = useCallback(async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setDraft("");
    setBusy(true);
    const history = state.history;
    setState((s) => ({ ...s, items: [...s.items, { kind: "user", id: uid(), text: t }] }));
    abort.current = new AbortController();
    try {
      await streamTurn(history, t, onEvent, abort.current.signal);
    } catch (err) {
      if ((err as Error).name !== "AbortError") onEvent({ type: "error", message: "Lost the connection. Try again." });
    } finally {
      setBusy(false);
      abort.current = null;
    }
  }, [busy, state.history, onEvent]);

  const reset = () => { abort.current?.abort(); setState({ items: [], history: [] }); };

  return (
    <div className="wchat">
      <header className="wchat__head">
        <span className="wchat__title">Chat</span>
        <span className="wchat__badge" title="Runs in Papr Cloud. Work that needs your Mac opens in Papr Work.">Cloud</span>
        <span className="wchat__grow" />
        <button className="wchat__ghost" onClick={() => openInDesktop(draft)}>Open in Papr Work</button>
        <button className="wchat__ghost" onClick={reset} disabled={!state.items.length}>New chat</button>
      </header>
      <div className="wchat__list">
        {!state.items.length && (
          <div className="wchat__empty">
            <h1>What should Pen do?</h1>
            <p>Your apps, data and automations are here. Ask, or try one:</p>
            <div className="wchat__chips">
              {["Show my apps", "What's new in Community?", "Build a tracker for my reading list"].map((s) => (
                <button key={s} onClick={() => void send(s)}>{s}</button>
              ))}
            </div>
          </div>
        )}
        {state.items.map((it) =>
          it.kind === "user" ? <div key={it.id} className="wchat__msg wchat__msg--user">{it.text}</div>
          : it.kind === "text" ? <div key={it.id} className="wchat__msg wchat__md"><Markdown text={it.text} /></div>
          : it.kind === "error" ? <div key={it.id} className="wchat__msg wchat__err">{it.text}</div>
          : (
            <div key={it.id} className="wchat__tool">
              <div className={`wchat__chip${it.isError ? " is-err" : ""}`}>
                <span className={`wchat__dot${it.done ? "" : " is-run"}`} />{label(it.name, it.title)}
              </div>
              {it.card && it.result && <McpCardFrame card={it.card} args={it.args} result={it.result} onAsk={(t) => void send(t)} />}
            </div>
          ),
        )}
        {busy && <div className="wchat__typing" aria-label="Pen is working"><span /><span /><span /></div>}
        <div ref={end} />
      </div>
      <form className="wchat__composer" onSubmit={(e) => { e.preventDefault(); void send(draft); }}>
        <textarea
          value={draft} rows={1} placeholder="Ask Pen…" aria-label="Message"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(draft); } }}
        />
        {busy
          ? <button type="button" onClick={() => abort.current?.abort()}>Stop</button>
          : <button type="submit" disabled={!draft.trim()}>Send</button>}
      </form>
    </div>
  );
}
