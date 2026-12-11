/**
 * "Continue on your Mac" from Claude (PR 3).
 *
 *   Claude → papr_continue_on_mac → papr://auth/handoff?code=…   (10 min, single use)
 *   Mac    → POST {memory}/v1/cloud/handoff/redeem { code }       → desktop session + intent
 *
 * The code is the only thing in the link; the session is minted for this Mac on redeem.
 * Pure helpers live here so they're testable without Electron.
 */

const PAPR_SCHEME = (process.env.PAPR_PROFILE || "").trim().toLowerCase() === "dev" ? "papr-dev" : "papr";
export const HANDOFF_URL_PREFIX = `${PAPR_SCHEME}://auth/handoff`;

export interface HandoffRedeemResult {
  userId: string;
  email?: string | null;
  displayName?: string | null;
  picture?: string | null;
  sessionToken: string;
  sessionExpiresAt: string;
  organizationId?: string | null;
  namespaceId?: string | null;
  workspaceId?: string | null;
  intent: { appNamespaceId?: string; appSlug?: string; view?: string; source?: string };
}

export function isHandoffUrl(url: string): boolean {
  return url.startsWith(HANDOFF_URL_PREFIX);
}

/** Code from papr://auth/handoff?code=… (URL-safe token, bounded length). */
export function parseHandoffCode(url: string): string | null {
  try {
    const u = new URL(url);
    // papr:// in production, papr-dev:// for the dev desktop profile.
    if (u.protocol !== `${PAPR_SCHEME}:` || u.hostname !== "auth" || u.pathname !== "/handoff") return null;
    const code = u.searchParams.get("code")?.trim() ?? "";
    return /^[A-Za-z0-9_-]{16,128}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

export const OPEN_URL_PREFIX = `${PAPR_SCHEME}://open`;

export function isOpenUrl(url: string): boolean {
  return url.startsWith(OPEN_URL_PREFIX);
}

/**
 * papr://open?ns=…&slug=…&view=…&source=claude|web — "Open in Papr" with no credential in it.
 * The Mac uses its own sign-in (or asks the person to sign in), never a session minted from a link.
 * Returns the same intent shape the old handoff code carried; null when malformed.
 */
export function parseOpenLink(url: string): HandoffRedeemResult["intent"] | null {
  try {
    const u = new URL(url);
    if (u.protocol !== `${PAPR_SCHEME}:` || u.hostname !== "open" || (u.pathname !== "" && u.pathname !== "/")) return null;
    const get = (k: string, re: RegExp) => {
      const v = (u.searchParams.get(k) ?? "").trim();
      return v && re.test(v) ? v : undefined;
    };
    const intent: HandoffRedeemResult["intent"] = {};
    const ns = get("ns", /^[A-Za-z0-9_-]{1,80}$/);
    const slug = get("slug", /^[a-z0-9][a-z0-9-]{0,80}$/);
    const view = get("view", /^[\w:-]{1,120}$/);
    const source = get("source", /^(claude|web)$/);
    if (ns && slug) Object.assign(intent, { appNamespaceId: ns, appSlug: slug });
    if (view) intent.view = view;
    if (source) intent.source = source;
    return intent;
  } catch {
    return null;
  }
}

export function memoryBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.PAPR_MEMORY_SERVER_URL ??
    env.PAPR_AI_PROXY_BASE_URL?.replace(/\/v1\/ai\/?$/, "") ??
    "https://memory.papr.ai"
  ).replace(/\/$/, "");
}

export class HandoffRedeemError extends Error {}

export async function redeemHandoffCode(
  code: string,
  opts: { baseUrl?: string; device?: string; fetchImpl?: typeof fetch } = {},
): Promise<HandoffRedeemResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${opts.baseUrl ?? memoryBaseUrl()}/v1/cloud/handoff/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code, device: opts.device ?? "papr-desktop" }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HandoffRedeemError("Couldn't reach Papr. Check your connection and open the link from Claude again.");
  }
  if (res.status === 400) {
    throw new HandoffRedeemError("That link has expired or was already used. Ask Claude for a new one.");
  }
  if (!res.ok) throw new HandoffRedeemError(`Couldn't sign you in from Claude (HTTP ${res.status}). Try again.`);
  const body = (await res.json()) as Partial<HandoffRedeemResult>;
  if (!body.sessionToken || !body.userId) throw new HandoffRedeemError("Papr returned an incomplete sign-in.");
  return {
    userId: body.userId,
    email: body.email ?? null,
    displayName: body.displayName ?? null,
    picture: body.picture ?? null,
    sessionToken: body.sessionToken,
    sessionExpiresAt: String(body.sessionExpiresAt ?? ""),
    organizationId: body.organizationId ?? null,
    namespaceId: body.namespaceId ?? null,
    workspaceId: body.workspaceId ?? null,
    intent: body.intent ?? {},
  };
}

/**
 * The local app behind {namespaceId, slug}: memory's accessible-apps list carries the appId the
 * app was published from, which is the folder under apps/ on the publisher's Mac. null when the
 * app isn't the caller's own (e.g. a community app not installed here) or memory is unreachable.
 */
export async function resolveHandoffApp(
  intent: HandoffRedeemResult["intent"],
  sessionToken: string,
  opts: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ appId: string; name?: string } | null> {
  if (!intent.appNamespaceId || !intent.appSlug || !sessionToken) return null;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl ?? memoryBaseUrl()}/v1/cloud/apps/accessible`, {
      headers: { accept: "application/json", "X-Session-Token": sessionToken },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const { apps } = (await res.json()) as { apps?: Array<{ appId?: unknown; namespaceId?: unknown; slug?: unknown; name?: unknown }> };
    const hit = (apps ?? []).find((a) => a.namespaceId === intent.appNamespaceId && a.slug === intent.appSlug);
    const appId = typeof hit?.appId === "string" ? hit.appId : "";
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(appId)) return null;
    return { appId, ...(typeof hit?.name === "string" ? { name: hit.name } : {}) };
  } catch {
    return null;
  }
}

export interface HandoffLanding {
  title: string;
  message: string;
  /** Local app to open beside the chat (split view), when we found it on this Mac. */
  appId?: string;
}

/** What to show after landing: the app (when it's here) beside a new chat with a draft (never auto-sent). */
export function handoffLanding(
  intent: HandoffRedeemResult["intent"],
  appsBaseUrl = "https://apps.papr.ai",
  local?: { appId: string; name?: string } | null,
): HandoffLanding {
  // "web" = the "Open in Papr Work" card on apps.papr.ai (a job that needs this Mac).
  const fromWeb = intent.source === "web";
  const title = fromWeb ? "From the web" : "Continued from Claude";
  if (intent.appNamespaceId && intent.appSlug) {
    const name = local?.name || intent.appSlug;
    if (local?.appId) {
      // view "outreach:c_123" = the card already created this (e.g. a campaign): pick it up, don't redo it.
      const started = /^[\w-]+:[\w-]{3,80}$/.test(intent.view ?? "");
      if (fromWeb) {
        return { title, message: `Run ${name} here — it needs Papr Work desktop.`, appId: local.appId };
      }
      return {
        title,
        message: started
          ? `I started this in ${name} from Claude and it's set to run from this Mac. Check it's ready to go and tell me if anything needs me.`
          : `Let's keep working on ${name} from Claude.`,
        appId: local.appId,
      };
    }
    const link = `${appsBaseUrl}/${intent.appNamespaceId}/${intent.appSlug}`;
    const view = intent.view ? ` (${intent.view})` : "";
    const message = fromWeb
      ? `Run ${intent.appSlug}${view} here — it needs Papr Work desktop: ${link}`
      : `Let's keep working on ${intent.appSlug}${view} from Claude: ${link}`;
    return { title, message };
  }
  return { title, message: "" };
}

export type HandoffAccountDecision = "sign_in" | "same_user" | "different_user";

export function decideHandoffAccount(currentUserId: string | undefined, handoffUserId: string): HandoffAccountDecision {
  if (!currentUserId) return "sign_in";
  return currentUserId === handoffUserId ? "same_user" : "different_user";
}

/** Just what pickHandoffWindow needs from a BrowserWindow (testable without Electron). */
export interface WindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
}

/**
 * The window a hand-off lands in: the main window. Never a hidden preview (webview_launch_app)
 * or offscreen render window: showing one of those pops up a blank or stale "Papr Work" window
 * and the landing goes nowhere. Without a main window, only an already-visible window qualifies.
 */
export function pickHandoffWindow<W extends WindowLike>(main: W | null | undefined, all: readonly W[]): W | null {
  if (main && !main.isDestroyed()) return main;
  return all.find((w) => !w.isDestroyed() && w.isVisible()) ?? null;
}
