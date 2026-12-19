/**
 * The papr_build_app card, inline in the web chat: the exact HTML Claude renders (buildCard.ts),
 * hosted here as an MCP Apps host. The page already has the run live (SSE), so instead of letting
 * the card poll, every change is pushed into it as a tool-result the moment it happens, and its
 * papr_build_card_status calls are answered from that same state with no network round trip.
 * Its other calls (the finished app's preview: papr_card_html, papr_api, papr_app_version) go to
 * /chat-api/card-tool as the visitor. Runs in a sandboxed srcdoc frame: no cookies, no page access.
 */
import { useEffect, useRef, useState } from "react";
import type { Run } from "./chatApi";

const PROTOCOL = "2026-01-26";
const RES = ["https://files.papr.ai", "https://storage.googleapis.com"].join(" ");
const CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", `style-src 'unsafe-inline' ${RES}`, `img-src data: blob: ${RES}`,
  `font-src data: ${RES}`, `media-src data: blob: ${RES}`, "connect-src 'none'", "frame-src data: blob:",
].join("; ");
const theme = () => (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");

let cardHtml: Promise<string> | null = null;
const loadCard = () => (cardHtml ??= fetch("/chat-api/build-card", { credentials: "same-origin" }).then((r) => (r.ok ? r.text() : "")).then((h) =>
  h.replace(/<head[^>]*>/i, (m) => `${m}<meta http-equiv="Content-Security-Policy" content="${CSP}">`)));

type Msg = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown };

export function BuildCardFrame({ run, onMessage }: { run: Omit<Run, "chatId"> & { chatId?: string }; onMessage: (text: string) => void }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState("");
  const [height, setHeight] = useState(180);
  const [full, setFull] = useState(false);
  const live = useRef(run);
  const ready = useRef(false);
  const onMsg = useRef(onMessage);
  live.current = run;
  onMsg.current = onMessage;

  useEffect(() => { void loadCard().then(setHtml); }, []);

  const post = (m: Msg) => ref.current?.contentWindow?.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const result = () => ({ content: [{ type: "text", text: live.current.status }], structuredContent: { ...live.current } });

  // Every change to the run reaches the card at once (it redraws on tool-result).
  useEffect(() => { if (ready.current) post({ method: "ui/notifications/tool-result", params: result() }); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [run.status, run.progress, run.message, run.error]);

  useEffect(() => {
    const handler = async (e: MessageEvent) => {
      if (!ref.current || e.source !== ref.current.contentWindow) return;
      const m = e.data as Msg;
      if (!m || m.jsonrpc !== "2.0" || !m.method) return;
      const reply = (r: unknown) => m.id !== undefined && post({ id: m.id, result: r ?? {} });
      const p = m.params ?? {};
      switch (m.method) {
        case "ui/initialize":
          reply({ protocolVersion: PROTOCOL, hostInfo: { name: "papr-web", version: "1" }, hostCapabilities: { openLinks: {}, serverTools: {}, message: { text: {} } },
            hostContext: { theme: theme(), displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], platform: "web" } });
          return;
        case "ui/notifications/initialized":
          ready.current = true;
          post({ method: "ui/notifications/tool-input", params: { arguments: {} } });
          post({ method: "ui/notifications/tool-result", params: result() });
          return;
        case "ui/notifications/size-changed":
          if (typeof p.height === "number") setHeight(Math.min(Math.max(Math.ceil(p.height), 80), 1600));
          return;
        case "ui/request-display-mode": {
          const mode = p.mode === "fullscreen" ? "fullscreen" : "inline";
          setFull(mode === "fullscreen");
          reply({ mode });
          post({ method: "ui/notifications/host-context-changed", params: { displayMode: mode } });
          return;
        }
        case "ui/open-link":
          if (typeof p.url === "string" && /^https?:\/\//i.test(p.url)) window.open(p.url, "_blank", "noopener");
          reply({});
          return;
        case "ui/message": {
          const text = ((p.content as Array<{ type: string; text?: string }>) ?? []).map((b) => b.text ?? "").join("\n").trim();
          if (text) onMsg.current(text);
          reply({});
          return;
        }
        case "tools/call": {
          const name = String(p.name ?? "");
          if (name === "papr_build_card_status") { reply(result()); return; }
          try {
            const r = await fetch("/chat-api/card-tool", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
              body: JSON.stringify({ name, arguments: p.arguments ?? {} }) });
            reply(await r.json());
          } catch { reply({ isError: true, content: [{ type: "text", text: "That didn't work." }] }); }
          return;
        }
        default:
          reply({});
      }
    };
    window.addEventListener("message", handler);
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onTheme = () => post({ method: "ui/notifications/host-context-changed", params: { theme: theme() } });
    mq?.addEventListener("change", onTheme);
    return () => { window.removeEventListener("message", handler); mq?.removeEventListener("change", onTheme); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!html) return null;
  return (
    <div className={`wchat-card${full ? " wchat-card--full" : ""}`}>
      {full && <button className="wchat-card__close" aria-label="Close" onClick={() => { setFull(false); post({ method: "ui/notifications/host-context-changed", params: { displayMode: "inline" } }); }}>×</button>}
      <iframe ref={ref} title="Pen's build" sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" srcDoc={html} style={full ? undefined : { height }} />
    </div>
  );
}
