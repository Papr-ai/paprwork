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
 *
 * The run lives in memory, not in this request: closing the tab doesn't stop Pen, and reopening the
 * chat picks the turn back up.
 */
import express, { type Express, type Request, type Response } from "express";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";
import type { DiscoverSessionReader } from "./cloudAppDiscoverPage.js";

const RUN_ID = /^[a-f0-9]{32}$/;
const CHAT_ID = /^web-[A-Za-z0-9_-]{1,76}$/;
const MAX_PROMPT = 8000;

type Fetch = (url: string, init: RequestInit, timeoutMs: number) => Promise<globalThis.Response>;

export function registerChatRoutes(app: Express, session: DiscoverSessionReader, deps: { fetch?: Fetch; memoryBaseUrl?: string } = {}): void {
  const call = deps.fetch ?? runtimeFetch;
  const base = () => deps.memoryBaseUrl ?? getMemoryServerBaseUrl();
  const r = express.Router();
  r.use(express.json({ limit: "64kb" }));
  r.use((req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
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
    void relay(req, res, "/v1/cloud/agent-runs", { method: "POST", body: JSON.stringify({ prompt: text, source: "web", ...(chatId ? { chatId } : {}) }) });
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

  app.use("/chat-api", r);
}
