/**
 * Runs a whole published Papr app inside Claude/ChatGPT (the "Expand" view).
 *
 * Bundled FIRST into dist/cards/app.html (cardBuild.buildFullAppCard), before the app's own
 * code, so by the time the app runs:
 *   - fetch('/api/…') and EventSource('/api/jobs/events') go through papr_api as the user
 *     (papr-mcp-transport), exactly like on apps.papr.ai
 *   - localStorage/sessionStorage work even in an opaque sandboxed frame (in-memory fallback)
 *   - the frame reports its height and follows the host's light/dark theme
 *
 * The app needs no changes. Its host is either Claude directly or a Papr card that nests it.
 */
import { McpHostBridge, windowPort } from "./papr-mcp-bridge.ts";
import { installMcpTransport, type AppRef } from "./papr-mcp-transport.ts";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => (m.has(String(k)) ? m.get(String(k))! : null),
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(String(k)),
    setItem: (k, v) => void m.set(String(k), String(v)),
  };
}

/** Opaque-origin frames throw on storage access; apps shouldn't crash for it. */
export function ensureStorage(win: typeof globalThis = globalThis): void {
  for (const name of ["localStorage", "sessionStorage"] as const) {
    let ok = false;
    try {
      const s = win[name];
      s.setItem("__papr_probe", "1");
      s.removeItem("__papr_probe");
      ok = true;
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        Object.defineProperty(win, name, { value: memoryStorage(), configurable: true });
      } catch {
        /* non-configurable: leave it */
      }
    }
  }
}

export function startAppFrame(win: typeof globalThis = globalThis): McpHostBridge {
  ensureStorage(win);
  const bridge = new McpHostBridge(windowPort(win as unknown as Window), { name: "papr-app", version: "1.0.0" });
  let resolveRef!: (r: AppRef) => void;
  const ref = new Promise<AppRef>((r) => (resolveRef = r));
  installMcpTransport({ callTool: (name, args) => bridge.callTool(name, args), ref, win });
  const theme = (t?: string): void => {
    const root = (win as unknown as Window).document?.documentElement;
    if (root) root.dataset.theme = t === "dark" ? "dark" : "light";
  };
  bridge.onHostContext = (h) => theme(h.theme);
  bridge.onToolResult = (r) => {
    const sc = (r.structuredContent ?? {}) as Partial<AppRef>;
    if (sc.namespaceId && sc.slug) resolveRef({ namespaceId: sc.namespaceId, slug: sc.slug });
  };
  void bridge.connect().then((h) => {
    theme(h.theme);
    bridge.autoResize();
  }).catch(() => {});
  return bridge;
}

startAppFrame();
