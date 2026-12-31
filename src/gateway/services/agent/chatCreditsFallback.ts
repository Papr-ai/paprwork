/**
 * Chat hit its Claude/ChatGPT sign-in limit (or the plan refuses the model). What now:
 *
 *   API key for that provider  → retry on it. You set it up, so no question.
 *   Papr credits, allowed      → retry on credits (Settings "Use Papr credits", or yes in this chat).
 *   Papr credits, not yet      → don't spend: the error goes to the chat carrying `credits.ask`,
 *                                and the composer chip asks. Away from the chat? A notice follows.
 *   Credits off / not signed in → the limit stands.
 *
 * Unlike jobs (proxyConsent.decide: run, then tell), chat never spends before you say yes.
 */
import type { Provider } from "../../../core/types/index.js";

export type ChatCreditsWhy = "limit" | "plan";

export type ChatCreditsOutcome =
  | { kind: "retry"; apiKey: string; authType: "apiKey"; usePaprProxy: boolean; resetsAt?: string }
  | { kind: "ask"; resetsAt?: string }
  | null;

/** Reset instant from the gateway's own quota sentence ("Access returns Dec 22, 2026, 7:40 PM UTC."). */
export function resetFromQuotaText(text: string): string | undefined {
  const m = text.match(/Access returns ([^.\n]+?UTC)\./);
  if (!m) return undefined;
  const d = new Date(m[1].replace(/,(?=\s+\d{1,2}:)/, ""));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function providerName(provider: Provider | string): string {
  return provider === "anthropic" ? "Claude" : "ChatGPT";
}

export async function chatCreditsFallback(input: {
  chatId: string;
  provider: Provider;
  why: ChatCreditsWhy;
  errorText: string;
}): Promise<ChatCreditsOutcome> {
  const authProvider = input.provider === "openai-codex" ? "openai" : input.provider;
  if (authProvider !== "openai" && authProvider !== "anthropic") return null;
  // Job and delegation runs: nobody is in the chat to ask. They keep the job rule (run, then tell).
  if (/^(job:|delegation:)/.test(input.chatId)) {
    if (input.why === "limit") return null; // the job runner retries limits itself
    const { resolveOAuthRateLimitRetryCredentials } = await import("../../utils/resolveJobSessionAuth.js");
    const r = await resolveOAuthRateLimitRetryCredentials(input.provider, "");
    return r ? { kind: "retry", apiKey: r.apiKey, authType: "apiKey", usePaprProxy: Boolean(r.usePaprProxy) } : null;
  }
  const resetsAt = input.why === "limit" ? resetFromQuotaText(input.errorText) : undefined;

  const keyName = authProvider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  const { getApiKeys, resolvePaprProxyAuth } = await import("../../utils/keyResolver.js");
  const keys = await getApiKeys([keyName]);
  if (keys[keyName]) return { kind: "retry", apiKey: keys[keyName], authType: "apiKey", usePaprProxy: false };

  const proxy = await resolvePaprProxyAuth();
  if (!proxy) return null;
  const consent = await import("../notifications/proxyConsent.js");
  const decision = await consent.chatCreditsDecision(input.chatId);
  if (decision === "credits") return { kind: "retry", apiKey: proxy.apiKey, authType: "apiKey", usePaprProxy: true, resetsAt };
  if (decision === "no") return null;
  const name = providerName(input.provider);
  consent.askInChat(input.chatId, input.why === "plan" ? `Your ${name} plan doesn't include this model.` : `${name} hit its limit.`);
  return { kind: "ask", resetsAt };
}
