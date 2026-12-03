/**
 * Mini-app backend manifest (apps/{appId}/backend/manifest.json).
 */

export type AppBackendRuntime = "python" | "node" | "typescript";

export interface AppBackendActionSpec {
  handler: string;
  runtime: AppBackendRuntime;
  /** Linked DB alias for this handler (same as /api/db/* sourceId). Omit → legacy default or params.sourceId. */
  sourceId?: string;
  keys?: string[];
  timeoutMs?: number;
  description?: string;
  /**
   * JSON Schema (object) for the action's params. Lets Claude call the action as a
   * typed tool and lets default cards render a form. Params still arrive as strings.
   */
  input?: AppBackendInputSchema;
  /**
   * What the action does to the world. Claude cards gate `external` behind an
   * explicit approval, and only `read` actions become read-only tools.
   * Omitted → treated as `write`.
   */
  effect?: AppBackendEffect;
  /** Where it runs. `mac` actions start when the publisher's Mac is awake. Default `cloud`. */
  runsOn?: AppBackendRunsOn;
  /**
   * Who may run it (checked by the host before the handler starts):
   * "public" (default) | "members" | "caller" | user-id list. With "caller",
   * SQL scopes rows via `:caller_id`, which the host binds from the sign-in.
   */
  acl?: "public" | "members" | "caller" | string[];
  /**
   * Makes this action a signed webhook: reachable at
   * `https://apps.papr.ai/hooks/{namespaceId}/{slug}/{action}` with no Papr
   * sign-in. Every request must pass `verify` (checked server-side with an owner
   * vault key) before the handler starts. Webhook actions are NOT callable via
   * /api/app/backend in the cloud, and they write only to shared databases.
   */
  webhook?: AppBackendWebhookSpec;
}

export type AppBackendWebhookMethod = "GET" | "POST" | "PUT" | "PATCH";

/**
 * How a webhook request proves it came from the sender.
 *   token        shared secret in a header (or query param), constant-time compared
 *   hmac-sha256  HMAC of the raw body in a header (hex or base64, optional prefix)
 *   github       X-Hub-Signature-256: sha256=<hex>
 *   stripe       Stripe-Signature: t=…,v1=… (timestamp-bound)
 *   slack        X-Slack-Signature: v0=<hex> + X-Slack-Request-Timestamp (timestamp-bound)
 */
export type AppBackendWebhookVerify =
  | { type: "token"; key: string; header?: string; query?: string; prefix?: string }
  | { type: "hmac-sha256"; key: string; header: string; encoding?: "hex" | "base64"; prefix?: string }
  | { type: "github"; key: string }
  | { type: "stripe"; key: string; toleranceSec?: number }
  | { type: "slack"; key: string; toleranceSec?: number };

export interface AppBackendWebhookSpec {
  /** Allowed HTTP methods. Default ["POST"]. */
  methods: AppBackendWebhookMethod[];
  verify: AppBackendWebhookVerify;
  /** Header carrying the sender's delivery id (exposed as PAPR_WEBHOOK_DELIVERY_ID). */
  deliveryIdHeader?: string;
}

export type AppBackendEffect = "read" | "write" | "external";
export type AppBackendRunsOn = "cloud" | "mac";

export interface AppBackendInputField {
  type: "string" | "number" | "integer" | "boolean";
  title?: string;
  description?: string;
  enum?: Array<string | number>;
  default?: string | number | boolean;
  format?: string;
  maxLength?: number;
}

export interface AppBackendInputSchema {
  type: "object";
  properties: Record<string, AppBackendInputField>;
  required?: string[];
}

export interface AppBackendManifest {
  version: 1;
  actions: Record<string, AppBackendActionSpec>;
}

export interface AppBackendRunParams {
  appId: string;
  action: string;
  params?: Record<string, string>;
}

export interface AppBackendRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
