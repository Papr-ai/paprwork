/**
 * Google API Limited Use: Gmail/Drive content may only reach an AI route that
 * does not train on it. This file is the rule, with no I/O, so it is the one
 * place to read (and test) which route is allowed.
 *
 * Routes and why:
 * - Papr proxy (OpenAI, Anthropic, Google): commercial API terms, no training.
 * - Papr proxy OpenRouter (incl. Kimi): the proxy forces data_collection=deny +
 *   zdr on every call (memory/routers/v1/ai_proxy_routes.py).
 * - Papr proxy Z.ai / Groq: API terms say inputs aren't used for training.
 * - Own OpenAI / Anthropic / Gemini key: API terms, no training by default.
 * - Ollama: on the device.
 * - Claude / ChatGPT sign-in: business plans never train; personal plans only
 *   when the user's own training setting is off (checked, see trainingCheck.ts).
 * - Cursor: runs through Cursor's own agent and retention we can't verify.
 */

export type GoogleDataRoute =
  | { kind: "allowed"; reason: string }
  | { kind: "check"; account: "claude" | "chatgpt" }
  | { kind: "blocked"; reason: string };

export interface RouteInput {
  provider: string;
  authType?: "oauth" | "apiKey";
  usePaprProxy?: boolean;
}

const PROXY_PROVIDERS = new Set(["openai", "anthropic", "google", "openrouter", "moonshot", "zai", "groq"]);
const OWN_KEY_PROVIDERS = new Set(["openai", "anthropic", "google"]);

export function classifyGoogleDataRoute(input: RouteInput): GoogleDataRoute {
  const { provider } = input;
  if (provider === "ollama") return { kind: "allowed", reason: "on-device" };
  if (input.usePaprProxy && PROXY_PROVIDERS.has(provider)) {
    return { kind: "allowed", reason: "papr-proxy" };
  }
  if (input.authType === "oauth") {
    if (provider === "anthropic") return { kind: "check", account: "claude" };
    if (provider === "openai" || provider === "openai-codex") return { kind: "check", account: "chatgpt" };
  }
  if (input.authType !== "oauth" && OWN_KEY_PROVIDERS.has(provider)) {
    return { kind: "allowed", reason: "own-api-key" };
  }
  if (provider === "cursor") {
    return { kind: "blocked", reason: "Cursor doesn't let us confirm your Gmail and Drive data won't be kept or trained on." };
  }
  return { kind: "blocked", reason: `${provider} can't be used with Gmail or Drive data.` };
}

/** Connector ids whose tools return Google user data. */
export const GOOGLE_DATA_SERVERS: ReadonlySet<string> = new Set(["gmail", "googledrive"]);

export function isGoogleDataServer(serverId: string): boolean {
  return GOOGLE_DATA_SERVERS.has(serverId);
}

/** Claude organization types that never train on conversations (commercial terms). */
const CLAUDE_BUSINESS_ORGS = new Set(["claude_team", "claude_enterprise", "team", "enterprise"]);
/** ChatGPT plan types that never train on conversations. */
const CHATGPT_BUSINESS_PLANS = new Set(["team", "business", "enterprise", "edu", "education"]);

export function isClaudeBusinessOrg(orgType: string | null | undefined): boolean {
  return !!orgType && CLAUDE_BUSINESS_ORGS.has(orgType.toLowerCase());
}

export function isChatGptBusinessPlan(plan: string | null | undefined): boolean {
  return !!plan && CHATGPT_BUSINESS_PLANS.has(plan.toLowerCase());
}
