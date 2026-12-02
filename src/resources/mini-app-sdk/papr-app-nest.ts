/**
 * Hosts the full app (dist/cards/app.html) inside a card, for "Expand".
 *
 * The card is the nested frame's MCP Apps host: it answers ui/initialize itself, hands
 * over the app's tool result (namespaceId/slug, so papr-app-frame can route /api), and
 * relays every other request (tools/call → papr_api, open-link, …) to Claude/ChatGPT.
 */
import type { HostContext, McpHostBridge, ToolResult } from "./papr-mcp-bridge.ts";

type Json = Record<string, unknown>;
interface Msg {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Json;
}

export const FULL_APP_VIEW = "app";

export interface NestedApp {
  frame: HTMLIFrameElement;
  /** Forward host → app notifications (theme changes, teardown). */
  forward: (method: string, params: Json) => void;
  close: () => void;
}

export function nestFullApp(opts: {
  doc: Document;
  win: Window;
  container: HTMLElement;
  html: string;
  bridge: McpHostBridge;
  result: ToolResult;
  hostContext: () => HostContext;
  title: string;
}): NestedApp {
  const { doc, win, bridge } = opts;
  const frame = doc.createElement("iframe");
  frame.className = "pc-app";
  frame.title = opts.title;
  // Same sandbox Claude gives cards: scripts + forms, no same-origin, no top navigation.
  frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups");
  const post = (m: Omit<Msg, "jsonrpc">): void => frame.contentWindow?.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const onMessage = async (e: MessageEvent): Promise<void> => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data as Msg | undefined;
    if (!m || m.jsonrpc !== "2.0" || !m.method) return;
    const reply = (result?: Json, err?: string): void => {
      if (m.id === undefined) return;
      post(err ? { id: m.id, ...({ error: { code: -32000, message: err } } as Json) } : { id: m.id, ...({ result: result ?? {} } as Json) });
    };
    switch (m.method) {
      case "ui/initialize":
        reply({
          protocolVersion: (m.params?.protocolVersion as string) ?? "2026-01-26",
          hostInfo: { name: "papr-card", version: "1" },
          hostCapabilities: { openLinks: {}, serverTools: {} },
          hostContext: { ...opts.hostContext(), displayMode: "fullscreen" },
        });
        return;
      case "ui/notifications/initialized":
        post({ method: "ui/notifications/tool-input", params: { arguments: {} } });
        post({ method: "ui/notifications/tool-result", params: opts.result as Json });
        return;
      case "ui/notifications/size-changed":
        return; // fullscreen: the frame fills the view and scrolls itself
      case "ui/request-display-mode":
        reply({ mode: "fullscreen" });
        return;
      default:
        if (m.id === undefined) {
          bridge.relayNotify(m.method, m.params ?? {});
          return;
        }
        try {
          reply(await bridge.relay(m.method, m.params ?? {}));
        } catch (err) {
          reply(undefined, (err as Error)?.message ?? String(err));
        }
    }
  };
  const listener = (e: MessageEvent): void => void onMessage(e);
  win.addEventListener("message", listener);
  frame.srcdoc = opts.html;
  opts.container.appendChild(frame);
  return {
    frame,
    forward: (method, params) => post({ method, params }),
    close: () => {
      win.removeEventListener("message", listener);
      frame.remove();
    },
  };
}
