/**
 * Web chat failures as the desktop composer's status chip (ProviderErrorChip), not a red line.
 * Memory's front Pen already sends one plain sentence (services/agent_runs/web_front._plain_error);
 * this picks the chip's tone, headline and single action from it.
 */
import { describeProviderNotice, type ProviderNotice } from "../../utils/providerErrorPresentation";

export function webNotice(message: string, opts: { provider?: string; modelName?: string; canRetry: boolean }): ProviderNotice {
  const raw = (message || "").trim();
  const retry = opts.canRetry ? ("resume" as const) : ("none" as const);
  const base = { detail: "", actionLabel: opts.canRetry ? "Try again" : undefined };
  if (/papr's side/i.test(raw)) {
    return { ...base, kind: "papr-side", tone: "warning", headline: "Model unavailable", guidance: raw, action: retry };
  }
  if (/pay as you go|paid plan/i.test(raw)) {
    return { ...base, kind: "needs-payg", tone: "error", headline: "Needs pay as you go", guidance: raw, action: "settings", actionLabel: "Open billing" };
  }
  if (/too many requests/i.test(raw)) {
    return { ...base, kind: "rate-limit", tone: "warning", headline: "Too many requests", guidance: raw, action: retry };
  }
  if (/couldn't reach the model/i.test(raw)) {
    return { ...base, kind: "model-unreachable", tone: "warning", headline: "Couldn't reach the model", guidance: `${raw} Or pick another model.`, action: retry };
  }
  const n = describeProviderNotice({ message: raw, canResume: opts.canRetry, provider: opts.provider, modelName: opts.modelName });
  return { ...n, ...(n.action === "resume" ? { actionLabel: "Try again" } : {}) };
}
