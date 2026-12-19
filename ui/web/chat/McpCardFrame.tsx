/**
 * One MCP Apps card in the web chat: the same ui:// HTML Claude renders, hosted here with
 * ext-apps' AppBridge. The card runs in a sandboxed srcdoc frame (opaque origin: no cookies,
 * no access to this page); its tools/call and resources/read go to /chat-api as the visitor.
 */
import { useEffect, useRef, useState } from "react";
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { chatApi } from "./chatApi";

export interface CardPayload { uri: string; html: string; csp?: { resourceDomains?: string[]; connectDomains?: string[] } }

const theme = (): "light" | "dark" => (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");

/** CSP for the card document: inline code only, pictures/fonts from the domains the card declared. */
export function withCsp(html: string, csp?: CardPayload["csp"]): string {
  const res = (csp?.resourceDomains ?? []).filter((d) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(d)).join(" ");
  const conn = (csp?.connectDomains ?? []).filter((d) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(d)).join(" ");
  const policy = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    `style-src 'unsafe-inline' ${res}`.trim(),
    `img-src data: blob: ${res}`.trim(),
    `media-src data: blob: ${res}`.trim(),
    `font-src data: ${res}`.trim(),
    `connect-src ${conn || "'none'"}`,
    "frame-src 'self' data: blob:",
  ].join("; ");
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (h) => `${h}${meta}`) : `${meta}${html}`;
}

export function McpCardFrame({ card, args, result, onAsk }: {
  card: CardPayload;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  onAsk: (text: string) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);
  const [full, setFull] = useState(false);
  const askRef = useRef(onAsk);
  askRef.current = onAsk;

  useEffect(() => {
    const frame = ref.current;
    const win = frame?.contentWindow;
    if (!frame || !win) return;
    const bridge = new AppBridge(null, { name: "papr-web", version: "1.0.0" },
      { openLinks: {}, serverTools: {}, serverResources: {}, message: { text: {} }, updateModelContext: { text: {} } },
      { hostContext: { theme: theme(), displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], locale: navigator.language, platform: "web" } });
    bridge.oncalltool = async (p) => (await chatApi.tool(p.name, (p.arguments ?? {}) as Record<string, unknown>)) as never;
    bridge.onreadresource = async (p) => (await chatApi.resource(p.uri)) as never;
    bridge.onopenlink = async ({ url }) => {
      if (/^https?:\/\//i.test(url) || url.startsWith("papr://")) window.open(url, "_blank", "noopener");
      return {};
    };
    bridge.onmessage = async (p) => {
      const text = (p.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n").trim();
      if (text) askRef.current(text);
      return {};
    };
    bridge.onupdatemodelcontext = async () => ({});
    bridge.onsizechange = ({ height: h }) => { if (h) setHeight(Math.min(Math.max(Math.ceil(h), 60), 2000)); };
    bridge.onrequestdisplaymode = async ({ mode }) => { setFull(mode === "fullscreen"); return { mode }; };
    bridge.oninitialized = () => {
      void bridge.sendToolInput({ arguments: args });
      void bridge.sendToolResult(result as never);
    };
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onTheme = () => bridge.setHostContext({ theme: theme() });
    mq?.addEventListener("change", onTheme);
    void bridge.connect(new PostMessageTransport(win, win));
    return () => {
      mq?.removeEventListener("change", onTheme);
      void bridge.teardownResource({}).catch(() => undefined).finally(() => void bridge.close());
    };
    // The card is a fixed snapshot of one tool call: connect once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={`wchat-card${full ? " wchat-card--full" : ""}`}>
      {full && <button className="wchat-card__close" onClick={() => setFull(false)} aria-label="Close">×</button>}
      <iframe
        ref={ref}
        title="Papr card"
        sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"
        srcDoc={withCsp(card.html, card.csp)}
        style={full ? undefined : { height }}
      />
    </div>
  );
}
