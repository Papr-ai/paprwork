/**
 * Reads the user's own "train on my chats" setting for Claude and ChatGPT
 * sign-ins, with the token the chat already runs on.
 *
 * Neither endpoint is documented; both are what Claude Code and the Codex CLI
 * use. Anything unexpected is "unknown", and unknown blocks Google data: we
 * never send it on a guess.
 */
import { isChatGptBusinessPlan, isClaudeBusinessOrg } from "./policy.js";

export type TrainingStatus =
  | { state: "off"; plan?: string }
  | { state: "on"; plan?: string }
  | { state: "unknown"; detail: string; needsSignIn?: boolean };

const TIMEOUT_MS = 10_000;
const CACHE_MS = 5 * 60_000;

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);
export function setTrainingCheckFetchForTests(f: Fetch | null): void {
  fetchImpl = f ?? ((...a) => fetch(...a));
  cache.clear();
}

const cache = new Map<string, { at: number; status: TrainingStatus }>();

/** Forget cached answers (Recheck button, sign-in changes). */
export function clearTrainingCheckCache(): void {
  cache.clear();
}

async function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  try {
    return { status: res.status, body: text ? JSON.parse(text) : null };
  } catch {
    return { status: res.status, body: null };
  }
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;

/** Claude: grove_enabled is "Help improve Claude". */
export async function checkClaudeTraining(accessToken: string): Promise<TrainingStatus> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "oauth-2025-04-20",
  };
  try {
    const profile = await getJson("https://api.anthropic.com/api/oauth/profile", headers);
    const orgType = obj(obj(profile.body)?.organization)?.organization_type;
    const plan = typeof orgType === "string" ? orgType : undefined;
    if (isClaudeBusinessOrg(plan)) return { state: "off", plan };

    const settings = await getJson("https://api.anthropic.com/api/oauth/account/settings", headers);
    if (settings.status === 401 || settings.status === 403) {
      return { state: "unknown", detail: `settings ${settings.status}`, needsSignIn: true };
    }
    const grove = obj(settings.body)?.grove_enabled;
    if (grove === false) return { state: "off", plan };
    if (grove === true) return { state: "on", plan };
    return { state: "unknown", detail: `settings ${settings.status}, no grove_enabled` };
  } catch (e) {
    return { state: "unknown", detail: e instanceof Error ? e.message : String(e) };
  }
}

/** ChatGPT: training_allowed is "Improve the model for everyone". */
export async function checkChatGptTraining(
  accessToken: string,
  opts: { accountId?: string; plan?: string | null } = {},
): Promise<TrainingStatus> {
  const plan = opts.plan ?? undefined;
  if (isChatGptBusinessPlan(plan)) return { state: "off", plan };
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    // chatgpt.com answers this endpoint for the Codex client only (403 otherwise).
    originator: "codex_cli_rs",
    "User-Agent": "codex_cli_rs/0.80.0",
  };
  if (opts.accountId) headers["ChatGPT-Account-Id"] = opts.accountId;
  try {
    const r = await getJson("https://chatgpt.com/backend-api/settings/user", headers);
    if (r.status === 401) return { state: "unknown", detail: "settings 401", needsSignIn: true };
    const s = obj(obj(r.body)?.settings);
    const flags = [s?.training_allowed, s?.codex_training_allowed, s?.codex_training_allowed_v2];
    if (flags.some((f) => f === true)) return { state: "on", plan };
    if (s && s.training_allowed === false) return { state: "off", plan };
    return { state: "unknown", detail: `settings ${r.status}, no training_allowed` };
  } catch (e) {
    return { state: "unknown", detail: e instanceof Error ? e.message : String(e) };
  }
}

/** Cached by token so a chat calling several Gmail tools checks once per window. */
export async function checkTrainingCached(
  account: "claude" | "chatgpt",
  accessToken: string,
  opts: { accountId?: string; plan?: string | null } = {},
  now = Date.now(),
): Promise<TrainingStatus> {
  const key = `${account}:${accessToken.slice(-24)}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.status;
  const status =
    account === "claude" ? await checkClaudeTraining(accessToken) : await checkChatGptTraining(accessToken, opts);
  // Never cache a failure: the next tool call should try again.
  if (status.state !== "unknown") cache.set(key, { at: now, status });
  return status;
}
