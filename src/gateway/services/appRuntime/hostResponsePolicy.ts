import { randomUUID } from "node:crypto";
import type { RequestHandler, Response } from "express";
import { appsPublicUrl } from "../mcp/config.js";
import { resolvePublishedApp } from "./cloudAppPublishClient.js";

const misses = new Map<string, number>();
const maxMisses = 1024;
const missTtl = 15_000;

/** Only used AFTER access has been denied. Private and absent apps are indistinguishable.
 * Never cache an authenticated result, a successful lookup, a token, or a transport error. */
export async function resolveGate(ns: string, slug: string, session?: string) {
  const key = JSON.stringify([ns, slug]);
  if (!session && (misses.get(key) ?? 0) > Date.now()) return null;
  const app = await resolvePublishedApp(ns, slug, session);
  if (app) misses.delete(key);
  else if (!session && key.length <= 256) {
    if (misses.size >= maxMisses) misses.delete(misses.keys().next().value!);
    misses.set(key, Date.now() + missTtl);
  }
  return app;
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
  res.once("finish", () => {
    const kind = res.statusCode === 404 ? "not_found" : res.locals.responseKind ?? (mcp ? "mcp" : api ? "api" : null);
    if (!kind) return;
    console.info(JSON.stringify({
      event: "app_host_response", response_kind: kind, http_status: res.statusCode,
      request_id: res.locals.auditId ?? id, bytes: Number(res.getHeader("content-length")) || 0,
      ...(trace && /^[a-f0-9]{32}$/.test(trace) && project
        ? { "logging.googleapis.com/trace": `projects/${project}/traces/${trace}` } : {}),
    }));
  });
  next();
};
