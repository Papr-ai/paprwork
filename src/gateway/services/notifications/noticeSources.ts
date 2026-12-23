/**
 * Where today's signals raise and clear notices. Each sender owns its keys:
 *   chat.done:{chatId}       FYI event when a reply finishes; seeing the chat clears it.
 *   job.permission:{jobId}   Priority condition while a job waits for a key or schedule OK.
 *   key.request:{chatId}:{name} Priority condition while Pen waits for a key you haven't added.
 *   credits.ask:{chatId}     Priority condition while a chat waits on "use Papr credits?" and you're elsewhere.
 * Everything here is best-effort: a notice failing must never break the turn or the job.
 */
import type { JobRecord } from "../jobs/types.js";
import { tryNotify, tryResolve, tryResolveGroup, getNoticeService } from "./NoticeService.js";

const pen = { type: "agent" as const, id: "pen", name: "Pen" };

/** A chat's name for a notice. Untitled chats (empty, or the title is just an id) read "Chat", never an id. */
export function chatName(title: string | undefined | null, chatId: string): string {
  const t = title?.trim() ?? "";
  const idLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return !t || t === chatId || idLike.test(t) ? "Chat" : t;
}

async function chatTitle(chatId: string): Promise<string> {
  try {
    const { getStorageManager } = await import("../StorageManager.js");
    const chat = await getStorageManager().getChat(chatId);
    return chatName(chat?.title, chatId);
  } catch {
    return "Chat";
  }
}

/** A reply finished. Skipped automatically when you're looking at that chat (NoticeService). */
export async function noticeChatDone(chatId: string): Promise<void> {
  // Only chats you see in the tab bar: job runs and delegation mini-chats report elsewhere.
  if (!chatId || /^(temp-|job:|delegation:)/.test(chatId)) return;
  const name = await chatTitle(chatId);
  tryNotify({
    key: `chat.done:${chatId}`, kind: "chat.done", type: "event", level: "fyi",
    title: `Reply ready in ${name}`, source: pen, owner: { kind: "chat", id: chatId, name },
    actions: [{ label: "Open", intent: "open" }],
  });
}

/** The chat is gone: nothing about it should keep a dot. */
export function noticeChatDeleted(chatId: string): void {
  try {
    const svc = getNoticeService();
    for (const n of svc.listOpen()) if (n.owner.kind === "chat" && n.owner.id === chatId) svc.resolve(n.key);
  } catch (e) {
    console.warn("[noticeSources] chat cleanup failed:", e);
  }
}

/** Mirrors job status: waiting_permission raises, anything else clears. */
export function syncJobPermissionNotice(job: Pick<JobRecord, "id" | "name" | "status" | "reportChatId"
  | "waitingPermissionKeys" | "waitingScheduleRisk">): void {
  const key = `job.permission:${job.id}`;
  const keys = job.waitingPermissionKeys ?? [];
  if (job.status !== "waiting_permission" || (!keys.length && !job.waitingScheduleRisk)) {
    tryResolve(key);
    return;
  }
  const what = keys.length ? `is waiting for ${keyListPhrase(keys)}` : "is waiting for you to approve its schedule";
  const owner = job.reportChatId
    ? { kind: "chat" as const, id: job.reportChatId, name: job.name }
    : { kind: "app" as const, id: `job:${job.id}`, name: job.name };
  tryNotify({
    key, kind: "job.permission", type: "condition", level: "priority",
    title: `${job.name} ${what}`,
    body: keys.length ? `The job is paused until you add ${keys.length === 1 ? "it" : "them"}. Key names: ${keys.join(", ")}` : "The job is paused until you answer.",
    source: { type: "job", id: job.id, name: job.name }, owner,
    actions: [{ label: "Review", intent: "open" }],
  });
}

const KEY_SUFFIX_WORDS = new Set(["API", "KEY", "KEYS", "TOKEN", "SECRET", "CLIENT", "ID", "ACCESS", "MANAGEMENT", "PAT", "AUTH"]);

/** "QDRANT_CLOUD_MANAGEMENT_KEY" -> "Qdrant Cloud". Falls back to the raw name when nothing is left. */
export function keyServiceName(name: string): string {
  const words = name.split("_").filter(Boolean);
  while (words.length > 1 && KEY_SUFFIX_WORDS.has(words[words.length - 1].toUpperCase())) words.pop();
  if (!words.length || KEY_SUFFIX_WORDS.has(words[0].toUpperCase())) return name;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}

/** Says who is waiting and on what, in words: "Pen is waiting for your Qdrant Cloud key". */
export function keyRequestTitle(name: string): string {
  const service = keyServiceName(name);
  return service === name ? `Pen is waiting for a key (${name})` : `Pen is waiting for your ${service} key`;
}

/** What it's for, then the exact key name so it can be matched in Settings. */
export function keyRequestBody(name: string, description?: string): string {
  const why = description?.trim();
  return why ? `${why}\nKey name: ${name}` : `Add it so Pen can continue. Key name: ${name}`;
}

/** ["QDRANT_API_KEY"] -> "your Qdrant key"; two services -> "your Qdrant and Github keys"; more -> "3 keys". */
export function keyListPhrase(names: string[]): string {
  const services = [...new Set(names.map(keyServiceName))];
  if (services.some((s) => names.includes(s))) return names.length === 1 ? `a key (${names[0]})` : `${names.length} keys`;
  if (services.length === 1) return `your ${services[0]} key${names.length > 1 ? "s" : ""}`;
  if (services.length === 2) return `your ${services[0]} and ${services[1]} keys`;
  return `${names.length} keys`;
}

/** Pen asked for a key in a chat (request_key tool). */
export async function noticeKeyRequested(chatId: string | null, name: string, description?: string): Promise<void> {
  if (!chatId) return;
  const title = await chatTitle(chatId);
  tryNotify({
    key: `key.request:${chatId}:${name}`, kind: "key.request", type: "condition", level: "priority",
    title: keyRequestTitle(name), body: keyRequestBody(name, description),
    source: pen, owner: { kind: "chat", id: chatId, name: title }, resolveGroup: `key:${name}`,
    actions: [{ label: "Add key", intent: "open" }],
  });
}

/** The key now exists (added from the card, Settings or the vault): every request for it is answered. */
export function noticeKeyAdded(name: string | undefined): void {
  if (name) tryResolveGroup(`key:${name}`);
}

/**
 * A chat is waiting on "keep going on Papr credits?" and you're not looking at it. The question
 * stays in the chat (the composer chip); this only points back to it. Skipped if you came back.
 */
export async function noticeCreditsAsk(chatId: string, why: string): Promise<void> {
  if (!chatId || /^(temp-|job:|delegation:)/.test(chatId)) return;
  if (getNoticeService().isViewingOwner("chat", chatId)) return;
  const name = await chatTitle(chatId);
  const { chatAskKey, CHAT_ASK_GROUP } = await import("./proxyConsent.js");
  tryNotify({
    key: chatAskKey(chatId), kind: "account.proxy", type: "condition", level: "priority",
    title: `Use Papr credits in ${name}?`, body: `${why} Open the chat to keep going on Papr credits.`,
    source: pen, owner: { kind: "chat", id: chatId, name }, resolveGroup: CHAT_ASK_GROUP,
    actions: [{ label: "Open chat", intent: "open" }],
  });
}
