/**
 * Auth-aware model defaults for the chat UI.
 *
 * Global seed: Gemini. OAuth connect bumps global to Sonnet (Claude) or GPT
 * (ChatGPT). Fallback order when resolving without a saved pick:
 * Sonnet → GPT → Gemini (first one the user can access).
 * Papr-proxy-only (no BYOK/OAuth): Gemini first.
 */

import { CHAT_MODELS, type AIModel } from "../constants/models";
import type { AuthStatus } from "../hooks/useAuthStatus";

/** Global default before the user picks a model or connects OAuth. */
export const GLOBAL_INITIAL_DEFAULT_MODEL_ID = "gemini-3.8-flash";

/** Curated order when the user has cloud access (OAuth, API key, or Papr+BYOK). */
export const CURATED_MODEL_PRIORITY: readonly string[] = [
  // Auto (Jev-routed) first: it is an Anthropic-auth pseudo-model, so it only
  // wins when Anthropic OAuth/BYOK is present — otherwise the list falls through.
  "auto",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "gpt-5-6-sol",
  GLOBAL_INITIAL_DEFAULT_MODEL_ID,
];

/** What Free / Go ChatGPT plans can run through ChatGPT sign-in. */
export const CHATGPT_RESTRICTED_DEFAULT_MODEL_ID = "gpt-5-6-luna";

const RESTRICTED_CHATGPT_PLANS = new Set(["free", "go"]);

/** GPT models a Free / Go ChatGPT plan does not include (everything but Luna). */
export function isChatGptPlanGatedModel(modelId: string): boolean {
  return /^gpt-/.test(modelId) && !/luna/.test(modelId);
}

/**
 * The only direct cloud route is a Free / Go ChatGPT sign-in. Sol / Terra /
 * Astra (and Auto's OpenAI ladder) get turned into Luna by the gateway anyway,
 * so open new chats on Luna and say what will actually answer.
 */
export function isRestrictedChatGptOnly(status: AuthStatus): boolean {
  const plan = status?.openai?.chatgptPlan;
  return (
    !!status?.openai?.oauth &&
    !!plan &&
    RESTRICTED_CHATGPT_PLANS.has(plan) &&
    !status.openai.apiKey &&
    !status.anthropic.oauth &&
    !status.anthropic.apiKey &&
    !status.google.apiKey
  );
}

/** Signed in to ChatGPT on a Free / Go plan, whatever else is connected. */
export function hasRestrictedChatGptPlan(status: AuthStatus): boolean {
  const plan = status?.openai?.chatgptPlan;
  return !!status?.openai?.oauth && !!plan && RESTRICTED_CHATGPT_PLANS.has(plan);
}

function hasDirectCloudAuth(status: AuthStatus): boolean {
  return (
    status.openai.oauth ||
    status.openai.apiKey ||
    status.anthropic.oauth ||
    status.anthropic.apiKey ||
    status.google.apiKey
  );
}

/**
 * Model ids to try when no per-chat pick, history, or global default applies.
 */
export function resolveAuthAwareDefaultModelIds(
  status: AuthStatus,
): readonly string[] {
  if (status.paprProxy && !hasDirectCloudAuth(status)) {
    return [
      GLOBAL_INITIAL_DEFAULT_MODEL_ID,
      ...CURATED_MODEL_PRIORITY.filter(
        (id) => id !== GLOBAL_INITIAL_DEFAULT_MODEL_ID,
      ),
    ];
  }

  if (isRestrictedChatGptOnly(status)) {
    return [CHATGPT_RESTRICTED_DEFAULT_MODEL_ID, ...CURATED_MODEL_PRIORITY];
  }

  if (hasDirectCloudAuth(status) || status.paprProxy) {
    return CURATED_MODEL_PRIORITY;
  }

  return ["qwen3.5:9b-q4_k_m", ...CURATED_MODEL_PRIORITY];
}

/**
 * Global new-chat default from current auth. Used after OAuth connect/disconnect
 * so new chats open on something reachable — not a stale disconnected model.
 */
export function resolveGlobalDefaultForAuth(status: AuthStatus): string {
  if (isRestrictedChatGptOnly(status)) return CHATGPT_RESTRICTED_DEFAULT_MODEL_ID;
  // Any cloud path (OAuth, BYOK, or Papr Cloud proxy) can run Auto: the
  // router picks from whichever provider ladder the user can reach.
  if (hasDirectCloudAuth(status) || status.paprProxy) return "auto";
  if (status.anthropic.oauth || status.anthropic.apiKey) {
    return "claude-sonnet-5-5";
  }
  if (status.openai.oauth || status.openai.apiKey) {
    return "gpt-5-6-sol";
  }
  if (status.google.apiKey || status.paprProxy) {
    return GLOBAL_INITIAL_DEFAULT_MODEL_ID;
  }
  return "qwen3.5:9b-q4_k_m";
}

/** Keep only models the user can actually run. */
export function filterAccessibleModels(
  models: readonly AIModel[],
  isModelAvailable: (model: AIModel) => boolean,
): AIModel[] {
  return models.filter((model) => isModelAvailable(model));
}

/**
 * Picker list for this user: their saved list, plus Luna for any Free / Go
 * ChatGPT sign-in — it is the one GPT model that plan runs, so it must be
 * pickable even when Claude or Gemini is connected too.
 * Inserted just before the first GPT entry so it sits with the OpenAI models.
 */
export function withChatGptPlanModels<T extends { id: string }>(
  models: readonly T[],
  status: AuthStatus,
  catalog: readonly T[] = CHAT_MODELS as unknown as T[],
): T[] {
  const list = [...models];
  if (!hasRestrictedChatGptPlan(status)) return list;
  if (list.some((m) => m.id === CHATGPT_RESTRICTED_DEFAULT_MODEL_ID)) return list;
  const luna = catalog.find((m) => m.id === CHATGPT_RESTRICTED_DEFAULT_MODEL_ID);
  if (!luna) return list;
  const gptIndex = list.findIndex((m) => m.id.startsWith("gpt-"));
  list.splice(gptIndex === -1 ? list.length : gptIndex, 0, luna);
  return list;
}
