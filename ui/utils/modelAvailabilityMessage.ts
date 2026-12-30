import type { AIModel } from "../constants/models";
import { isPaprProxyOnlyModel } from "../../src/core/constants/paprCloudFeatures";
import { checkPaprCloudFeature } from "../stores/paprCloudFeatureStore";
import type { ProviderNotice } from "./providerErrorPresentation";

/** One-line copy when the selected model cannot run with current auth. */
export function getUnavailableModelMessage(model: AIModel): string {
  if (isPaprProxyOnlyModel(model.provider)) {
    const access = checkPaprCloudFeature("papr_ai_proxy");
    if (access?.lockReason === "subscription_required") {
      return "Papr Cloud subscription required.";
    }
    if (access?.lockReason === "memory_paused") {
      return "Papr Cloud paused — fix plan in Settings.";
    }
    return "Sign in to Papr to use this model.";
  }

  if (model.provider === "anthropic") {
    return "This model needs Claude OAuth or an API key.";
  }
  if (model.id === "gpt-5.3-codex") {
    return "This model needs an OpenAI API key.";
  }
  if (model.provider === "openai-codex" || model.provider === "openai") {
    return "This model needs ChatGPT OAuth or an OpenAI API key.";
  }
  if (model.provider === "google") {
    const access = checkPaprCloudFeature("papr_ai_proxy");
    if (access?.lockReason === "subscription_required") {
      return "Papr Cloud subscription required (or add a Google API key).";
    }
    if (access?.lockReason === "memory_paused") {
      return "Papr Cloud paused — fix plan in Settings.";
    }
    return "Add a Google API key or fix Papr Cloud billing in Settings.";
  }
  if (model.provider === "ollama") {
    return "This local model is not installed yet.";
  }
  return "This model is not available with your current setup.";
}

/**
 * The same case as a composer status chip, so a model that can't run reads like
 * every other chat problem (beside the context dial), not a box in the footer.
 */
export function modelUnavailableNotice(model: AIModel): ProviderNotice {
  const name = model.name;
  const lock = isPaprProxyOnlyModel(model.provider) || model.provider === "google"
    ? checkPaprCloudFeature("papr_ai_proxy")?.lockReason
    : undefined;
  const base = { kind: `model-unavailable:${model.id}`, tone: "warning" as const, detail: "", action: "settings" as const, actionLabel: "Open settings" };
  if (lock === "memory_paused") {
    return { ...base, headline: "Papr Cloud paused", guidance: `Fix your plan in Settings to use ${name}, or pick another model.` };
  }
  if (model.provider === "google") {
    return lock === "subscription_required"
      ? { ...base, headline: "Gemini needs a plan", guidance: `${name} runs on Papr credits, which need a plan. Add a Google API key instead, or pick another model.` }
      : { ...base, headline: "Gemini not connected", guidance: `Add a Google API key to use ${name}, or pick another model.` };
  }
  if (isPaprProxyOnlyModel(model.provider)) {
    return lock === "subscription_required"
      ? { ...base, headline: "Needs a Papr plan", guidance: `${name} runs on Papr credits, which need a plan. Pick another model or see plans in Settings.` }
      : { ...base, headline: "Sign in to Papr", guidance: `Sign in to Papr to use ${name}, or pick another model.` };
  }
  if (model.provider === "anthropic") {
    return { ...base, headline: "Claude not connected", guidance: `Sign in to Claude or add an API key to use ${name}.` };
  }
  if (model.id === "gpt-5.3-codex") {
    return { ...base, headline: "Needs an OpenAI key", guidance: `${name} only runs with an OpenAI API key.` };
  }
  if (model.provider === "openai-codex" || model.provider === "openai") {
    return { ...base, headline: "ChatGPT not connected", guidance: `Sign in to ChatGPT or add an OpenAI API key to use ${name}.` };
  }
  if (model.provider === "ollama") {
    return { ...base, headline: "Model not installed", guidance: `${name} isn't on this device yet. Pick it in the model menu to download it.`, action: "none" };
  }
  return { ...base, headline: "Model unavailable", guidance: `${name} can't run with your current setup. Pick another model.` };
}
