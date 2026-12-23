/**
 * apps.papr.ai/chat API: the real Pen, in the cloud. Same engine as Pen SMS, the Claude connector
 * and the /build page (memory's services.agent_runs → cloud agent gateway); this file only relays
 * the visitor's session to memory. No model calls and no tools run here.
 *
 *   GET  /chat-api/chats                 my web chats, newest first      → GET  /v1/cloud/agent-chats?source=web
 *   GET  /chat-api/chats/:chatId         that chat's turns, oldest first → GET  /v1/cloud/agent-chats/{chatId}
 *   POST /chat-api/send {text, chatId?}  start Pen's turn                → POST /v1/cloud/agent-runs (source=web)
 *   GET  /chat-api/runs/:runId           a turn's progress / answer      → GET  /v1/cloud/agent-runs/{runId}
 *   POST /chat-api/runs/:runId/answer    answer Pen's question           → POST /v1/cloud/agent-runs/{runId}/answer
 *   POST /chat-api/runs/:runId/stop      stop the turn + its Pen tasks   → POST /v1/cloud/agent-runs/{runId}/stop
 *   GET  /chat-api/runs/:runId/events    live SSE (reply text, progress)  → GET  /v1/cloud/agent-runs/{runId}/events
 *   GET  /chat-api/build-card            the papr_build_app card HTML (same file Claude renders)
 *   POST /chat-api/card-tool             the card's own calls: papr_card_html, papr_api, papr_app_version
 *
 * The run lives in memory, not in this request: closing the tab doesn't stop Pen, and reopening the
 * chat picks the turn back up.
 */
import express, { type Express, type Request, type Response } from "express";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";
import type { DiscoverSessionReader } from "./cloudAppDiscoverPage.js";
import { renderBuildCardHtml } from "../mcp/buildCard.js";
import { dispatchAppFile, dispatchTunnel, fetchPublishedCard, TunnelError, type TunnelMethod } from "../mcp/apiTunnel.js";
import { appVersion } from "../mcp/appVersion.js";
import type { McpCaller } from "../mcp/auth.js";

const RUN_ID = /^[a-f0-9]{32}$/;
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{1,59}$/;
const CHAT_ID = /^web-[A-Za-z0-9_-]{1,76}$/;
const MAX_PROMPT = 8000;

type Fetch = (url: string, init: RequestInit, timeoutMs: number) => Promise<globalThis.Response>;

export interface ChatRouteDeps {
  fetch?: Fetch;
  memoryBaseUrl?: string;
  /** The host's own port: card data goes through the app routes as the visitor (loopback). */
  port?: number;
  cardTool?: (caller: McpCaller, name: string, args: Record<string, unknown>) => Promise<unknown>;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Same-origin check for writes. Browsers send Sec-Fetch-Site on every request; older ones send
 * Origin on cross-site POSTs, which must match the host the visitor is on. No header at all means
 * not a browser (curl, a server), which can't ride the visitor's cookie anyway.
 */
export function sameSite(req: Request): boolean {
  const site = req.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = req.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === (req.get("x-forwarded-host")?.split(",")[0].trim() || req.get("host")); }
  catch { return false; }
}
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The calls a build card makes (the same app-only tools it calls in Claude). */
export async function runCardTool(port: number, caller: McpCaller, name: string, a: Record<string, unknown>): Promise<unknown> {
  const ref = { namespaceId: str(a.namespaceId), slug: str(a.slug) };
  if (!SLUG.test(ref.namespaceId) || !SLUG.test(ref.slug)) throw new TunnelError("Invalid app reference");
  if (name === "papr_card_html") {
    const html = await fetchPublishedCard(port, caller, ref, str(a.view));
    return html === null
      ? { isError: true, content: [{ type: "text", text: "No card published for that view." }] }
      : { content: [{ type: "text", text: "card" }], structuredContent: { html } };
  }
  if (name === "papr_app_version") {
    const version = await appVersion(ref);
    return { content: [{ type: "text", text: String(version) }], structuredContent: { version } };
  }
  if (name === "papr_api") {
    const path = str(a.path), method = (a.method === "POST" ? "POST" : "GET") as TunnelMethod;
    const isFile = !path.startsWith("/");
    if (isFile && (method !== "GET" || a.body !== undefined)) throw new TunnelError("App files are read-only");
    const out = isFile ? await dispatchAppFile(port, caller, { ...ref, path }) : await dispatchTunnel(port, caller, { ...ref, method, path, body: a.body });
    const contentType = "contentType" in out ? out.contentType : undefined;
    return { isError: out.status >= 400, content: [{ type: "text", text: `HTTP ${out.status}` }], structuredContent: { status: out.status, body: out.body, ...(contentType ? { contentType } : {}) } };
  }
  throw new TunnelError("Not available here");
}

export function registerChatRoutes(app: Express, session: DiscoverSessionReader, deps: ChatRouteDeps = {}): void {
  const call = deps.fetch ?? runtimeFetch;
  const base = () => deps.memoryBaseUrl ?? getMemoryServerBaseUrl();
  const r = express.Router();
  r.use(express.json({ limit: "64kb" }));
  r.use((req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    // Writes only from this site's own pages: another site can't send Pen messages, stop runs or
    // call card tools with the visitor's cookie (CSRF). Pen SMS and the Claude connector (/mcp)
    // don't come through /chat-api, so they are unaffected.
    if (req.method !== "GET" && req.method !== "HEAD" && !sameSite(req)) { res.status(403).json({ error: "Not allowed from another site" }); return; }
    if (!session.getSessionToken(req)) { res.status(401).json({ error: "Sign in to chat" }); return; }
    next();
  });

  /** Relay to memory as the visitor; pass memory's status through, never its internals. */
  const relay = async (req: Request, res: Response, path: string, init: RequestInit = {}) => {
    try {
      const m = await call(`${base()}${path}`, {
        ...init,
        headers: { accept: "application/json", "content-type": "application/json", "X-Session-Token": session.getSessionToken(req) as string },
      }, 20_000);
      const body = (await m.json().catch(() => ({}))) as Record<string, unknown> | unknown[];
      if (m.ok) { res.json(body); return; }
      const detail = !Array.isArray(body) && body.detail && typeof body.detail === "object" ? (body.detail as Record<string, unknown>) : {};
      const status = m.status === 401 || m.status === 404 || m.status === 409 || m.status === 422 || m.status === 429 ? m.status : 502;
            const shown = status !== 502 && typeof detail.message === "string" ? detail.message.slice(0, 300) : undefined;
      res.status(status).json({ error: shown ?? (status === 502 ? "Couldn't reach Pen. Try again." : "That didn't work.") });
    } catch (err) {
      console.warn("[web-chat]", path.split("?")[0], (err as Error).message.slice(0, 200));
      res.status(502).json({ error: "Couldn't reach Pen. Try again." });
    }
  };

  r.get("/chats", (req, res) => void relay(req, res, "/v1/cloud/agent-chats?source=web"));

  r.get("/chats/:chatId", (req, res) => {
    const id = String(req.params.chatId);
    if (!CHAT_ID.test(id)) { res.status(404).json({ error: "No such chat" }); return; }
    void relay(req, res, `/v1/cloud/agent-chats/${id}`);
  });

  r.post("/send", (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    const chatId = typeof req.body?.chatId === "string" && CHAT_ID.test(req.body.chatId) ? req.body.chatId : undefined;
    if (!text) { res.status(400).json({ error: "Say something first" }); return; }
    if (text.length > MAX_PROMPT) { res.status(400).json({ error: `Keep it under ${MAX_PROMPT} characters` }); return; }
    // The model picked in the composer (memory checks it against its list) and whether to show thinking.
    const model = typeof req.body?.model === "string" && MODEL_ID.test(req.body.model) ? req.body.model : undefined;
    const thinking = req.body?.thinking !== false;
    void relay(req, res, "/v1/cloud/agent-runs", {
      method: "POST",
      body: JSON.stringify({ prompt: text, source: "web", thinking, ...(chatId ? { chatId } : {}), ...(model ? { model } : {}) }),
    });
  });

  r.post("/runs/:runId/stop", (req, res) => {
    const id = String(req.params.runId);
    if (!RUN_ID.test(id)) { res.status(404).json({ error: "No such turn" }); return; }
    void relay(req, res, `/v1/cloud/agent-runs/${id}/stop`, { method: "POST", body: "{}" });
  });

  r.get("/runs/:runId", (req, res) => {
    const id = String(req.params.runId);
    if (!RUN_ID.test(id)) { res.status(404).json({ error: "No such turn" }); return; }
    void relay(req, res, `/v1/cloud/agent-runs/${id}`);
  });

  r.post("/runs/:runId/answer", (req, res) => {
    const id = String(req.params.runId);
    const answer = typeof req.body?.answer === "string" ? req.body.answer.trim().slice(0, 500) : "";
    if (!RUN_ID.test(id) || !answer) { res.status(400).json({ error: "Pick an answer first" }); return; }
    void relay(req, res, `/v1/cloud/agent-runs/${id}/answer`, { method: "POST", body: JSON.stringify({ answer }) });
  });

  // Live events: memory's SSE, piped through as-is with the visitor's session. No polling.
  r.get("/runs/:runId/events", async (req, res) => {
    const id = String(req.params.runId);
    if (!RUN_ID.test(id)) { res.status(404).json({ error: "No such turn" }); return; }
    const ac = new AbortController();
    req.on("close", () => ac.abort());
    try {
      const m = await fetch(`${base()}/v1/cloud/agent-runs/${id}/events`, {
        headers: { accept: "text/event-stream", "X-Session-Token": session.getSessionToken(req) as string }, signal: ac.signal,
      });
      if (!m.ok || !m.body) { res.status(m.status === 404 ? 404 : 502).json({ error: m.status === 404 ? "No such turn" : "Couldn't reach Pen." }); return; }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no", connection: "keep-alive" });
      res.flushHeaders?.();
      const reader = m.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) res.status(502).json({ error: "Couldn't reach Pen." });
      else res.end();
      if (!ac.signal.aborted) console.warn("[web-chat] events", (err as Error).message.slice(0, 200));
    }
  });

  r.get("/build-card", (_req, res) => { res.type("text/html").send(renderBuildCardHtml()); });

  const port = deps.port ?? Number(process.env.PORT ?? process.env.CLOUD_APP_HOST_PORT ?? 8787);
  const cardTool = deps.cardTool ?? ((c, n, a) => runCardTool(port, c, n, a));
  r.post("/card-tool", async (req, res) => {
    const token = session.getSessionToken(req) as string;
    const userId = session.getExternalUserId(req) ?? "";
    const caller: McpCaller = { sessionToken: token, userId, email: session.getSessionEmail(req), subject: `web:${userId}` };
    const name = str(req.body?.name);
    const args = req.body?.arguments && typeof req.body.arguments === "object" ? (req.body.arguments as Record<string, unknown>) : {};
    try { res.json(await cardTool(caller, name, args)); }
    catch (err) {
      const message = err instanceof TunnelError ? err.message : "That didn't work.";
      res.json({ isError: true, content: [{ type: "text", text: message }], structuredContent: { status: err instanceof TunnelError ? err.status : 502, body: { error: message } } });
    }
  });

  app.use("/chat-api", r);
}
