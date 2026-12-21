/**
 * Web chat failures as the desktop composer's status chip (ProviderErrorChip), not a red line.
 *
 * Memory's front Pen (services/agent_runs/web_front._plain_error) classifies every model failure with
 * the SAME kinds and patterns as the desktop chip (describeProviderNotice) and sends three things:
 * the kind, one plain sentence, and the provider's own words. The provider's words go through
 * describeProviderNotice (same kind, headline and tone as desktop); the sentence is Pen's (it says the
 * account is Papr's, not yours); the provider's words sit behind Details.
 */
import { describeProviderNotice, type ProviderNotice } from "../../utils/providerErrorPresentation";

/**
 * One phrase per server kind that desktop's describeProviderNotice classifies as that kind, so the
 * chip's headline and tone always come from the desktop code even when the provider's words are
 * missing or unreadable.
 */
const KIND_SAMPLE: Record<string, string> = {
  "usage-limit": "usage limit", credits: "credit balance", auth: "invalid x-api-key", "rate-limit": "rate limit",
  "provider-busy": "overloaded", "empty-response": "empty response", "context-length": "context length",
  interrupted: "connection",
};

/** Account problems are Papr's to fix: retrying or opening Settings can't help, switching models can. */
const PAPR_ACCOUNT = new Set(["usage-limit", "credits", "auth"]);

export function webNotice(
  message: string,
  opts: { provider?: string; modelName?: string; canRetry: boolean; kind?: string | null; detail?: string | null },
): ProviderNotice {
  const raw = (message || "").trim();
  const retry = opts.canRetry ? ("resume" as const) : ("none" as const);
  if (opts.kind === "needs-payg" || /pay as you go|paid plan/i.test(raw)) {
    return { kind: "needs-payg", tone: "error", headline: "Needs pay as you go", guidance: raw, action: "settings", actionLabel: "Open billing", detail: opts.detail || "" };
  }
  // Classify the provider's own words when we have them (exactly what desktop sees), else Pen's sentence.
  const ask = (message: string) => describeProviderNotice({ message, canResume: opts.canRetry, provider: opts.provider, modelName: opts.modelName });
  let n = ask(opts.detail || raw);
  // The server already classified it: when the provider's words don't say the same thing, trust the server.
  if (opts.kind && opts.kind !== n.kind && KIND_SAMPLE[opts.kind]) n = ask(KIND_SAMPLE[opts.kind]);
  const kind = opts.kind && opts.kind !== "unknown" ? opts.kind : n.kind;
  const action = PAPR_ACCOUNT.has(kind) || n.action === "settings" ? ("none" as const) : n.action === "resume" ? retry : n.action;
  return {
    ...n,
    kind,
    guidance: opts.kind ? raw : n.guidance, // Pen's sentence already says what to do on the web
    action,
    detail: opts.detail || (opts.kind ? "" : n.detail),
    ...(action === "resume" ? { actionLabel: "Try again" } : {}),
  };
}
