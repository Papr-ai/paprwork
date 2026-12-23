/**
 * The live build card for work Pen handed off (apps.papr.ai/chat). It is the same card Claude shows
 * for papr_build_app (/chat-api/build-card, src/gateway/services/mcp/buildCard.ts); this component is
 * its host, speaking the MCP Apps messages the card sends:
 *
 *   ui/initialize, size-changed, request-display-mode   answered here (theme, height; "fullscreen" = right panel on wide screens)
 *   tools/call papr_build_card_status                    answered from the run we already follow live
 *   tools/call papr_card_html / papr_api / app_version   /chat-api/card-tool (the finished app preview)
 *   ui/message                                           Pen's question answered, or "try again"
 *   ui/open-link                                         opens in a new tab
 *
 * The run itself is followed over SSE (/chat-api/runs/:id/events) and pushed into the card the moment
 * it changes, so the card never waits on its own 3 s poll.
 */
import { useEffect, useRef, useState } from "react";
import { chatApi, isLive, type Run } from "./chatApi";

type Rpc = { jsonrpc: "2.0"; id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown };
const PROTOCOL = "2026-01-26";
/** Fired after a Stop so every card re-reads its run (WebChat fires it too). */
export const STOPPED = "papr-webchat-stopped";
export const announceStopped = () => window.dispatchEvent(new Event(STOPPED));
const theme = () => (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");

export function BuildCardFrame({ runId, onSend, onFollow }: {
  runId: string;
  /** A message to Pen in this chat (the card's "Try again"). */
  onSend: (text: string) => void;
  /** Pen's question was answered: follow the run that carries on. */
  onFollow: (from: string, to: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [height, setHeight] = useState(180);
  const [full, setFull] = useState(false);
  const ready = useRef(false);
  const runRef = useRef<Run | null>(null);
  runRef.current = run;

  const post = (m: Omit<Rpc, "jsonrpc">) => frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const push = (r: Run) => post({ method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: r.status }], structuredContent: r } });

  // Follow the run live.
  useEffect(() => {
    let es: EventSource | null = null, stop = false;
    const reread = () => chatApi.run(runId).then((r) => { if (!stop) setRun(r); }).catch(() => undefined);
    void reread().then(() => {
      if (stop || (runRef.current && !isLive(runRef.current.status))) return;
      es = new EventSource(`/chat-api/runs/${runId}/events`, { withCredentials: true });
      es.onmessage = (e) => {
        let ev: { type: string; run?: Run; progress?: Run["progress"] };
        try { ev = JSON.parse(e.data); } catch { return; }
        if (ev.type === "run" && ev.run) setRun(ev.run);
        else if (ev.type === "progress" && ev.progress) setRun((r) => (r ? { ...r, progress: ev.progress } : r));
        else if (ev.type === "end") { es?.close(); void reread(); }
      };
      es.onerror = () => { if (es?.readyState === EventSource.CLOSED) void reread(); };
    });
    // Stop (here or in the composer): read the run once more instead of waiting on the stream.
    const onStopped = () => { es?.close(); void reread(); };
    window.addEventListener(STOPPED, onStopped);
    return () => { stop = true; es?.close(); window.removeEventListener(STOPPED, onStopped); };
  }, [runId]);

  useEffect(() => { if (run && ready.current) push(run); }, [run]);

  // Speak to the card.
  useEffect(() => {
    const onMsg = async (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow) return;
      const m = e.data as Rpc;
      if (!m || m.jsonrpc !== "2.0" || !m.method) return;
      const reply = (result: unknown) => m.id !== undefined && post({ id: m.id, result: result ?? {} });
      const p = m.params ?? {};
      switch (m.method) {
        case "ui/initialize":
          reply({ protocolVersion: PROTOCOL, hostInfo: { name: "papr-web", version: "1" }, hostCapabilities: { openLinks: {}, serverTools: {} },
            hostContext: { theme: theme(), displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] } });
          return;
        case "ui/notifications/initialized":
          ready.current = true;
          if (runRef.current) push(runRef.current); else push({ runId, chatId: "", status: "running" });
          return;
        case "ui/notifications/size-changed":
          if (typeof p.height === "number") setHeight(Math.min(Math.max(p.height, 80), 1600));
          return;
        case "ui/request-display-mode": {
          const mode = p.mode === "fullscreen" ? "fullscreen" : "inline";
          setFull(mode === "fullscreen");
          reply({ mode });
          return;
        }
        case "ui/open-link":
          if (typeof p.url === "string" && /^https?:\/\//.test(p.url)) window.open(p.url, "_blank", "noopener");
          reply({});
          return;
        case "ui/message": {
          const text = ((p.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "").trim();
          reply({});
          const cur = runRef.current;
          if (!text) return;
          if (cur?.status === "needs_input") {
            const next = await chatApi.answer(cur.runId, text).catch(() => null);
            if (next) onFollow(cur.runId, next.runId);
          } else onSend(text);
          return;
        }
        case "tools/call": {
          const name = String(p.name ?? "");
          if (name === "papr_build_card_status") {
            reply({ content: [{ type: "text", text: runRef.current?.status ?? "running" }], structuredContent: runRef.current ?? { runId, status: "running" } });
            return;
          }
          // Only the app this run made. The app runs inside the card with your session behind it;
          // without this it could ask for any other app you can open.
          const own = runApp(runRef.current), a = (p.arguments ?? {}) as Record<string, unknown>;
          if (!own || a.namespaceId !== own.namespaceId || a.slug !== own.slug) {
            reply({ isError: true, content: [{ type: "text", text: "Not available here" }] });
            return;
          }
          const r = await fetch("/chat-api/card-tool", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
            body: JSON.stringify({ name, arguments: p.arguments ?? {} }) }).then((x) => x.json()).catch(() => ({ isError: true, content: [{ type: "text", text: "That didn't work." }] }));
          reply(r);
          return;
        }
        default:
          reply({});
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [runId, onSend, onFollow]);

  // Follow the page's light/dark.
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const h = () => post({ method: "ui/notifications/host-context-changed", params: { theme: theme() } });
    mq?.addEventListener("change", h);
    return () => mq?.removeEventListener("change", h);
  }, []);

  // Expanded on a wide screen: the chat makes room for the panel on the right (webChat.css).
  useEffect(() => {
    if (!full) return;
    document.body.classList.add("wchat-split");
    return () => document.body.classList.remove("wchat-split");
  }, [full]);

  // Esc leaves fullscreen, like Claude.
  useEffect(() => {
    if (!full) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setFull(false);
      post({ method: "ui/notifications/host-context-changed", params: { displayMode: "inline" } });
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [full]);

  const live = run ? isLive(run.status) : true;
  return (
    <div className={`wbuild${full ? " wbuild--full" : ""}`} data-testid="build-card">
      <iframe
        ref={frame}
        className="wbuild__frame"
        title="Pen's build"
        src="/chat-api/build-card"
        sandbox="allow-scripts allow-forms allow-popups"
        style={full ? undefined : { height }}
      />
      {live && !full ? (
        <button type="button" className="wbuild__stop" onClick={() => void chatApi.stop(runId).catch(() => undefined).finally(announceStopped)}>
          Stop Pen
        </button>
      ) : null}
    </div>
  );
}

/** The app a run made, as {namespaceId, slug}. Older runs only carry its URL: /{namespaceId}/{slug}/. */
export function runApp(run: Run | null): { namespaceId: string; slug: string } | null {
  const app = run?.progress?.app;
  if (!app) return null;
  if (app.namespaceId && app.slug) return { namespaceId: app.namespaceId, slug: app.slug };
  try {
    const [namespaceId, slug] = new URL(app.url ?? "").pathname.split("/").filter(Boolean);
    return namespaceId && slug ? { namespaceId, slug } : null;
  } catch { return null; }
}
