/**
 * The apps.papr.ai chat turn: a tool loop over the in-process Papr MCP server.
 *
 * The model is called through memory's AI proxy as the signed-in visitor (their credits, their
 * limits). Tools are the MCP server's model-visible tools; a tool that declares a card
 * (_meta.ui.resourceUri) also sends the card's HTML to the browser, which renders it with the
 * MCP Apps host bridge, exactly like Claude does.
 */
import type { Client } from "@modelcontextprotocol/client";

type Json = Record<string, unknown>;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; title?: string; args: Json }
  | { type: "tool_result"; id: string; name: string; isError: boolean; result: Json; card?: { uri: string; html: string; csp?: Json } }
  | { type: "error"; message: string }
  | { type: "done"; messages: ChatMessage[] };

export type Complete = (body: Json) => Promise<{ message: ChatMessage }>;

interface ToolInfo { name: string; title?: string; cardUri?: string }

export const MAX_STEPS = 8;
const MAX_TOOL_TEXT = 20_000;

export const WEB_CHAT_PROMPT =
  "You are Pen, Papr's assistant, in the Papr Work chat on the web (apps.papr.ai). Be direct and useful; use short markdown. " +
  "You act through Papr's tools below. When a tool shows a card (an app, the apps list, a build), the user already sees it inline: " +
  "don't repeat its contents, add a line of context at most. Confirm before anything that changes data, spends credits or runs jobs. " +
  "Work that needs the user's Mac (local files, their Chrome) can't run here: offer papr_continue_on_mac.";

const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Model-visible tools as OpenAI function tools. App-only tools (visibility ["app"]) stay for cards. */
export async function loadTools(client: Client): Promise<{ tools: Json[]; info: Map<string, ToolInfo> }> {
  const listed = await client.listTools();
  const tools: Json[] = [];
  const info = new Map<string, ToolInfo>();
  for (const t of listed.tools) {
    const ui = isObj(t._meta) && isObj(t._meta.ui) ? t._meta.ui : undefined;
    const vis = Array.isArray(ui?.visibility) ? (ui!.visibility as string[]) : undefined;
    if (vis && !vis.includes("model")) continue;
    const uri = typeof ui?.resourceUri === "string" ? ui.resourceUri : undefined;
    info.set(t.name, { name: t.name, title: t.title ?? t.annotations?.title, cardUri: uri });
    tools.push({
      type: "function",
      function: {
        name: t.name,
        description: (t.description ?? t.title ?? t.name).slice(0, 1_000),
        parameters: isObj(t.inputSchema) ? { ...t.inputSchema, type: "object" } : { type: "object", properties: {} },
      },
    });
  }
  return { tools, info };
}

/** What the model reads back from a tool: its text, else its structured content. */
export function toolText(r: Json): string {
  const parts = (Array.isArray(r.content) ? r.content : [])
    .map((b: Json) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean);
  let s = parts.join("\n\n");
  if (!s && r.structuredContent !== undefined) s = JSON.stringify(r.structuredContent);
  if (!s) s = r.isError ? "The tool failed." : "Done.";
  return s.length > MAX_TOOL_TEXT ? `${s.slice(0, MAX_TOOL_TEXT)}\n[truncated]` : s;
}

async function readCard(client: Client, uri: string): Promise<{ uri: string; html: string; csp?: Json } | undefined> {
  try {
    const r = await client.readResource({ uri });
    const c = r.contents?.[0] as Json | undefined;
    if (!c || typeof c.text !== "string") return undefined;
    const ui = isObj(c._meta) && isObj(c._meta.ui) ? c._meta.ui : undefined;
    return { uri, html: c.text, ...(isObj(ui?.csp) ? { csp: ui!.csp as Json } : {}) };
  } catch (err) {
    console.warn("[web-chat] card unavailable:", uri, (err as Error).message.slice(0, 160));
    return undefined;
  }
}

/**
 * One user turn. `history` is the prior conversation (no system message); returns it extended
 * in the final `done` event so the browser can send it back next turn.
 */
export async function runChatTurn(
  client: Client,
  complete: Complete,
  history: ChatMessage[],
  userText: string,
  emit: (e: ChatEvent) => void,
  opts: { model: string; signal?: AbortSignal },
): Promise<void> {
  const { tools, info } = await loadTools(client);
  const system = [WEB_CHAT_PROMPT, client.getInstructions()].filter(Boolean).join("\n\n");
  const convo: ChatMessage[] = [...history, { role: "user", content: userText }];
  for (let step = 0; step < MAX_STEPS; step++) {
    if (opts.signal?.aborted) return;
    const { message } = await complete({
      model: opts.model,
      messages: [{ role: "system", content: system }, ...convo],
      ...(tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
      max_completion_tokens: 4_000,
    });
    const calls = message.tool_calls ?? [];
    convo.push({ role: "assistant", content: message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
    if (message.content?.trim()) emit({ type: "text", text: message.content });
    if (!calls.length) break;
    for (const c of calls) {
      let args: Json = {};
      try { args = JSON.parse(c.function.arguments || "{}") as Json; } catch { /* the tool reports bad args */ }
      const meta = info.get(c.function.name);
      emit({ type: "tool", id: c.id, name: c.function.name, title: meta?.title, args });
      let result: Json;
      if (!meta) {
        result = { isError: true, content: [{ type: "text", text: `No tool named ${c.function.name}.` }] };
      } else {
        try {
          result = (await client.callTool({ name: c.function.name, arguments: args })) as Json;
        } catch (err) {
          result = { isError: true, content: [{ type: "text", text: (err as Error).message }] };
        }
      }
      const isError = result.isError === true;
      const card = meta?.cardUri && !isError ? await readCard(client, meta.cardUri) : undefined;
      emit({ type: "tool_result", id: c.id, name: c.function.name, isError, result, ...(card ? { card } : {}) });
      convo.push({ role: "tool", tool_call_id: c.id, content: toolText(result) });
    }
    if (step === MAX_STEPS - 1) emit({ type: "text", text: "I stopped after several steps. Tell me to keep going if you want more." });
  }
  emit({ type: "done", messages: convo });
}

/** memory's AI proxy, as the visitor (X-Session-Token): their credits and limits apply. */
export function memoryComplete(memoryBaseUrl: string, sessionToken: string, fetchImpl: typeof fetch = fetch): Complete {
  return async (body) => {
    const res = await fetchImpl(`${memoryBaseUrl.replace(/\/$/, "")}/v1/ai/openai/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Session-Token": sessionToken, "X-Client-Type": "papr_web_chat" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const j = (await res.json().catch(() => null)) as Json | null;
    if (!res.ok || !j) {
      const detail = isObj(j?.detail) ? (j!.detail as Json).message : j?.detail;
      if (res.status === 402 || res.status === 429) throw new Error(typeof detail === "string" ? detail : "You're out of Papr credits for now.");
      if (res.status === 401) throw new Error("Your Papr sign-in expired. Sign in again.");
      throw new Error(typeof detail === "string" ? detail : `The model call failed (HTTP ${res.status}).`);
    }
    const choice = (Array.isArray(j.choices) ? j.choices[0] : undefined) as Json | undefined;
    const message = (choice?.message ?? { role: "assistant", content: "" }) as ChatMessage;
    return { message };
  };
}
