/**
 * papr_discover_apps: Community apps the user doesn't have yet, so they can browse instead of search.
 *
 * Source: memory GET /v1/cloud/apps/accessible?scope=community (the Community apps admins
 * approved for AI assistants), with install counts from /v1/cloud/apps/community. Ranked by how many teams installed each one; apps the
 * user can already open are left out. Categories become one row of chips, most common first.
 */
import type { McpCaller } from "./auth.js";
import { withSvgNs } from "./catalog.js";

export interface CommunityApp {
  appId: string;
  namespaceId: string;
  slug: string;
  title: string;
  headline?: string;
  category?: string;
  author?: string;
  installs: number;
  icon?: string;
  url: string;
  /** Longer listing copy for the app page. */
  description?: string;
  /** Listing pictures: cover drives cards, gallery is "how it works". Light/dark sets via scheme. */
  media?: DiscoverMedia[];
  /** Schedule line when the app runs on its own ("Every weekday at 8am"). */
  automation?: string;
  /** Services the visitor connects (from catalogRequirements, user-scoped). */
  needs?: string[];
  desktop?: boolean;
  /** The user already has it (own copy or team app): the card says Open instead of Get. */
  have?: boolean;
}

export interface DiscoverMedia {
  kind: "image" | "video";
  role: "cover" | "gallery";
  url: string;
  poster?: string;
  scheme?: "light" | "dark";
  alt?: string;
}

/** Swaps a gated media link for one the card can load without sign-in (null = drop it). */
export type MediaSigner = (url: string) => Promise<string | null>;
export type CommunityAppsFn = (() => Promise<CommunityApp[]>) & { sign?: MediaSigner };

const str = (x: unknown): string | undefined => (typeof x === "string" && x.trim() ? x.trim() : undefined);
const https = (x: unknown): string | undefined => {
  const u = str(x);
  return u && /^https:\/\/[^\s"'<>]+$/.test(u) && u.length < 2_000 ? u : undefined;
};

/** Listing media: https only, cover first, at most 6. Memory resolves references to stable links. */
export function toDiscoverMedia(raw: unknown): DiscoverMedia[] {
  if (!Array.isArray(raw)) return [];
  const out = raw.flatMap((m): DiscoverMedia[] => {
    if (!m || typeof m !== "object") return [];
    const r = m as Record<string, unknown>;
    const kind = r.kind === "video" ? "video" : r.kind === "image" ? "image" : null;
    const url = https(r.url);
    if (!kind || !url) return [];
    const scheme = r.scheme === "dark" || r.scheme === "light" ? r.scheme : undefined;
    return [{ kind, role: r.role === "cover" ? "cover" : "gallery", url, poster: https(r.posterUrl), ...(scheme ? { scheme } : {}), alt: str(r.alt)?.slice(0, 120) }];
  });
  return [...out.filter((m) => m.role === "cover"), ...out.filter((m) => m.role === "gallery")].slice(0, 6);
}

/** One Community entry from memory → the card's shape. Untrusted input: every field checked. */
export function toCommunityApp(a: Record<string, unknown>): CommunityApp | null {
  const namespaceId = str(a.namespaceId);
  const slug = str(a.slug);
  if (!namespaceId || !slug) return null;
  const icon = str(a.icon);
  return {
    appId: str(a.appId) ?? "",
    namespaceId,
    slug,
    title: str(a.name) ?? slug,
    headline: (str(a.catalogHeadline) ?? str(a.description))?.slice(0, 140),
    category: str(a.catalogCategory)?.slice(0, 40),
    author: str(a.author),
    installs: typeof a.installCount === "number" && a.installCount > 0 ? Math.floor(a.installCount) : 0,
    icon: icon && /^\s*<svg[\s>]/i.test(icon) && icon.length < 8_000 ? withSvgNs(icon) : undefined,
    url: str(a.shareUrl) ?? "",
    description: str(a.description)?.slice(0, 400),
    media: toDiscoverMedia(a.catalogMedia),
    automation: str((a.catalogAutomation as Record<string, unknown> | undefined)?.scheduleLabel)?.slice(0, 80),
    needs: Array.isArray(a.catalogRequirements)
      ? [...new Set((a.catalogRequirements as Array<Record<string, unknown>>).filter((r) => r?.credentialScope !== "owner").flatMap((r) => str(r?.service) ?? []))].slice(0, 4)
      : [],
    desktop: a.catalogRequiresDesktop === true,
  };
}

/**
 * Listing media lives behind memory's /v1/cloud/apps/media/... link, which is gated by the app's
 * own access and answers a redirect to a short-lived signed storage URL. The card in Claude has
 * no Papr session, so a bare <img src> gets 404 (blank pictures). Resolve it here, as the caller,
 * and hand the card the signed URL (storage.googleapis.com is in the card's CSP).
 */
const signed = new Map<string, { url: string | null; at: number }>();
const SIGN_TTL_MS = 10 * 60_000; // memory signs for 15 minutes
/**
 * Memory builds media links on its public host (PAPR_MEMORY_PUBLIC_URL, default memory.papr.ai),
 * which on dev points at prod: prod has no such app, answers 404, and every picture was dropped.
 * Always ask the memory server that listed the app.
 */
export function onMemory(url: string, memoryBaseUrl?: string): string {
  const m = /^https?:\/\/[^/]+(\/v1\/cloud\/apps\/media\/.*)$/.exec(url);
  if (!m || !memoryBaseUrl) return url;
  return `${memoryBaseUrl.replace(/\/$/, "")}${m[1]}`;
}

export function memoryMediaSigner(caller: McpCaller, fetchImpl: typeof fetch = fetch, memoryBaseUrl?: string): MediaSigner {
  return async (raw) => {
    if (!/\/v1\/cloud\/apps\/media\//.test(raw)) return raw;
    const url = onMemory(raw, memoryBaseUrl);
    const key = `${caller.userId}|${url}`;
    const hit = signed.get(key);
    if (hit && Date.now() - hit.at < SIGN_TTL_MS) return hit.url;
    let out: string | null = null;
    try {
      const res = await fetchImpl(url, { headers: { "X-Session-Token": caller.sessionToken }, redirect: "manual", signal: AbortSignal.timeout(5_000) });
      const to = res.headers.get("location");
      out = res.status >= 300 && res.status < 400 && to && /^https:\/\//.test(to) ? to : res.ok ? url : null;
    } catch { out = null; }
    if (!out) console.warn(`[mcp/discover] picture not viewable: ${url.replace(/^https?:\/\/[^/]+/, "")}`);
    if (signed.size > 2_000) signed.clear();
    signed.set(key, { url: out, at: Date.now() });
    return out;
  };
}

/** Sign every picture the card will show (cover + gallery of the ranked apps), in parallel. */
export async function signDiscover(r: DiscoverResult, sign?: MediaSigner): Promise<DiscoverResult> {
  if (!sign) return r;
  const apps = await Promise.all(r.apps.map(async (a) => {
    if (!a.media?.length) return a;
    const media = (await Promise.all(a.media.map(async (m): Promise<DiscoverMedia | null> => {
      const [url, poster] = await Promise.all([sign(m.url), m.poster ? sign(m.poster) : Promise.resolve(null)]);
      const { poster: _old, ...rest } = m;
      // A video we can't load still shows its poster as a still.
      if (!url) return poster ? { ...rest, kind: "image", url: poster } : null;
      return poster ? { ...rest, url, poster } : { ...rest, url };
    }))).filter((m): m is DiscoverMedia => m !== null);
    return { ...a, media };
  }));
  return { ...r, apps };
}

/**
 * Which Community apps AI assistants may show is decided in memory by the Community App
 * Approvals app (per-app On / Off / Auto, Contributor+ only, kill switch). That decision
 * lives on /apps/accessible?scope=community, so it is the source of truth here: an app that
 * isn't on it is never shown. /apps/community only adds install counts for ranking, best-effort.
 */
export function memoryCommunityApps(memoryBaseUrl: string, caller: McpCaller, fetchImpl: typeof fetch = fetch): CommunityAppsFn {
  const base = memoryBaseUrl.replace(/\/$/, "");
  const get = async (path: string, ms: number): Promise<Array<Record<string, unknown>>> => {
    const res = await fetchImpl(`${base}${path}`, {
      headers: { accept: "application/json", "X-Session-Token": caller.sessionToken },
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return ((await res.json()) as { apps?: Array<Record<string, unknown>> }).apps ?? [];
  };
  const list = async () => {
    const [approved, counts] = await Promise.all([
      get("/v1/cloud/apps/accessible?scope=community", 10_000),
      get("/v1/cloud/apps/community", 8_000).catch(() => [] as Array<Record<string, unknown>>),
    ]);
    const installs = new Map(counts.map((a) => [String(a.appId ?? ""), a.installCount]));
    return approved.flatMap((a) => toCommunityApp({ ...a, installCount: a.installCount ?? installs.get(String(a.appId ?? "")) }) ?? []);
  };
  return Object.assign(list, { sign: memoryMediaSigner(caller, fetchImpl, memoryBaseUrl) });
}

export interface DiscoverResult {
  view: "discover";
  apps: CommunityApp[];
  categories: string[];
}

/**
 * Every approved Community app, like Papr Work's Discover: ones they don't have first (so the
 * "Picked for you" hero is something new), then ones they have, marked so the card says Open.
 * Most-installed first within each group, at most `limit`; categories by frequency.
 */
export function rankDiscover(
  community: CommunityApp[],
  have: Array<{ appId?: string; namespaceId: string; slug: string }>,
  opts: { limit?: number; category?: string } = {},
): DiscoverResult {
  const owned = new Set(have.flatMap((a) => [a.appId ? `id:${a.appId}` : "", `${a.namespaceId}/${a.slug}`]).filter(Boolean));
  const marked = community.map((a) => ({ ...a, have: owned.has(`id:${a.appId}`) || owned.has(`${a.namespaceId}/${a.slug}`) }));
  const byInstalls = marked.sort((x, y) => Number(x.have) - Number(y.have) || y.installs - x.installs || x.title.localeCompare(y.title));
  const counts = new Map<string, number>();
  for (const a of byInstalls) if (a.category) counts.set(a.category, (counts.get(a.category) ?? 0) + 1);
  const categories = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 5).map(([c]) => c);
  const want = opts.category?.trim().toLowerCase();
  const picked = want ? byInstalls.filter((a) => a.category?.toLowerCase() === want) : byInstalls;
  return { view: "discover", apps: picked.slice(0, opts.limit ?? 24), categories };
}

/** What Claude reads when the host can't show cards. */
export function discoverText(r: DiscoverResult): string {
  if (!r.apps.length) return "Nothing in Papr Community right now. Use papr_build_app to make the app you need.";
  const lines = r.apps.slice(0, 12).map((a) => `- ${a.title}${a.headline ? `: ${a.headline}` : ""}${a.installs ? ` (${a.installs} teams)` : ""}${a.have ? " [you have it]" : ""} — ${a.url}`);
  return `Papr Community apps (the card shows all of them; ones the user already has say Open):\n${lines.join("\n")}`;
}
