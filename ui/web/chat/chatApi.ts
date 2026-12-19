/** /chat-api calls (cloudAppChatRoutes.ts), with the visitor's cookie session. */
export type Json = Record<string, unknown>;

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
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

async function post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`/chat-api${path}`, {
    method: "POST", credentials: "same-origin", signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (res.status === 401) window.location.assign(`/auth/login?returnTo=${encodeURIComponent("/chat")}`);
  return res;
}

/** Read the NDJSON stream line by line. */
export async function streamTurn(history: ChatMessage[], text: string, onEvent: (e: ChatEvent) => void, signal?: AbortSignal): Promise<void> {
  const res = await post("/turn", { history, text }, signal);
  if (!res.ok || !res.body) {
    const j = (await res.json().catch(() => ({}))) as Json;
    onEvent({ type: "error", message: typeof j.error === "string" ? j.error : `Chat failed (HTTP ${res.status})` });
    return;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) { try { onEvent(JSON.parse(line) as ChatEvent); } catch { /* skip a torn line */ } }
    }
  }
}

export const chatApi = {
  tool: async (name: string, args: Json): Promise<Json> => (await post("/tool", { name, arguments: args })).json() as Promise<Json>,
  resource: async (uri: string): Promise<Json> => {
    const res = await post("/resource", { uri });
    if (!res.ok) throw new Error("Card not available");
    return res.json() as Promise<Json>;
  },
};
