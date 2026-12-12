/**
 * Reads the user's own "train on my chats" setting for Claude and ChatGPT
 * sign-ins, with the token the chat already runs on.
 *
 * Neither endpoint is documented; both are what Claude Code and the Codex CLI
 * use. Anything unexpected is "unknown", and unknown blocks Google data: we
 * never send it on a guess.
 */
import fs from "node:fs";
import path from "node:path";
import { resolvePaprUserDataPath } from "../../../core/utils/paprWorkspace.js";
import { isChatGptBusinessPlan, isClaudeBusinessOrg } from "./policy.js";

export type TrainingStatus =
  | { state: "off"; plan?: string }
  | { state: "on"; plan?: string }
  | { state: "unknown"; detail: string; needsSignIn?: boolean };

const TIMEOUT_MS = 10_000;
/** "Training off" is trusted for 90 days; Recheck clears it sooner. */
const OFF_CACHE_MS = 90 * 24 * 60 * 60_000;
/** "Training on" is re-read soon so turning it off takes effect without Recheck. */
const ON_CACHE_MS = 5 * 60_000;

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);
export function setTrainingCheckFetchForTests(f: Fetch | null): void {
  fetchImpl = f ?? ((...a) => fetch(...a));
  cache = new Map();
  claudeAccountByToken.clear();
}

type Entry = { at: number; status: TrainingStatus };
/** Claude tokens are opaque: account id comes from the profile, once per token. */
const claudeAccountByToken = new Map<string, string>();
// Persisted so the 90-day answer survives restarts. Holds only on/off + plan, no tokens.
let cacheFile: string | null = null;
let cache: Map<string, Entry> | null = null;

function file(): string {
  return (cacheFile ??= path.join(resolvePaprUserDataPath(), "google-data-training-checks.json"));
}
function load(): Map<string, Entry> {
  if (cache) return cache;
  try {
    cache = new Map(Object.entries(JSON.parse(fs.readFileSync(file(), "utf8")) as Record<string, Entry>));
  } catch {
    cache = new Map();
  }
  return cache;
}
function save(): void {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(Object.fromEntries(load())));
  } catch {
    /* in-memory cache still works */
  }
}
export function setTrainingCheckCacheFileForTests(p: string | null): void {
  cacheFile = p;
  cache = p ? null : new Map();
}

/** Forget cached answers (Recheck button, sign-in changes). */
export function clearTrainingCheckCache(): void {
  claudeAccountByToken.clear();
  load().clear();
  save();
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


async function claudeAccountId(accessToken: string): Promise<string | null> {
  const memo = claudeAccountByToken.get(accessToken);
  if (memo) return memo;
  try {
    const r = await getJson("https://api.anthropic.com/api/oauth/profile", {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
    });
    const id = obj(obj(r.body)?.account)?.uuid;
    if (typeof id !== "string" || !id) return null;
    if (claudeAccountByToken.size > 50) claudeAccountByToken.clear();
    claudeAccountByToken.set(accessToken, id);
    return id;
  } catch {
    return null;
  }
}

/**
 * Claude Code's own full login (Keychain / ~/.claude). Papr connects Claude with
 * `claude setup-token`, which is inference-only and can't read the training
 * setting, so the check falls back to this login (same as plan usage).
 */
type CliTokenReader = () => Promise<string | null>;
const defaultCliTokenReader: CliTokenReader = async () => {
  try {
    const [{ ClaudeSetupTokenService }, { claudeAccessTokenIsLive }] = await Promise.all([
      import("../../../core/services/ClaudeSetupTokenService.js"),
      import("../../../core/services/claudeCliCredentials.js"),
    ]);
    const creds = await new ClaudeSetupTokenService().readCredentialsFromCLIStorage();
    return creds && claudeAccessTokenIsLive(creds) ? creds.accessToken : null;
  } catch {
    return null;
  }
};
let readClaudeCliToken: CliTokenReader = defaultCliTokenReader;
export function setClaudeCliTokenReaderForTests(r: CliTokenReader | null): void {
  readClaudeCliToken = r ?? defaultCliTokenReader;
}

function cachedStatus(key: string | null, now: number): TrainingStatus | undefined {
  const hit = key ? load().get(key) : undefined;
  const ttl = hit?.status.state === "off" ? OFF_CACHE_MS : ON_CACHE_MS;
  return hit && now - hit.at < ttl ? hit.status : undefined;
}
function remember(key: string | null, status: TrainingStatus, now: number): void {
  // Never cache a failure: the next tool call should try again.
  if (!key || status.state === "unknown") return;
  load().set(key, { at: now, status });
  save();
}

async function claudeCached(chatToken: string, now: number): Promise<TrainingStatus> {
  const chatAccount = await claudeAccountId(chatToken);
  const chatKey = chatAccount ? `claude:${chatAccount}` : null;
  const hit = cachedStatus(chatKey, now);
  if (hit) return hit;
  const status = await checkClaudeTraining(chatToken);
  if (status.state !== "unknown" || !status.needsSignIn) {
    remember(chatKey, status, now);
    return status;
  }
  // The chat's token can't read the setting: use Claude Code's full login, but
  // only when it is the same account (or the chat token can't tell us its own).
  const cli = await readClaudeCliToken();
  if (!cli || cli === chatToken) return status;
  const cliAccount = await claudeAccountId(cli);
  if (!cliAccount || (chatAccount && cliAccount !== chatAccount)) return status;
  const cliKey = `claude:${cliAccount}`;
  const cliHit = cachedStatus(cliKey, now);
  if (cliHit) return cliHit;
  const viaCli = await checkClaudeTraining(cli);
  remember(cliKey, viaCli, now);
  return viaCli;
}

/**
 * Cached per account, not per token (OAuth tokens rotate on refresh), so a new
 * token for the same account reuses the answer and a different account never does.
 */
export async function checkTrainingCached(
  account: "claude" | "chatgpt",
  accessToken: string,
  opts: { accountId?: string; plan?: string | null } = {},
  now = Date.now(),
): Promise<TrainingStatus> {
  if (account === "claude") return claudeCached(accessToken, now);
  const key = opts.accountId ? `chatgpt:${opts.accountId}` : null;
  const hit = cachedStatus(key, now);
  if (hit) return hit;
  const status = await checkChatGptTraining(accessToken, opts);
  remember(key, status, now);
  return status;
}
