/**
 * Signed webhooks into published app backend actions (apps.papr.ai only).
 *
 *   POST https://apps.papr.ai/hooks/{namespaceId}/{slug}/{action}
 *
 * The action must declare `webhook` in backend/manifest.json. Order of checks:
 *   1. shape of the URL, method, body size, host-side rate limits
 *   2. memory verifies the signature with the PUBLISHER's vault secret (the
 *      secret never reaches this process) and returns a 5-minute grant scoped
 *      to this one app
 *   3. the handler runs with owner-backend access: shared DBs through the
 *      proxy, owner keys only, no caller (per-user DBs and :caller_id refuse)
 *   4. the delivery is marked done (dedupe) or released for the sender's retry
 *
 * Mounted BEFORE the global JSON parser: signatures are over the exact bytes.
 * Responses never explain a refusal beyond the status code.
 */

import express, { type Express, type Request, type Response } from "express";
import type { AppBackendRunResult } from "../../../core/types/appBackend.js";
import type { WebhookRunInput } from "./CloudAppBackendService.js";
import {
  completeRuntimeWebhook,
  verifyRuntimeWebhook,
  type RuntimeWebhookVerifyResult,
} from "./memoryRuntimeClient.js";
import type { AppRuntimeRouteAuth } from "./types.js";

export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
const MAX_HEADERS = 100;
const MAX_HEADER_VALUE = 8 * 1024;
const MAX_QUERY_PARAMS = 50;
const MAX_RESPONSE_BYTES = 64 * 1024;

const NS_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SLUG_RE = /^[a-z0-9-]{2,64}$/;
const ACTION_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

/** Never forwarded to memory or the handler: Papr's own credentials and proxy noise. */
const DROP_HEADERS = new Set([
  "cookie",
  "x-api-key",
  "x-session-token",
  "x-cloud-app-host-key",
  "proxy-authorization",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "x-cloud-trace-context",
  "traceparent",
  "via",
]);

/** Also hidden from the handler (memory may still need them to verify). */
const HANDLER_HIDDEN_HEADERS = new Set(["authorization"]);

// ── host-side rate limits (fixed 60s windows, in-process) ──────────────────

const WINDOW_MS = 60_000;
export const PER_HOOK_LIMIT = 300;
export const PER_IP_LIMIT = 600;
const windows = new Map<string, { start: number; count: number }>();

export function takeRateLimit(key: string, limit: number, now = Date.now()): boolean {
  const w = windows.get(key);
  if (!w || now - w.start >= WINDOW_MS) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 50_000) {
      for (const [k, v] of windows) if (now - v.start >= WINDOW_MS) windows.delete(k);
    }
    return true;
  }
  w.count += 1;
  return w.count <= limit;
}

export function resetWebhookRateLimitsForTests(): void {
  windows.clear();
}

// ── request shaping ────────────────────────────────────────────────────────

export function forwardableHeaders(raw: Request["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [name, value] of Object.entries(raw)) {
    const key = name.toLowerCase();
    if (DROP_HEADERS.has(key) || value === undefined) continue;
    const v = Array.isArray(value) ? value.join(", ") : String(value);
    if (v.length > MAX_HEADER_VALUE) continue;
    out[key] = v;
    if (++n >= MAX_HEADERS) break;
  }
  return out;
}

export function handlerHeaders(
  forwarded: Record<string, string>,
  tokenHeader?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(forwarded)) {
    if (HANDLER_HIDDEN_HEADERS.has(k) || (tokenHeader && k === tokenHeader)) continue;
    out[k] = v;
  }
  return out;
}

export function flatQuery(raw: Request["query"], dropParam?: string): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string" || k === dropParam) continue;
    out[k] = v.slice(0, MAX_HEADER_VALUE);
    if (++n >= MAX_QUERY_PARAMS) break;
  }
  return out;
}

function deny(res: Response, status: number): void {
  const text: Record<number, string> = {
    400: "Bad request",
    401: "Unauthorized",
    404: "Not found",
    405: "Method not allowed",
    409: "Delivery in progress",
    413: "Payload too large",
    429: "Too many requests",
  };
  res.status(status).type("text/plain").send(text[status] ?? "Webhook unavailable");
}

/** stdout → response: JSON if it parses, else text. Capped; stderr never returned. */
export function webhookResponseBody(result: AppBackendRunResult): { json?: unknown; text?: string } {
  const out = (result.stdout ?? "").trim();
  if (!out) return { json: { ok: true } };
  const capped = out.length > MAX_RESPONSE_BYTES ? out.slice(0, MAX_RESPONSE_BYTES) : out;
  try {
    return { json: JSON.parse(capped) };
  } catch {
    return { text: capped };
  }
}

// ── route ──────────────────────────────────────────────────────────────────

export interface WebhookRouteDeps {
  /** Run the action with the verified request (CloudAppBackendService.runAction underneath). */
  run(input: {
    auth: AppRuntimeRouteAuth;
    verified: RuntimeWebhookVerifyResult;
    action: string;
    webhook: WebhookRunInput;
  }): Promise<AppBackendRunResult>;
  verify?: typeof verifyRuntimeWebhook;
  complete?: typeof completeRuntimeWebhook;
}

export function registerWebhookRoutes(app: Express, deps: WebhookRouteDeps): void {
  const verify = deps.verify ?? verifyRuntimeWebhook;
  const complete = deps.complete ?? completeRuntimeWebhook;
  const raw = express.raw({ type: () => true, limit: WEBHOOK_MAX_BODY_BYTES });

  const handle = async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const { namespaceId, slug, action } = req.params as Record<string, string>;
    if (!NS_RE.test(namespaceId ?? "") || !SLUG_RE.test(slug ?? "") || !ACTION_RE.test(action ?? "")) {
      deny(res, 404);
      return;
    }
    const hookKey = `${namespaceId}/${slug}/${action}`;
    if (!takeRateLimit(`ip:${req.ip}`, PER_IP_LIMIT) || !takeRateLimit(`hook:${hookKey}`, PER_HOOK_LIMIT)) {
      res.setHeader("Retry-After", "60");
      deny(res, 429);
      return;
    }

    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const headers = forwardableHeaders(req.headers);
    const started = Date.now();

    let verified: RuntimeWebhookVerifyResult;
    try {
      const out = await verify({
        namespaceId,
        slug,
        action,
        method: req.method.toUpperCase(),
        headers,
        query: flatQuery(req.query),
        body,
      });
      if (!out.ok) {
        const status = [401, 404, 405, 413].includes(out.status) ? out.status : 503;
        console.warn(`[Webhook] ${hookKey} refused (${out.status})`);
        deny(res, status);
        return;
      }
      verified = out.result;
    } catch (err) {
      console.error(`[Webhook] ${hookKey} verify failed:`, (err as Error).message);
      deny(res, 503);
      return;
    }

    if (verified.duplicate) {
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }
    if (verified.inFlight) {
      res.setHeader("Retry-After", "30");
      deny(res, 409);
      return;
    }

    const auth: AppRuntimeRouteAuth = { namespaceId, slug, webhookGrant: verified.grant };
    let ok = false;
    try {
      const result = await deps.run({
        auth,
        verified,
        action,
        webhook: {
          method: req.method.toUpperCase(),
          // Signature headers are fine to pass on; bearer/credential headers are not.
          headers: handlerHeaders(headers),
          query: flatQuery(req.query),
          body,
          ...(verified.deliveryId ? { deliveryId: verified.deliveryId } : {}),
        },
      });
      ok = result.exitCode === 0;
      console.info(
        `[Webhook] ${hookKey} exit=${result.exitCode} ${Date.now() - started}ms` +
          (verified.deliveryId ? ` delivery=${verified.deliveryId.slice(0, 64)}` : ""),
      );
      if (!ok) {
        if (result.stderr) console.warn(`[Webhook] ${hookKey} stderr: ${result.stderr.slice(0, 2000)}`);
        res.status(500).type("text/plain").send("Handler failed");
        return;
      }
      const out = webhookResponseBody(result);
      if (out.json !== undefined) res.status(200).json(out.json);
      else res.status(200).type("text/plain").send(out.text ?? "");
    } catch (err) {
      const status = (err as { status?: number }).status;
      console.error(`[Webhook] ${hookKey} run failed:`, (err as Error).message);
      deny(res, status === 403 || status === 404 ? 404 : 500);
    } finally {
      void complete(verified.grant, ok).catch((e: Error) =>
        console.warn(`[Webhook] ${hookKey} complete failed: ${e.message}`),
      );
    }
  };

  const route = "/hooks/:namespaceId/:slug/:action";
  app.all(route, (req, res, next) => {
    if (!["GET", "POST", "PUT", "PATCH"].includes(req.method)) {
      deny(res, 405);
      return;
    }
    raw(req, res, (err?: unknown) => {
      if (err) {
        const type = (err as { type?: string }).type;
        deny(res, type === "entity.too.large" ? 413 : 400);
        return;
      }
      void handle(req, res).catch(next);
    });
  });
}
