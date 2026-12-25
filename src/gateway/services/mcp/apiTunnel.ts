/**
 * papr_api: the tunnel that lets a card in Claude make the same /api calls a published
 * app makes on apps.papr.ai — without any app code change.
 *
 * Card:   fetch('/api/db/query', {...})  →  tools/call papr_api {namespaceId, slug, method, path, body}
 * Here:   dispatch over loopback to this same Cloud App Host process, as the signed-in user.
 *
 * Going through the real HTTP handlers (not private methods) means the tunnel inherits
 * every existing check — per-app access, read-only SQL guard, rate limits, row caps,
 * per-user isolation — with zero duplication. Cost is one localhost hop (~1ms).
 */
import { issueTicket } from "./connectorAudit.js";
import { admitJobStart, jobState } from "./jobState.js";
import type { McpCaller } from "./auth.js";
import { isPrivateAppPath } from "../appRuntime/privateAppPaths.js";

export type TunnelMethod = "GET" | "POST";

export interface TunnelRequest {
  namespaceId: string;
  slug: string;
  method: TunnelMethod;
  path: string;
  body?: unknown;
}

export interface TunnelResponse {
  status: number;
  body: unknown;
}

/**
 * What a card may reach. Mirrors the Cloud App Host /api surface apps already use.
 * Deliberately excludes /api/bash/run and /api/credentials/*.
 */
const ALLOWED: Array<[TunnelMethod, RegExp]> = [
  ["GET", /^\/api\/access$/],
  ["GET", /^\/api\/members$/],
  ["GET", /^\/api\/db\/schema$/],
  ["POST", /^\/api\/db\/(query|batch|query-batch|read-batch|write|write-batch|acl-read)$/],
  ["POST", /^\/api\/app\/backend\/[A-Za-z0-9_-]{1,64}$/],
  ["GET", /^\/api\/jobs\/list$/],
  ["GET", /^\/api\/jobs\/status\/[A-Za-z0-9_-]{1,64}$/],
  ["POST", /^\/api\/jobs\/run$/],
  ["GET", /^\/api\/files$/],
  ["POST", /^\/api\/files\/url$/],
];

/** Only Papr's own MCP tools (papr_db_migrate, papr_get_job, papr_create_job, papr_update_job) reach these; papr_api, i.e. card code, never does. */
const TOOL_ONLY: Array<[TunnelMethod, RegExp]> = [
  ["POST", /^\/api\/db\/migrate$/],
  ["GET", /^\/api\/jobs\/get\/[A-Za-z0-9_-]{1,64}$/],
  ["POST", /^\/api\/jobs\/save$/],
];

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_BODY_BYTES = 1_000_000;
const TIMEOUT_MS = 30_000;

export class TunnelError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function assertTunnelAllowed(req: TunnelRequest, opts: { tools?: boolean } = {}): void {
  if (!SLUG.test(req.namespaceId) || !SLUG.test(req.slug)) {
    throw new TunnelError("Invalid app reference");
  }
  const [pathname, ...rest] = req.path.split("?");
  const query = rest.join("?");
  // The shared app host accepts context from query parameters on web pages.
  // A tunnel request must use only the already checked namespace and slug.
  if (req.path.includes("#") || /[\r\n\t]/.test(req.path)) throw new TunnelError("Invalid path");
  for (const key of new URLSearchParams(query).keys()) {
    if (/^(namespaceid|slug|includeoutput)(?:\[|$)/i.test(key)) throw new TunnelError("Invalid context", 403);
  }
  if (pathname.includes("..") || pathname.includes("//")) throw new TunnelError("Invalid path");
  const allowed = opts.tools ? [...ALLOWED, ...TOOL_ONLY] : ALLOWED;
  if (!allowed.some(([m, re]) => m === req.method && re.test(pathname))) {
    throw new TunnelError(`${req.method} ${pathname} is not available to cards`, 403);
  }
  if (query.length > 2048) throw new TunnelError("Query too long");
  if (req.method === "GET" && req.body !== undefined) throw new TunnelError("GET has no body");
}

export async function dispatchTunnel(
  port: number,
  caller: McpCaller,
  req: TunnelRequest,
  fetchImpl: typeof fetch = fetch,
  opts: { tools?: boolean } = {},
): Promise<TunnelResponse> {
  assertTunnelAllowed(req, opts);
  const payload = req.body === undefined ? undefined : JSON.stringify(req.body);
  if (payload && Buffer.byteLength(payload) > MAX_BODY_BYTES) throw new TunnelError("Body too large", 413);

  const route = req.path.split("?", 1)[0];
  const start = route === "/api/jobs/run";
  const status = route.startsWith("/api/jobs/status/");
  if (start && !admitJobStart(caller.userId, req.namespaceId, req.slug)) {
    console.info(JSON.stringify({ event: "connector_job_limit", request_id: caller.auditId, decision: "denied" }));
    return { status: 429, body: { error: "Too many job starts. Try again in a minute." } };
  }
  const link = issueTicket(caller.auditId);
  let res: Response;
  try {
    res = await fetchImpl(`http://127.0.0.1:${port}${req.path}`, {
      method: req.method,
      redirect: "error",
      headers: {
        ...(link ? { "x-papr-loopback-ticket": link.ticket } : {}),
        "content-type": "application/json",
        accept: "application/json",
        "x-session-token": caller.sessionToken,
        "x-papr-external-user-id": caller.userId,
        "x-papr-namespace-id": req.namespaceId,
        "x-papr-slug": req.slug,
        "x-papr-via": "mcp",
      },
      body: payload,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } finally {
    link?.revoke();
  }
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON response (rare): pass text through */
  }
  if (status || start) {
    if (res.ok) body = jobState(body);
    else if (start && res.status === 409 && (body as { error?: unknown })?.error === "desktop_required") {
      body = { error: "desktop_required", message: "This job requires Papr Work desktop." };
    } else body = { error: "Job request unavailable" };
    console.info(JSON.stringify({ event: "connector_job", request_id: caller.auditId,
      action: start ? "start" : "status", http_status: res.status }));
  }
  return { status: res.status, body };
}

/**
 * App files a card may read through papr_api (the Expand view loads content/*.html,
 * assets/*.svg, etc. this way: Claude's sandbox has no Papr origin to fetch them from).
 * Text types only; read-only; never config, server code, data or dotfiles.
 */
const APP_FILE_EXT = /\.(html?|css|json|md|txt|csv|svg)$/i;
const APP_FILE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;
const APP_FILE_MAX_SEGMENTS = 8;
/** Extra folders cards never read (on top of isPrivateAppPath, which apps.papr.ai also enforces). */
const CARD_PRIVATE_DIRS = new Set(["data", "__papr__", "jobs", "code"]);
export const APP_FILE_MAX_BYTES = 2_000_000;

/** Returns the clean relative path ("content/x.html") or throws. Input must not start with "/". */
export function assertAppFileAllowed(raw: string): string {
  const pathname = raw.split(/[?#]/, 1)[0];
  if (/[\\\u0000%]/.test(pathname)) throw new TunnelError("Invalid path");
  const segs = pathname.replace(/^\.\//, "").split("/");
  if (segs.length === 0 || segs.length > APP_FILE_MAX_SEGMENTS) throw new TunnelError("Invalid path");
  for (const s of segs) {
    if (!APP_FILE_SEGMENT.test(s) || s === "." || s === "..") throw new TunnelError("Invalid path");
  }
  const clean = segs.join("/");
  if (isPrivateAppPath(clean) || CARD_PRIVATE_DIRS.has(segs[0].toLowerCase())) {
    throw new TunnelError(`${clean} is not available to cards`, 403);
  }
  if (!APP_FILE_EXT.test(clean)) throw new TunnelError(`${clean} is not available to cards`, 403);
  return clean;
}

/** GET an app file as the caller, through the host's normal app-file route (same access check). */
export async function dispatchAppFile(
  port: number,
  caller: McpCaller,
  req: { namespaceId: string; slug: string; path: string },
  fetchImpl: typeof fetch = fetch,
): Promise<TunnelResponse & { contentType?: string }> {
  if (!SLUG.test(req.namespaceId) || !SLUG.test(req.slug)) throw new TunnelError("Invalid app reference");
  const rel = assertAppFileAllowed(req.path);
  const res = await fetchImpl(`http://127.0.0.1:${port}/${req.namespaceId}/${req.slug}/${rel.split("/").map(encodeURIComponent).join("/")}`, {
    headers: {
      accept: "*/*",
      "x-session-token": caller.sessionToken,
      "x-papr-external-user-id": caller.userId,
      "x-papr-via": "mcp",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) return { status: 403, body: { error: "Not allowed" } };
  const text = await res.text();
  if (Buffer.byteLength(text) > APP_FILE_MAX_BYTES) throw new TunnelError("File too large for a card", 413);
  if (!res.ok) return { status: res.status, body: { error: `HTTP ${res.status}` } };
  return { status: res.status, body: text, contentType: res.headers.get("content-type") ?? "text/plain" };
}

const VIEW = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * Reads a published app file through the host's normal app-file route, as the caller,
 * so the same per-app access rules decide who can load it. Null when not published.
 */
async function fetchPublishedAppFile(
  port: number,
  caller: McpCaller,
  ref: { namespaceId: string; slug: string },
  relPath: string,
  accept: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const res = await fetchImpl(`http://127.0.0.1:${port}/${ref.namespaceId}/${ref.slug}/${relPath}`, {
    headers: {
      accept,
      "x-session-token": caller.sessionToken,
      "x-papr-external-user-id": caller.userId,
      "x-papr-via": "mcp",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new TunnelError(`App file unavailable (HTTP ${res.status})`, res.status);
  return res.text();
}

function assertRef(ref: { namespaceId: string; slug: string }): void {
  if (!SLUG.test(ref.namespaceId) || !SLUG.test(ref.slug)) throw new TunnelError("Invalid app reference");
}

/** dist/cards/{view}.html */
export async function fetchPublishedCard(
  port: number,
  caller: McpCaller,
  ref: { namespaceId: string; slug: string },
  view: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  assertRef(ref);
  if (!VIEW.test(view)) throw new TunnelError("Invalid card reference");
  return fetchPublishedAppFile(port, caller, ref, `dist/cards/${view}.html`, "text/html", fetchImpl);
}

/** dist/cards/cards.json, parsed. Null when the app has no Claude cards. */
export async function fetchPublishedCardsManifest(
  port: number,
  caller: McpCaller,
  ref: { namespaceId: string; slug: string },
  fetchImpl: typeof fetch = fetch,
): Promise<unknown | null> {
  assertRef(ref);
  const text = await fetchPublishedAppFile(port, caller, ref, "dist/cards/cards.json", "application/json", fetchImpl);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
