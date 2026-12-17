/**
 * Runs a whole published Papr app inside Claude/ChatGPT (the "Expand" view).
 *
 * Bundled FIRST into dist/cards/app.html (cardBuild.buildFullAppCard), before the app's own
 * code, so by the time the app runs:
 *   - fetch('/api/…') and EventSource('/api/jobs/events') go through papr_api as the user
 *     (papr-mcp-transport), exactly like on apps.papr.ai
 *   - the app's own files (fetch('./content/x.html'), <img src="./assets/logo.svg">) load through
 *     papr_api too, with the same access check as apps.papr.ai
 *   - localStorage/sessionStorage work even in an opaque sandboxed frame (in-memory fallback)
 *   - the frame reports its height and follows the host's light/dark theme
 *   - a small Refresh button reloads the app with fresh data (hosts have no reload control)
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

const REF_KEY = "papr-app-ref:";

/** window.name survives a reload of the same frame; storage may be in-memory only. */
export function savedRef(win: typeof globalThis): AppRef | null {
  const name = String((win as unknown as Window).name ?? "");
  if (!name.startsWith(REF_KEY)) return null;
  try {
    const r = JSON.parse(name.slice(REF_KEY.length)) as AppRef;
    return r.namespaceId && r.slug ? r : null;
  } catch {
    return null;
  }
}

/** Floating Refresh control: reloads the frame; the app reads fresh data on load. */
export function addRefreshButton(win: typeof globalThis): HTMLButtonElement | null {
  const doc = (win as unknown as Window).document;
  if (!doc?.body || doc.getElementById("papr-refresh")) return null;
  const b = doc.createElement("button");
  b.id = "papr-refresh";
  b.type = "button";
  b.title = "Refresh";
  b.setAttribute("aria-label", "Refresh");
  b.textContent = "\u21BB";
  b.style.cssText =
    "position:fixed;top:8px;right:8px;z-index:2147483647;width:28px;height:28px;border-radius:14px;" +
    "border:1px solid rgba(127,127,127,.35);background:rgba(127,127,127,.12);color:inherit;" +
    "font:16px/1 system-ui,sans-serif;cursor:pointer;opacity:.7;backdrop-filter:blur(8px)";
  b.onmouseenter = () => (b.style.opacity = "1");
  b.onmouseleave = () => (b.style.opacity = ".7");
  b.onclick = () => (win as unknown as Window).location.reload();
  doc.body.appendChild(b);
  return b;
}

export function startAppFrame(win: typeof globalThis = globalThis): McpHostBridge {
  ensureStorage(win);
  const bridge = new McpHostBridge(windowPort(win as unknown as Window), { name: "papr-app", version: "1.0.0" });
  let resolveRef!: (r: AppRef) => void;
  const ref = new Promise<AppRef>((r) => (resolveRef = r));
  // After a Refresh the host won't resend the tool result: reuse the app we were showing.
  const cached = savedRef(win);
  if (cached) resolveRef(cached);
  installMcpTransport({ callTool: (name, args) => bridge.callTool(name, args), ref, win, appFiles: true });
  const theme = (t?: string): void => {
    const root = (win as unknown as Window).document?.documentElement;
    if (root) root.dataset.theme = t === "dark" ? "dark" : "light";
  };
  bridge.onHostContext = (h) => theme(h.theme);
  bridge.onToolResult = (r) => {
    const sc = (r.structuredContent ?? {}) as Partial<AppRef>;
    if (sc.namespaceId && sc.slug) {
      const r = { namespaceId: sc.namespaceId, slug: sc.slug };
      resolveRef(r);
      try {
        (win as unknown as Window).name = REF_KEY + JSON.stringify(r);
      } catch {
        /* read-only name: Refresh then waits for the host */
      }
    }
  };

  void bridge.connect().then((h) => {
    theme(h.theme);
    // Inside the Papr card the card shows Refresh next to "Back to card"; only add ours elsewhere.
    if (bridge.hostInfo?.name !== "papr") addRefreshButton(win);
    bridge.autoResize();
  }).catch(() => {});
  return bridge;
}

startAppFrame();
