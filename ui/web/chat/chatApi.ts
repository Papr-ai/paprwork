/** /chat-api calls (cloudAppChatRoutes.ts → memory agent-runs), with the visitor's cookie session. */
export interface Progress {
  say?: string;
  doing?: string;
  items?: Array<{ kind: string; label: string; detail?: string }>;
  plan?: Array<{ text: string; status?: string }> | null;
  helper?: { name?: string } | null;
  ask?: { question: string; options: string[]; recommended?: number } | null;
  app?: { title?: string; url?: string; published?: boolean; namespaceId?: string; slug?: string } | null;
}

export interface Run {
  runId: string;
  chatId: string;
  status: "running" | "needs_input" | "answered" | "done" | "failed";
  message?: string;
  error?: string | null;
  /** Same kinds as the desktop chip (usage-limit, credits, auth, rate-limit, provider-busy, ...). */
  errorKind?: string | null;
  /** The provider's own words, behind Details. */
  errorDetail?: string | null;
  progress?: Progress | null;
  startedAt?: string | null;
  /** Web chat: full Pen runs this turn handed work to (each drawn as a live build card). */
  handoffs?: string[] | null;
}

export interface Turn extends Omit<Run, "chatId"> { ask: string }
export interface ChatSummary { chatId: string; title: string; lastActivity?: string | null; status: string }

export class ChatError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function req<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/chat-api${path}`, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: body === undefined ? { accept: "application/json" } : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    window.location.assign(`/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
  }
  const j = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ChatError(j.error || `Chat failed (HTTP ${res.status})`, res.status);
  return j;
}

export const chatApi = {
  chats: () => req<ChatSummary[]>("/chats"),
  chat: (chatId: string) => req<Turn[]>(`/chats/${chatId}`),
  send: (text: string, chatId?: string, opts?: { model?: string; thinking?: boolean }) =>
    req<Run>("/send", { text, chatId, ...(opts ?? {}) }),
  stop: (runId: string) => req<Run>(`/runs/${runId}/stop`, {}),
  run: (runId: string) => req<Run>(`/runs/${runId}`),
  answer: (runId: string, answer: string) => req<Run>(`/runs/${runId}/answer`, { answer }),
};

export const isLive = (s: Run["status"]) => s === "running" || s === "answered";
