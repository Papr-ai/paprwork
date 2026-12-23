/**
 * Papr credits as a fallback needs the person's yes.
 *
 * When your own Claude/ChatGPT sign-in can't run a call (rate limit, plan refusal) and there is no
 * API key, the only alternative is the Papr proxy, which spends Papr credits. Until you answer:
 *
 *   ask      runs on credits, tells you the first time, then reminds every REMIND_MS while it keeps
 *            happening. After MAX_REMINDERS unanswered reminders it switches to blocked.
 *   allowed  you said yes: runs on credits quietly, no more notices.
 *   blocked  you said no, or ignored it: no proxy fallback. One Urgent notice with Allow.
 *
 * Chat is different: you're there, so it asks first (the composer chip) instead of spending and
 * telling you after. chatCreditsDecision() says whether this chat may run on credits now; a one-time
 * yes lasts for that chat until the provider resets. If you leave the chat without answering, a
 * Needs-you notice on the chat points back to it after ASK_AWAY_MS (noticeSources.noticeCreditsAsk).
 *
 * Jobs keep one choke point: resolveOAuthRateLimitRetryCredentials asks proxyFallbackAllowed() before handing
 * out proxy credentials, so chat, agent/sub-agent jobs, structured jobs, papr_llm (Python/Node) and
 * week in review all follow the same rule.
 */
import { promises as fs, readFileSync } from "fs";
import path from "path";
import { tryNotify, tryResolve, tryResolveGroup } from "./NoticeService.js";

export type ProxyConsentStatus = "ask" | "allowed" | "blocked";
export interface ProxyConsentState {
  status: ProxyConsentStatus;
  uses: number;
  reminders: number;
  lastNotifiedAt?: string;
  answeredAt?: string;
}

export const REMIND_MS = 24 * 60 * 60 * 1000;
export const MAX_REMINDERS = 3;
export const PROXY_CONSENT_KEY = "account.proxy";

const fresh = (): ProxyConsentState => ({ status: "ask", uses: 0, reminders: 0 });

async function file(): Promise<string> {
  const { resolvePaprUserDataPath } = await import("../../../core/utils/paprWorkspace.js");
  return path.join(resolvePaprUserDataPath(), "proxy-consent.json");
}

export async function readProxyConsent(): Promise<ProxyConsentState> {
  try {
    const raw = JSON.parse(readFileSync(await file(), "utf8")) as Partial<ProxyConsentState>;
    if (raw.status === "ask" || raw.status === "allowed" || raw.status === "blocked") return { ...fresh(), ...raw } as ProxyConsentState;
  } catch { /* first time */ }
  return fresh();
}

async function write(s: ProxyConsentState): Promise<void> {
  const f = await file();
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, JSON.stringify(s, null, 2));
}

/** Pure step: what this fallback attempt does and the next state. Exported for tests. */
export function decide(s: ProxyConsentState, now: number): { allow: boolean; notify: "first" | "remind" | "blocked" | null; next: ProxyConsentState } {
  if (s.status === "allowed") return { allow: true, notify: null, next: { ...s, uses: s.uses + 1 } };
  if (s.status === "blocked") {
    const due = !s.lastNotifiedAt || now - Date.parse(s.lastNotifiedAt) >= REMIND_MS;
    return { allow: false, notify: due ? "blocked" : null, next: due ? { ...s, lastNotifiedAt: new Date(now).toISOString() } : s };
  }
  const at = new Date(now).toISOString();
  if (!s.lastNotifiedAt) return { allow: true, notify: "first", next: { ...s, uses: s.uses + 1, lastNotifiedAt: at } };
  if (now - Date.parse(s.lastNotifiedAt) < REMIND_MS) return { allow: true, notify: null, next: { ...s, uses: s.uses + 1 } };
  // Ignored long enough: stop spending credits until they say yes.
  if (s.reminders >= MAX_REMINDERS) return { allow: false, notify: "blocked", next: { ...s, status: "blocked", lastNotifiedAt: at } };
  return { allow: true, notify: "remind", next: { ...s, uses: s.uses + 1, reminders: s.reminders + 1, lastNotifiedAt: at } };
}

const papr = { type: "platform" as const, id: "papr", name: "Papr Work" };
const owner = { kind: "account" as const, id: "connections", name: "Connectors & API Keys", section: "connections" };
const actions = [{ label: "Use Papr credits", intent: "proxy:allow" }, { label: "Don't use credits", intent: "proxy:block" }];

function notice(kind: "first" | "remind" | "blocked", s: ProxyConsentState, why: string): void {
  if (kind === "blocked") {
    tryNotify({
      key: PROXY_CONSENT_KEY, kind: "account.proxy", type: "condition", level: "urgent",
      title: "Runs stopped: Papr credits need your OK",
      body: `${why} Reconnect your account or add an API key, or allow Papr credits as a backup.`,
      source: papr, owner, actions: [{ label: "Use Papr credits", intent: "proxy:allow" }, { label: "Reconnect", intent: "open" }],
    });
    return;
  }
  const left = MAX_REMINDERS - s.reminders;
  tryNotify({
    key: PROXY_CONSENT_KEY, kind: "account.proxy", type: "condition", level: "priority",
    title: s.uses <= 1 ? "Ran on Papr credits" : `Ran on Papr credits ${s.uses} times`,
    body: `${why} Keep using Papr credits as a backup?` + (kind === "remind" && left <= 1 ? " If you don't answer, the backup stops." : ""),
    source: papr, owner, actions,
  });
}

/**
 * Ask before handing out proxy credentials as a fallback. `why` is one plain sentence
 * ("Your ChatGPT sign-in hit its limit.").
 */
export async function proxyFallbackAllowed(why: string, now = Date.now()): Promise<boolean> {
  const s = await readProxyConsent();
  const d = decide(s, now);
  if (d.next !== s) await write(d.next).catch(() => undefined);
  if (d.notify) notice(d.notify, d.next, why);
  if (!d.allow) console.warn(`[proxyConsent] Papr proxy fallback blocked (status=${d.next.status}): ${why}`);
  return d.allow;
}

/** The person answered (Focus button, Settings). Yes clears the notice for good; no blocks quietly. */
export async function answerProxyConsent(answer: "allow" | "block" | "ask"): Promise<ProxyConsentState> {
  const s = await readProxyConsent();
  if (answer === "ask") {
    // Back to the default: ask in chat, tell-then-remind for jobs. Fresh reminder count.
    const next: ProxyConsentState = { ...fresh(), answeredAt: new Date().toISOString() };
    await write(next);
    return next;
  }
  const next: ProxyConsentState = { ...s, status: answer === "allow" ? "allowed" : "blocked", answeredAt: new Date().toISOString(),
    // A deliberate "no" doesn't need daily reminders.
    lastNotifiedAt: answer === "block" ? new Date(8.64e15).toISOString() : s.lastNotifiedAt };
  await write(next);
  tryResolve(PROXY_CONSENT_KEY);
  tryResolveGroup(CHAT_ASK_GROUP);
  return next;
}

// ── Chat: ask first ────────────────────────────────────────────────────────────

/** A chat left unanswered this long gets a Needs-you notice pointing back to it. */
export const ASK_AWAY_MS = 2 * 60 * 1000;
/** A one-time yes with no reset time from the provider lasts this long. */
export const CHAT_YES_DEFAULT_MS = 5 * 60 * 60 * 1000;
export const CHAT_ASK_GROUP = "credits.ask";
export const chatAskKey = (chatId: string) => `credits.ask:${chatId}`;

const chatYes = new Map<string, number>();
const awayTimers = new Map<string, ReturnType<typeof setTimeout>>();

export type ChatCreditsDecision = "credits" | "ask" | "no";

/** May this chat run on Papr credits right now? Never notifies: the chat asks in place. */
export async function chatCreditsDecision(chatId: string, now = Date.now()): Promise<ChatCreditsDecision> {
  const until = chatYes.get(chatId);
  if (until !== undefined) {
    if (until > now) return "credits";
    chatYes.delete(chatId);
  }
  const s = await readProxyConsent();
  if (s.status === "allowed") {
    await write({ ...s, uses: s.uses + 1 }).catch(() => undefined);
    return "credits";
  }
  return s.status === "blocked" ? "no" : "ask";
}

/** "Continue on Papr credits" for this chat only, until the provider resets. */
export function allowChatOnce(chatId: string, until?: number, now = Date.now()): void {
  chatYes.set(chatId, until && until > now ? until : now + CHAT_YES_DEFAULT_MS);
  settleChatAsk(chatId);
}

/** "Stop using credits" in a chat: this chat's yes ends now. */
export function stopChatCredits(chatId: string): void {
  chatYes.delete(chatId);
  settleChatAsk(chatId);
}

/** The chip is asking. If nobody answers and you're not looking at the chat, raise a notice on it. */
export function askInChat(chatId: string, why: string): void {
  const prev = awayTimers.get(chatId);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    awayTimers.delete(chatId);
    void import("./noticeSources.js").then((m) => m.noticeCreditsAsk(chatId, why)).catch(() => undefined);
  }, ASK_AWAY_MS);
  (t as { unref?: () => void }).unref?.();
  awayTimers.set(chatId, t);
}

/** Answered, or a new turn started: the chat no longer waits on you. */
export function settleChatAsk(chatId: string): void {
  const t = awayTimers.get(chatId);
  if (t) clearTimeout(t);
  awayTimers.delete(chatId);
  tryResolve(chatAskKey(chatId));
}

/** Tests only. */
export function resetChatConsentForTests(): void {
  for (const t of awayTimers.values()) clearTimeout(t);
  awayTimers.clear();
  chatYes.clear();
}
