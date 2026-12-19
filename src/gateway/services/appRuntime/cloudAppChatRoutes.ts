/**
 * apps.papr.ai/chat API: Pen on the web, with the Papr MCP server's tools and cards.
 *
 *   POST /chat-api/turn      { history, text, model? } → NDJSON stream of ChatEvent (webChatAgent.ts)
 *   POST /chat-api/tool      { name, arguments }       → a card's tools/call (incl. app-only tools)
 *   POST /chat-api/resource  { uri }                   → a card's resources/read (nested app cards)
 *
 * Every call runs as the signed-in visitor (cookie session → McpCaller); nothing is shared
 * across users and no key reaches the browser.
 */
import express, { type Express, type Request } from "express";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import type { DiscoverSessionReader } from "./cloudAppDiscoverPage.js";
import type { McpCaller } from "../mcp/auth.js";
import { openInProcessMcp, type InProcessMcp } from "../mcp/inProcess.js";
import { memoryComplete, runChatTurn, type ChatEvent, type ChatMessage } from "../mcp/webChatAgent.js";

export const WEB_CHAT_DEFAULT_MODEL = "gpt-5.4-mini";
const MAX_HISTORY = 60;
const MODEL = /^[a-z0-9][a-z0-9.:-]{1,60}$/i;

type Row = Record<string, unknown>;
const isObj = (v: unknown): v is Row => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export interface ChatRouteDeps {
  open?: (caller: McpCaller) => Promise<InProcessMcp>;
  memoryBaseUrl?: string;
}

/** Keep only well-formed turns the browser sent back; drop anything that could smuggle a system prompt. */
export function cleanHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const m of raw.slice(-MAX_HISTORY)) {
    if (!isObj(m)) continue;
    const content = typeof m.content === "string" ? m.content.slice(0, 40_000) : null;
    if (m.role === "user" && content) out.push({ role: "user", content });
    else if (m.role === "assistant") {
      const calls = Array.isArray(m.tool_calls)
        ? m.tool_calls.filter((c): c is NonNullable<ChatMessage["tool_calls"]>[number] =>
            isObj(c) && typeof c.id === "string" && isObj(c.function) && typeof c.function.name === "string")
            .map((c) => ({ id: c.id, type: "function" as const, function: { name: c.function.name, arguments: String(c.function.arguments ?? "{}") } }))
        : [];
      if (content || calls.length) out.push({ role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (m.role === "tool" && typeof m.tool_call_id === "string") {
      out.push({ role: "tool", tool_call_id: m.tool_call_id, content: content ?? "" });
    }
  }
  // A tool message must follow the assistant message that called it: drop orphans at the start.
  while (out.length && out[0].role === "tool") out.shift();
  return out;
}

export function registerChatRoutes(app: Express, session: DiscoverSessionReader, deps: ChatRouteDeps = {}): void {
  const open = deps.open ?? ((caller: McpCaller) => openInProcessMcp(caller));
  const memoryBaseUrl = deps.memoryBaseUrl ?? getMemoryServerBaseUrl();
  const r = express.Router();
  r.use(express.json({ limit: "2mb" }));
  r.use((req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    const token = session.getSessionToken(req);
    const userId = session.getExternalUserId(req);
    if (!token || !userId) { res.status(401).json({ error: "Sign in to chat" }); return; }
    (req as Request & { caller: McpCaller }).caller = { sessionToken: token, userId, email: session.getSessionEmail(req), subject: `web:${userId}` };
    next();
  });
  const callerOf = (req: Request) => (req as Request & { caller: McpCaller }).caller;

  r.post("/turn", (req, res) => {
    const b = (req.body ?? {}) as Row;
    const text = typeof b.text === "string" ? b.text.trim().slice(0, 20_000) : "";
    if (!text) { res.status(400).json({ error: "Say something first" }); return; }
    const model = typeof b.model === "string" && MODEL.test(b.model) ? b.model : WEB_CHAT_DEFAULT_MODEL;
    const caller = callerOf(req);
    res.status(200).setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const emit = (e: ChatEvent) => { if (!res.writableEnded) res.write(`${JSON.stringify(e)}\n`); };
    void (async () => {
      let mcp: InProcessMcp | undefined;
      try {
        mcp = await open(caller);
        await runChatTurn(mcp.client, memoryComplete(memoryBaseUrl, caller.sessionToken), cleanHistory(b.history), text, emit, { model, signal: ac.signal });
      } catch (err) {
        console.warn("[web-chat] turn failed:", (err as Error).message.slice(0, 200));
        emit({ type: "error", message: (err as Error).message || "Something went wrong. Try again." });
      } finally {
        await mcp?.close();
        res.end();
      }
    })();
  });

  // A card's own calls (papr_api, papr_app_version, papr_card_html, …). Same server, same caller.
  r.post("/tool", (req, res) => {
    const b = (req.body ?? {}) as Row;
    if (typeof b.name !== "string" || !b.name) { res.status(400).json({ error: "name required" }); return; }
    void (async () => {
      const mcp = await open(callerOf(req));
      try {
        res.json(await mcp.client.callTool({ name: b.name as string, arguments: isObj(b.arguments) ? b.arguments : {} }));
      } finally { await mcp.close(); }
    })().catch((e: Error) => res.json({ isError: true, content: [{ type: "text", text: e.message }] }));
  });

  r.post("/resource", (req, res) => {
    const uri = typeof req.body?.uri === "string" ? (req.body.uri as string) : "";
    if (!uri.startsWith("ui://")) { res.status(400).json({ error: "ui:// resource required" }); return; }
    void (async () => {
      const mcp = await open(callerOf(req));
      try { res.json(await mcp.client.readResource({ uri })); } finally { await mcp.close(); }
    })().catch((e: Error) => res.status(404).json({ error: e.message }));
  });

  app.use("/chat-api", r);
}
