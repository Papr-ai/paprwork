/**
 * Makes an unchanged Papr app run inside a Claude card.
 *
 * On apps.papr.ai an app calls fetch('/api/db/query'), fetch('/api/app/backend/x'),
 * new EventSource('/api/jobs/events'). Inside Claude there is no Papr origin, so this
 * module reroutes exactly those calls through the hidden `papr_api` MCP tool:
 *
 *   fetch('/api/…')                 → tools/call papr_api {namespaceId, slug, method, path, body}
 *   EventSource('/api/jobs/events') → polls /api/jobs/status/:id via papr_api, emits
 *                                     the same "jobs:status-changed" events
 *
 * Everything else (CDN fetches, data: URLs) goes to the real fetch untouched.
 */

import type { ToolResult } from "./papr-mcp-bridge.ts";

export interface AppRef {
  namespaceId: string;
  slug: string;
}

export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

export interface McpTransportOptions {
  callTool: CallTool;
  /** May be a promise: cards install the transport before the tool result names the app. */
  ref: AppRef | Promise<AppRef>;
  win?: typeof globalThis;
  /** Job status poll interval for the EventSource shim. */
  pollMs?: number;
  /** Expand view: also load the app's own relative files (content/x.html, assets/y.svg) through papr_api. */
  appFiles?: boolean;
}

export const PAPR_API_TOOL = "papr_api";

/** Returns "/api/…?q" for app API URLs, else null. */
export function apiPathOf(input: string, base = "http://card.invalid/"): string | null {
  // Root-relative "/api/…" is always the app's API. Checked first because Claude renders
  // cards in about:srcdoc / blob: frames, where new URL(path, location.href) throws — the
  // call then fell through to the real fetch and hit Claude's sandbox host ("Not Found").
  if (input.startsWith("/api/")) return input.split("#", 1)[0];
  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
  } catch {
    // Opaque card origin: only root-relative paths (handled above) can be app API calls.
    return null;
  }
  let url: URL;
  try {
    url = new URL(input, baseUrl);
  } catch {
    return null;
  }
  const sameOrigin = url.origin !== "null" && url.origin === baseUrl.origin;
  if (!sameOrigin || !url.pathname.startsWith("/api/")) return null;
  return url.pathname + url.search;
}

/** "content/x.html" for app-relative file URLs ("./content/x.html", "content/x.html"), else null. */
export function appFilePathOf(input: string): string | null {
  if (!input || input.startsWith("/") || input.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(input)) return null;
  const clean = input.replace(/^(\.\/)+/, "");
  return clean && !clean.startsWith("../") ? clean : null;
}

function parseBody(body: unknown): unknown {
  if (body === undefined || body === null) return undefined;
  if (typeof body !== "string") throw new TypeError("Papr cards send JSON bodies only");
  try {
    return JSON.parse(body);
  } catch {
    throw new TypeError("Papr cards send JSON bodies only");
  }
}

export async function tunnelRequest(
  callTool: CallTool,
  refOrPromise: AppRef | Promise<AppRef>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown; contentType?: string }> {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "POST") throw new TypeError(`${m} is not available in Papr cards`);
  const ref = await refOrPromise;
  const r = await callTool(PAPR_API_TOOL, { namespaceId: ref.namespaceId, slug: ref.slug, method: m, path, ...(body === undefined ? {} : { body }) });
  const sc = r.structuredContent as { status?: number; body?: unknown; contentType?: string } | undefined;
  if (sc && typeof sc.status === "number") return { status: sc.status, body: sc.body, contentType: sc.contentType };
  // Tool-level failure with no HTTP shape (e.g. validation): surface as 502.
  return { status: 502, body: { error: r.content?.[0]?.text ?? "Papr request failed" } };
}

export function createTunnelFetch(opts: McpTransportOptions, realFetch: typeof fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = apiPathOf(href, opts.win?.location?.href);
    if (!path) {
      const file = opts.appFiles ? appFilePathOf(href) : null;
      if (!file) return realFetch(input, init);
      const out = await tunnelRequest(opts.callTool, opts.ref, "GET", file);
      const ok = out.status < 400 && typeof out.body === "string";
      return new Response(ok ? (out.body as string) : JSON.stringify(out.body ?? null), {
        status: out.status,
        headers: { "content-type": ok ? out.contentType ?? "text/plain" : "application/json" },
      });
    }
    const method = init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
    const body = parseBody(init?.body);
    const out = await tunnelRequest(opts.callTool, opts.ref, method, path, body);
    if (method.toUpperCase() === "POST" && path.split("?")[0] === "/api/jobs/run" && out.status < 300) {
      const id = (body as { jobId?: unknown })?.jobId;
      if (typeof id === "string") pools.get(opts)?.get(id)?.wake();
    }
    const text = typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? null);
    return new Response(text, {
      status: out.status,
      headers: { "content-type": typeof out.body === "string" ? "text/plain" : "application/json" },
    });
  };
}

type Listener = (ev: MessageEvent) => void;

// Per-installation scope: a job ID alone must never join different apps or users.
const pools = new WeakMap<McpTransportOptions, Map<string, JobWatch>>();
const done = new Set(["completed", "failed", "cancelled", "canceled", "succeeded", "success", "error", "stopped", "idle"]);
class JobWatch {
  subscribers = new Set<PollingJobEvents>();
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private generation = 0;
  private last?: string;
  private attempts = 0;
  private stopped = false;
  constructor(private opts: McpTransportOptions, private id: string) {}

  private visible = () => {
    clearTimeout(this.timer);
    if (!this.opts.win?.document?.hidden) void this.tick();
  };
  add(sub: PollingJobEvents): void {
    this.subscribers.add(sub);
    this.opts.win?.document?.addEventListener?.("visibilitychange", this.visible);
    if (this.subscribers.size === 1) void this.tick();
  }
  remove(sub: PollingJobEvents): void {
    this.subscribers.delete(sub);
    if (this.subscribers.size) return;
    this.generation++;
    this.opts.win?.document?.removeEventListener?.("visibilitychange", this.visible);
    clearTimeout(this.timer);
    pools.get(this.opts)?.delete(this.id);
  }
  wake(): void {
    this.generation++;
    this.last = "running";
    this.attempts = 0;
    this.stopped = false;
    this.schedule();
  }
  private schedule(): void {
    clearTimeout(this.timer);
    if (this.stopped || !this.subscribers.size || this.opts.win?.document?.hidden) return;
    const initial = Math.max(1000, this.opts.pollMs ?? 3000);
    this.timer = setTimeout(() => void this.tick(), Math.min(60000, initial * 2 ** Math.min(this.attempts, 5)));
  }
  tick(): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped || !this.subscribers.size || this.opts.win?.document?.hidden) return Promise.resolve();
    clearTimeout(this.timer);
    const generation = this.generation;
    this.running = this.read(generation).finally(() => { this.running = undefined; this.schedule(); });
    return this.running;
  }
  private async read(generation: number): Promise<void> {
    this.attempts++;
    try {
      const r = await tunnelRequest(this.opts.callTool, this.opts.ref, "GET", `/api/jobs/status/${encodeURIComponent(this.id)}`);
      if (this.generation !== generation) return;
      if ([401, 403, 404, 410].includes(r.status)) this.stopped = true;
      if (r.status >= 400 || !r.body || typeof r.body !== "object") return;
      const job = r.body as Record<string, unknown>;
      if (typeof job.status !== "string") return;
      const before = this.last;
      this.last = job.status;
      this.stopped = done.has(job.status);
      if (before === job.status) return;
      this.attempts = 0;
      if (before !== undefined) for (const sub of this.subscribers) sub.emit(this.id, job);
    } catch { /* retry transient failures with backoff */ }
  }
}

/** EventSource shim. One in-flight request and one timer per job per transport. */
export class PollingJobEvents {
  readyState = 1;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Set<Listener>>();
  private watches = new Map<string, JobWatch>();
  constructor(readonly url: string, opts: McpTransportOptions) {
    let pool = pools.get(opts);
    if (!pool) pools.set(opts, pool = new Map());
    const ids = new URL(url, "http://card.invalid/").searchParams.get("jobIds")?.split(",") ?? [];
    for (const id of new Set(ids)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
      const watch = pool.get(id) ?? new JobWatch(opts, id);
      pool.set(id, watch);
      this.watches.set(id, watch);
      watch.add(this);
    }
  }
  addEventListener(type: string, fn: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void { this.listeners.get(type)?.delete(fn); }
  close(): void {
    this.readyState = 2;
    for (const watch of this.watches.values()) watch.remove(this);
    this.watches.clear();
    this.listeners.clear();
  }
  async poll(ids: string[]): Promise<void> {
    await Promise.all(ids.map(id => this.watches.get(id)?.tick()));
  }
  emit(jobId: string, job: Record<string, unknown>): void {
    const type = "jobs:status-changed";
    const data = JSON.stringify({ jobId, status: job.status, name: job.name, lastRunAt: job.lastRunAt });
    for (const fn of this.listeners.get(type) ?? []) {
      try { fn(new MessageEvent(type, { data })); } catch { /* independent listeners */ }
    }
  }
}

/**
 * Expand view: <img src="./assets/logo.svg"> has nowhere to load from in Claude's sandbox.
 * Load each app-relative SVG through papr_api and show it from a data: URL (images can't run script).
 */
export function swapAppImages(win: typeof globalThis, opts: McpTransportOptions): () => void {
  const doc = (win as unknown as Window).document;
  if (!doc) return () => {};
  const cache = new Map<string, Promise<string | null>>();
  const load = (file: string): Promise<string | null> => {
    if (!cache.has(file)) {
      cache.set(file, tunnelRequest(opts.callTool, opts.ref, "GET", file).then(
        (r) => (r.status < 400 && typeof r.body === "string" ? "data:image/svg+xml;charset=utf-8," + encodeURIComponent(r.body) : null),
        () => null,
      ));
    }
    return cache.get(file)!;
  };
  const fix = (img: Element): void => {
    const src = img.getAttribute("src") ?? "";
    const file = appFilePathOf(src);
    if (!file || !/\.svg$/i.test(file.split(/[?#]/)[0])) return;
    void load(file.split(/[?#]/)[0]).then((url) => {
      if (url && img.getAttribute("src") === src) img.setAttribute("src", url);
    });
  };
  const scan = (root: ParentNode): void => root.querySelectorAll?.("img[src]").forEach(fix);
  const MO = (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  const mo = MO
    ? new MO((records) => {
        for (const r of records) {
          if (r.type === "attributes" && r.target instanceof win.Element) fix(r.target as Element);
          r.addedNodes.forEach((n) => {
            if ((n as Element).tagName === "IMG") fix(n as Element);
            else scan(n as ParentNode);
          });
        }
      })
    : null;
  const start = (): void => {
    scan(doc);
    mo?.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
  };
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
  return () => mo?.disconnect();
}

/**
 * Patch fetch + EventSource on `win`. Idempotent per window. Returns an uninstaller.
 * Must run before app code so module-level fetches are covered.
 */
export function installMcpTransport(opts: McpTransportOptions): () => void {
  const win = (opts.win ?? globalThis) as typeof globalThis & { __paprMcpTransport?: boolean };
  if (win.__paprMcpTransport) return () => {};
  const realFetch = win.fetch.bind(win);
  const RealEventSource = win.EventSource;
  opts = { ...opts, win };
  win.fetch = createTunnelFetch(opts, realFetch);
  const Shim = function (this: unknown, url: string | URL, init?: EventSourceInit) {
    const href = String(url);
    const path = apiPathOf(href, win.location?.href);
    if (path?.startsWith("/api/jobs/events")) return new PollingJobEvents(path, opts);
    if (!RealEventSource) throw new Error("EventSource unavailable");
    return new RealEventSource(url, init);
  } as unknown as typeof EventSource;
  win.EventSource = Shim;
  win.__paprMcpTransport = true;
  const stopImages = opts.appFiles ? swapAppImages(win, opts) : () => {};
  return () => {
    for (const watch of pools.get(opts)?.values() ?? []) {
      for (const sub of watch.subscribers) sub.close();
    }
    stopImages();
    win.fetch = realFetch;
    win.EventSource = RealEventSource;
    win.__paprMcpTransport = false;
  };
}
