/**
 * apps.papr.ai Discover: data + routes.
 *
 * Lists the same apps as the desktop Discover tab (public, Community-listed, published,
 * and "Edit the code" on — codeAccess=install), server-rendered so every app has its own
 * crawlable page (/discover/{ns}/{slug}), plus sitemap.xml and robots.txt.
 * Signed-in visitors also get a "My apps" tab (their publishes + apps shared with them).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Express, Request, Response } from "express";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { getCloudAppHostKey, runtimeFetch } from "./memoryRuntimeClient.js";
import { getCloudAppPublicBaseUrl } from "./CloudAppPreviewService.js";
import { registerFocusRoutes } from "./cloudAppFocusRoutes.js";
import { registerSettingsRoutes } from "./cloudAppSettingsRoutes.js";
import { registerChatRoutes } from "./cloudAppChatRoutes.js";
import { registerBuildRoutes } from "./cloudAppBuildPage.js";
import { FAVICON_SVG, buildDiscoverHtml, buildRobotsTxt, buildSitemapXml, type DiscoverView } from "./cloudAppDiscoverHtml.js";

export interface DiscoverMedia {
  kind?: string;
  role?: string;
  scheme?: string | null;
  url?: string | null;
  posterUrl?: string | null;
  alt?: string | null;
}

export interface DiscoverEntry {
  appId?: string;
  namespaceId: string;
  slug: string;
  shareUrl: string;
  codeAccess?: string;
  visibility?: string;
  name?: string | null;
  description?: string | null;
  icon?: string | null;
  author?: string | null;
  publisherUserId?: string | null;
  catalogCategory?: string | null;
  catalogHeadline?: string | null;
  catalogMedia?: DiscoverMedia[] | null;
  catalogRequirements?: Array<{ name?: string; service?: string }> | null;
  catalogAutomation?: { cardLine?: string } | null;
  catalogRequiresDesktop?: boolean | null;
  updatedAt?: string | null;
  installCount?: number | null;
}

export interface DiscoverSessionReader {
  getSessionToken(req: Request): string | undefined;
  getExternalUserId(req: Request): string | undefined;
  getSessionEmail(req: Request): string | undefined;
}

const CACHE_MS = 5 * 60_000;
let cache: { at: number; apps: DiscoverEntry[] } | null = null;

const usable = (a: DiscoverEntry | null | undefined): a is DiscoverEntry =>
  Boolean(a?.slug && a.namespaceId && a.name?.trim());

/** Desktop Discover rule: only apps whose code others can install (codeAccess=install). */
export function isDiscoverListed(a: DiscoverEntry): boolean {
  return usable(a) && a.codeAccess === "install";
}

/** Community listing for Discover; last good list (or []) when memory is unreachable. */
export async function fetchDiscoverEntries(): Promise<DiscoverEntry[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.apps;
  try {
    const res = await runtimeFetch(
      `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/community`,
      { headers: { "X-Cloud-App-Host-Key": getCloudAppHostKey() } },
      15_000,
    );
    if (!res.ok) throw new Error(`memory ${res.status}`);
    const data = (await res.json()) as { apps?: DiscoverEntry[] };
    const apps = (Array.isArray(data.apps) ? data.apps : []).filter(isDiscoverListed);
    cache = { at: Date.now(), apps };
    return apps;
  } catch (err) {
    console.warn("[CloudAppHost] Discover catalog unavailable:", (err as Error).message);
    return cache?.apps ?? [];
  }
}

/** Apps the signed-in user can open (own publishes + team/public in their workspaces). */
export async function fetchMyApps(sessionToken: string): Promise<DiscoverEntry[] | null> {
  try {
    const res = await runtimeFetch(
      `${getMemoryServerBaseUrl()}/v1/cloud/apps/accessible`,
      { headers: { "X-Session-Token": sessionToken } },
      15_000,
    );
    if (!res.ok) throw new Error(`memory ${res.status}`);
    const data = (await res.json()) as { apps?: DiscoverEntry[] };
    return (Array.isArray(data.apps) ? data.apps : []).filter(usable);
  } catch (err) {
    console.warn("[CloudAppHost] My apps unavailable:", (err as Error).message);
    return null;
  }
}

const PARSE_URL = (process.env.PARSE_SERVER_URL ?? "https://server.papr.ai/parse").replace(/\/$/, "");
const PARSE_APP_ID = process.env.PARSE_APP_ID ?? "671e705a-f735-4ec0-8474-15899a475440";
const PROFILE_MS = 10 * 60_000;
const profiles = new Map<string, { at: number; p: DiscoverProfile }>();

export interface DiscoverProfile {
  displayName?: string;
  avatarUrl?: string;
}

/** Signed-in user's Parse profile (name + profile image) for the header avatar. */
export async function fetchDiscoverProfile(sessionToken: string): Promise<DiscoverProfile> {
  const hit = profiles.get(sessionToken);
  if (hit && Date.now() - hit.at < PROFILE_MS) return hit.p;
  try {
    const res = await runtimeFetch(
      `${PARSE_URL}/users/me`,
      { headers: { "X-Parse-Application-Id": PARSE_APP_ID, "X-Parse-Session-Token": sessionToken } },
      5_000,
    );
    if (!res.ok) throw new Error(`parse ${res.status}`);
    const u = (await res.json()) as {
      displayName?: string; fullname?: string; profileimage?: { url?: string }; imageUrl?: string;
    };
    const p: DiscoverProfile = {
      displayName: (u.displayName || u.fullname || "").trim() || undefined,
      avatarUrl: (u.profileimage?.url || u.imageUrl || "").trim() || undefined,
    };
    if (profiles.size > 2_000) profiles.clear();
    profiles.set(sessionToken, { at: Date.now(), p });
    return p;
  } catch {
    return {};
  }
}

const ASSET_RE = /^drop-(light|dark)\.png$/;
const assetCache = new Map<string, Buffer | null>();
function loadAsset(file: string): Buffer | null {
  if (assetCache.has(file)) return assetCache.get(file)!;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "../../../resources/discover", file),
    path.join(process.cwd(), "dist/resources/discover", file),
    path.join(process.cwd(), "src/resources/discover", file),
  ];
  let buf: Buffer | null = null;
  for (const p of candidates) {
    try { buf = fs.readFileSync(p); break; } catch { /* next */ }
  }
  assetCache.set(file, buf);
  return buf;
}

/** The Focus / Settings bundles (scripts/build-*-web.mjs). Read once; a missing bundle is a 404, not a crash. */
function loadWebAsset(dir: "focus-web" | "settings-web", file: string): Buffer | null {
  const key = `${dir}/${file}`;
  if (assetCache.has(key)) return assetCache.get(key)!;
  const here = path.dirname(fileURLToPath(import.meta.url));
  let buf: Buffer | null = null;
  for (const p of [path.join(here, "../../../resources", dir, file), path.join(process.cwd(), "dist/resources", dir, file)]) {
    try { buf = fs.readFileSync(p); break; } catch { /* next */ }
  }
  assetCache.set(key, buf);
  return buf;
}

/** Short content hash for a bundle, so its URL changes with every build. */
const assetHashes = new Map<string, string>();
function assetHash(dir: "focus-web" | "settings-web", file: string): string | null {
  const key = `${dir}/${file}`;
  if (assetHashes.has(key)) return assetHashes.get(key)!;
  const buf = loadWebAsset(dir, file);
  const h = buf ? createHash("sha256").update(buf).digest("hex").slice(0, 12) : null;
  if (h) assetHashes.set(key, h);
  return h;
}

/**
 * Stamp /focus/_, /settings/_ and /chat/_ bundle URLs with ?v=<content hash>. A deploy changes the
 * URL, so an open tab picks up the new code on its next load instead of up to 5 minutes later.
 */
export function versionAssetUrls(html: string, hash: (dir: "focus-web" | "settings-web", file: string) => string | null = assetHash): string {
  return html.replace(/(["'])\/(focus|settings|chat)\/_\/([a-z]+\.(?:js|css))\1/g, (all, q, route, file) => {
    const h = hash(route === "focus" ? "focus-web" : "settings-web", file);
    return h ? `${q}/${route}/_/${file}?v=${h}${q}` : all;
  });
}

/** Stamped URL: never changes, cache for a year. Bare URL: check every time. */
function assetCacheHeader(req: Request): string {
  return typeof req.query.v === "string" && /^[a-f0-9]{12}$/.test(req.query.v) ? "public, max-age=31536000, immutable" : "no-cache";
}

export function registerDiscoverRoutes(app: Express, session: DiscoverSessionReader): void {
  const render = async (req: Request, res: Response, view: DiscoverView, focus?: { ns: string; slug: string }) => {
    try {
      const sessionToken = session.getSessionToken(req);
      if ((view === "mine" || view === "focus" || view === "settings" || view === "chat") && !focus && !sessionToken) {
        res.redirect(302, `/auth/login?returnTo=${encodeURIComponent(view === "mine" ? "/my-apps" : view === "settings" ? "/settings" : view === "chat" ? "/chat" : "/")}`);
        return;
      }
      const [apps, mine, profile] = await Promise.all([
        view === "focus" || view === "settings" || view === "chat" ? Promise.resolve([] as DiscoverEntry[]) : fetchDiscoverEntries(),
        sessionToken && view !== "focus" && view !== "settings" && view !== "chat" ? fetchMyApps(sessionToken) : Promise.resolve(null),
        sessionToken ? fetchDiscoverProfile(sessionToken) : Promise.resolve({} as DiscoverProfile),
      ]);
      let focused: DiscoverEntry | undefined;
      if (focus) {
        const match = (a: DiscoverEntry) => a.namespaceId === focus.ns && a.slug === focus.slug;
        focused = apps.find(match) ?? mine?.find(match);
        if (!focused) {
          res.redirect(302, "/");
          return;
        }
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Vary", "Cookie");
      res.setHeader(
        "Cache-Control",
        sessionToken ? "private, no-store" : "public, max-age=60, stale-while-revalidate=300",
      );
      res.send(versionAssetUrls(
        buildDiscoverHtml({
          view,
          apps,
          mine,
          focused,
          // A detail page only an owner/teammate can see must not be indexed.
          focusedIsPublic: focused ? apps.includes(focused) : true,
          signedIn: Boolean(sessionToken),
          userId: session.getExternalUserId(req),
          email: session.getSessionEmail(req),
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          publicBaseUrl: getCloudAppPublicBaseUrl(req),
        }),
      ));
    } catch (err) {
      res.status(500).send((err as Error).message);
    }
  };

  // Signed in, the home page is Focus (same page as Papr Work); Discover is one tab away.
  app.get("/", (req, res) => void render(req, res, session.getSessionToken(req) ? "focus" : "discover"));
  app.get("/focus", (_req, res) => res.redirect(302, "/"));
  app.get("/focus/_/:file", (req, res) => {
    const file = String(req.params.file ?? "");
    const buf = /^focus\.(js|css)$/.test(file) ? loadWebAsset("focus-web", file) : null;
    if (!buf) { res.status(404).end(); return; }
    res.type(file.endsWith(".js") ? "text/javascript" : "text/css");
    res.setHeader("Cache-Control", assetCacheHeader(req));
    res.send(buf);
  });
  registerFocusRoutes(app, session);
  app.get("/settings", (req, res) => void render(req, res, "settings"));
  app.get("/settings/_/:file", (req, res) => {
    const file = String(req.params.file ?? "");
    const buf = /^(settings|shell)\.(js|css)$/.test(file) ? loadWebAsset("settings-web", file) : null;
    if (!buf) { res.status(404).end(); return; }
    res.type(file.endsWith(".js") ? "text/javascript" : "text/css");
    res.setHeader("Cache-Control", assetCacheHeader(req));
    res.send(buf);
  });
  registerSettingsRoutes(app, session);
  app.get("/chat", (req, res) => void render(req, res, "chat"));
  // Images the desktop chat CSS references (/images/light-drop1.png …): copied at build time.
  app.get("/images/:file", (req, res) => {
    const file = String(req.params.file);
    const buf = /^[A-Za-z0-9._-]+\.(png|svg|jpe?g|webp)$/.test(file) ? loadWebAsset("settings-web", `images/${file}`) : null;
    if (!buf) { res.status(404).end(); return; }
    res.type(file.split(".").pop() as string).setHeader("Cache-Control", "public, max-age=3600").send(buf);
  });
  app.get("/chat/_/:file", (req, res) => {
    const file = String(req.params.file ?? "");
    const buf = /^chat\.(js|css)$/.test(file) ? loadWebAsset("settings-web", file) : null;
    if (!buf) { res.status(404).end(); return; }
    res.type(file.endsWith(".js") ? "text/javascript" : "text/css");
    res.setHeader("Cache-Control", assetCacheHeader(req));
    res.send(buf);
  });
  registerChatRoutes(app, session);
  registerBuildRoutes(app, session); // /build/:runId, before /:ns/:slug
  app.get("/discover", (req, res) => void render(req, res, "discover"));
  app.get("/my-apps", (req, res) => void render(req, res, "mine"));
  app.get("/discover/_/:file", (req, res) => {
    const file = String(req.params.file ?? "");
    const buf = ASSET_RE.test(file) ? loadAsset(file) : null;
    if (!buf) {
      res.status(404).end();
      return;
    }
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(buf);
  });
  app.get("/discover/:ns/:slug", (req, res) =>
    void render(req, res, "discover", { ns: String(req.params.ns), slug: String(req.params.slug) }),
  );
  const sendIcon = (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.type("image/svg+xml").send(FAVICON_SVG);
  };
  app.get("/favicon.svg", sendIcon);
  app.get("/favicon.ico", sendIcon);
  app.get("/robots.txt", (req, res) => {
    res.type("text/plain").send(buildRobotsTxt(getCloudAppPublicBaseUrl(req)));
  });
  app.get("/sitemap.xml", async (req, res) => {
    const apps = await fetchDiscoverEntries();
    res.setHeader("Cache-Control", "public, max-age=600");
    res.type("application/xml").send(buildSitemapXml(apps, getCloudAppPublicBaseUrl(req)));
  });
}
