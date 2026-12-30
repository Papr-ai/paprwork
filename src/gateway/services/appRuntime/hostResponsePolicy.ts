import { randomUUID } from "node:crypto";
import type { RequestHandler, Response } from "express";
import { appsPublicUrl } from "../mcp/config.js";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";

const seen = new Map<string, { exists: boolean; until: number }>();
const maxSeen = 2048;
const missTtl = 60_000;
const hitTtl = 5 * 60_000;

/** Whether ANY app is published at ns/slug, whatever its visibility (#1582, #1677).
 * Only asked after access is denied: missing → 404, existing (incl. private) → named
 * sign-in page. Memory reveals existence only. Errors fail open to the sign-in page
 * and are never cached, so an outage can't turn real apps into "Not found". */
export async function appExists(ns: string, slug: string): Promise<boolean> {
  const key = JSON.stringify([ns, slug]);
  const hit = seen.get(key);
  if (hit && hit.until > Date.now()) return hit.exists;
  let exists: boolean;
  try {
    const res = await fetch(
      `${getMemoryServerBaseUrl()}/v1/cloud/apps/exists/${encodeURIComponent(ns)}/${encodeURIComponent(slug)}`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (res.status === 404) exists = false;
    else if (res.ok) exists = true;
    else return true;
  } catch {
    return true;
  }
  if (key.length <= 256) {
    if (seen.size >= maxSeen) seen.delete(seen.keys().next().value!);
    seen.set(key, { exists, until: Date.now() + (exists ? hitTtl : missTtl) });
  }
  return exists;
}

/** Test hook. */
export function clearAppExistsCache(): void {
  seen.clear();
}

export function missingApp(res: Response): void {
  res.locals.responseKind = "not_found";
  res.status(404).set("Cache-Control", "no-store").type("text").send("Not found");
}

/** Mount after MCP discovery, icons, OAuth and /open. Never route an unknown MCP
 * path into a tenant. The local /api loopback and dual-use dev host remain available. */
function dedicatedHost(): string | undefined {
  try {
    const resource = new URL(process.env.PAPR_MCP_RESOURCE_URL || "https://mcp.papr.ai/mcp");
    return resource.hostname === new URL(appsPublicUrl()).hostname ? undefined : resource.hostname;
  } catch {
    return undefined;
  }
}

export const separateMcpRoutes: RequestHandler = (req, res, next) => {
  const host = req.get("host")?.split(":")[0]?.toLowerCase().replace(/\.$/, "");
  const dedicated = host && (host === "mcp.papr.ai" || host === dedicatedHost());
  if ((dedicated && req.path !== "/health") || /^\/mcp(?:\/|$)/i.test(req.path)) {
    missingApp(res);
    return;
  }
  next();
};

/** Fixed response categories only. Do not log request paths, query strings, or response content. */
export const logResponseKind: RequestHandler = (req, res, next) => {
  const trace = req.get("x-cloud-trace-context")?.split("/")[0];
  const project = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT;
  const api = req.path.startsWith("/api/");
  const mcp = /^\/mcp(?:\/|$)/.test(req.path);
  const id = randomUUID();
  // 5xx only: keep the error's fixed prefix (before any ":"), so alerts say WHY
  // without logging echoed bodies, paths or ids.
  let reason: string | undefined;
  const json = res.json.bind(res);
  res.json = (body?: unknown) => {
    if (res.statusCode >= 500) reason = errorReason(body);
    return json(body);
  };
  res.once("finish", () => {
    const kind = res.statusCode === 404 ? "not_found" : res.locals.responseKind ?? (mcp ? "mcp" : api ? "api" : null);
    if (!kind) return;
    console.info(JSON.stringify({
      event: "app_host_response", response_kind: kind, http_status: res.statusCode,
      request_id: res.locals.auditId ?? id, bytes: Number(res.getHeader("content-length")) || 0,
      ...(reason ? { error_reason: reason } : {}),
      ...(trace && /^[a-f0-9]{32}$/.test(trace) && project
        ? { "logging.googleapis.com/trace": `projects/${project}/traces/${trace}` } : {}),
    }));
  });
  next();
};

/** "Runtime file-url failed (403): {...}" -> "Runtime file-url failed (403)". */
export function errorReason(body: unknown): string | undefined {
  const raw = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return raw.split(":")[0]
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|\b[0-9a-f]{12,}\b/gi, "#")
    .trim().slice(0, 80);
}
