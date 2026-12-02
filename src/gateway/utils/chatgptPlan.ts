/**
 * ChatGPT plan awareness for the Codex (ChatGPT sign-in) route.
 *
 * Signing in with ChatGPT does not grant every Codex model: OpenAI gates the
 * frontier models (Sol, Terra, Astra, …) to Plus and above. Free and Go
 * accounts get a 400 — "The 'gpt-5.6-sol' model is not supported when using
 * Codex with a ChatGPT account." — and the turn dies with nothing to fall back
 * to. The plan is already in the OAuth access token (same claim namespace as
 * `chatgpt_account_id`), so read it and route before the request, not after.
 */

const JWT_CLAIM_PATH = "https://api.openai.com/auth";

/** The one model we send through ChatGPT sign-in for Free / Go accounts. */
export const CHATGPT_RESTRICTED_PLAN_MODEL = "gpt-5.6-luna";

/** Plans that do not include the frontier Codex models. */
const RESTRICTED_PLANS = new Set(["free", "go"]);

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const trimmed = token.trim();
    const jwt =
      trimmed.split(".").length === 3
        ? trimmed
        : trimmed.match(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)?.[0];
    const payload = jwt?.split(".")[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
  } catch {
    return null;
  }
}

/**
 * `chatgpt_plan_type` from a ChatGPT OAuth token, lower-cased
 * ("free" | "go" | "plus" | "pro" | "team" | "business" | "enterprise" | "edu" …).
 * Null when the token is not a JWT or carries no plan — callers must treat
 * null as "unknown" and leave routing alone, never as "free".
 */
export function readChatGptPlanType(token: string | undefined): string | null {
  if (!token) return null;
  const payload = decodeJwtPayload(token);
  const auth = payload?.[JWT_CLAIM_PATH] as
    | { chatgpt_plan_type?: unknown }
    | undefined;
  const plan = auth?.chatgpt_plan_type;
  return typeof plan === "string" && plan.trim().length > 0
    ? plan.trim().toLowerCase()
    : null;
}

export function isRestrictedChatGptPlan(plan: string | null): boolean {
  return plan !== null && RESTRICTED_PLANS.has(plan);
}

/**
 * The model to actually send through ChatGPT sign-in for this plan.
 * Unknown plans and paid plans pass through untouched; Free / Go get Luna.
 */
export function resolveChatGptPlanModel(
  apiModelId: string,
  plan: string | null,
): { model: string; downgraded: boolean } {
  if (!isRestrictedChatGptPlan(plan) || apiModelId === CHATGPT_RESTRICTED_PLAN_MODEL) {
    return { model: apiModelId, downgraded: false };
  }
  return { model: CHATGPT_RESTRICTED_PLAN_MODEL, downgraded: true };
}

/**
 * True for the Codex plan refusal in either form: the raw provider sentence or
 * the user-facing copy below (the stream orchestrator rewrites errors before
 * AgentService sees them, so both must match).
 */
export function isChatGptModelUnsupported(text: string | undefined): boolean {
  if (!text) return false;
  return (
    /not supported when using Codex with a ChatGPT account/i.test(text) ||
    /Your ChatGPT plan doesn't include /.test(text)
  );
}

/**
 * The Codex backend's refusal for a model the ChatGPT plan does not include.
 * Returns a user-facing sentence, or null when this is some other error.
 */
export function describeChatGptModelUnsupported(
  message: string | undefined,
): string | null {
  if (!message) return null;
  const match = message.match(
    /['"]?([\w.-]+)['"]? model is not supported when using Codex with a ChatGPT account/i,
  );
  if (!match) return null;
  // Reached only when no API key or Papr proxy could take the retry, so the
  // advice is what unblocks them — no need to disconnect ChatGPT for any of it.
  const model = match[1];
  const isLuna = /luna/i.test(model);
  return (
    `Your ChatGPT plan doesn't include ${model} in third-party apps like Papr. ` +
    (isLuna ? "" : "Try GPT-5.6 Luna in the model picker, or ") +
    (isLuna ? "To keep going: " : "") +
    "upgrade to ChatGPT Plus, add Papr credits in Settings → Plan & usage, " +
    "or add an OpenAI API key in Settings. You can stay signed in to ChatGPT."
  );
}
