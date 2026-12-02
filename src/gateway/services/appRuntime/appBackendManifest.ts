/**
 * Parse and validate apps/{appId}/backend/manifest.json
 */

import * as path from "path";
import type {
  AppBackendActionSpec,
  AppBackendWebhookMethod,
  AppBackendWebhookSpec,
  AppBackendWebhookVerify,
  AppBackendInputField,
  AppBackendInputSchema,
  AppBackendManifest,
  AppBackendRuntime,
} from "../../../core/types/appBackend.js";
import { filterVaultKeyNames } from "../../../core/utils/platformInjectedEnvKeys.js";
import { parseActionAcl } from "./actionAcl.js";

const ALLOWED_RUNTIMES: ReadonlySet<AppBackendRuntime> = new Set([
  "python",
  "node",
  "typescript",
]);

const RUNTIME_HANDLER_EXTENSIONS: Record<
  AppBackendRuntime,
  ReadonlySet<string>
> = {
  python: new Set([".py"]),
  node: new Set([".js", ".mjs", ".cjs"]),
  typescript: new Set([".ts"]),
};

function validateHandlerExtension(
  actionName: string,
  runtime: AppBackendRuntime,
  handler: string,
): void {
  const ext = path.extname(handler).toLowerCase();
  const allowed = RUNTIME_HANDLER_EXTENSIONS[runtime];
  if (!allowed.has(ext)) {
    throw new Error(
      `backend manifest: actions.${actionName}.handler "${handler}" must use extension ${[...allowed].join(", ")} for runtime "${runtime}"`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseActionSpec(
  actionName: string,
  raw: unknown,
): AppBackendActionSpec {
  if (!isRecord(raw)) {
    throw new Error(`backend manifest: actions.${actionName} must be an object`);
  }
  const handler = raw.handler;
  if (typeof handler !== "string" || !handler.trim()) {
    throw new Error(`backend manifest: actions.${actionName}.handler is required`);
  }
  if (handler.includes("..") || handler.startsWith("/")) {
    throw new Error(`backend manifest: actions.${actionName}.handler must be a relative file name`);
  }
  const runtime = raw.runtime;
  if (
    runtime !== "python" &&
    runtime !== "node" &&
    runtime !== "typescript"
  ) {
    throw new Error(
      `backend manifest: actions.${actionName}.runtime must be one of: python, node, typescript`,
    );
  }
  if (!ALLOWED_RUNTIMES.has(runtime)) {
    throw new Error(`backend manifest: unsupported runtime ${String(runtime)}`);
  }
  validateHandlerExtension(actionName, runtime, handler.trim());
  const keys = raw.keys;
  let keyNames: string[] | undefined;
  if (keys !== undefined) {
    if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string" || !k.trim())) {
      throw new Error(`backend manifest: actions.${actionName}.keys must be string[]`);
    }
    keyNames = keys.map((k) => k.trim());
  }
  const timeoutMs = raw.timeoutMs;
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" || timeoutMs < 1_000 || timeoutMs > 600_000)
  ) {
    throw new Error(
      `backend manifest: actions.${actionName}.timeoutMs must be 1000–600000`,
    );
  }
  const description =
    typeof raw.description === "string" ? raw.description : undefined;
  const sourceId =
    typeof raw.sourceId === "string" && raw.sourceId.trim()
      ? raw.sourceId.trim()
      : undefined;
  const input = raw.input === undefined ? undefined : parseInputSchema(actionName, raw.input);
  const effect = raw.effect;
  if (effect !== undefined && effect !== "read" && effect !== "write" && effect !== "external") {
    throw new Error(`backend manifest: actions.${actionName}.effect must be read, write or external`);
  }
  const runsOn = raw.runsOn;
  if (runsOn !== undefined && runsOn !== "cloud" && runsOn !== "mac") {
    throw new Error(`backend manifest: actions.${actionName}.runsOn must be cloud or mac`);
  }
  const acl = parseActionAcl(actionName, raw.acl);
  const webhook = raw.webhook === undefined ? undefined : parseWebhookSpec(actionName, raw.webhook);
  if (webhook) {
    // A webhook has no signed-in caller: only the default "public" acl makes sense,
    // and the request itself is authenticated by `webhook.verify`.
    if (acl !== undefined && acl !== "public") {
      throw new Error(`backend manifest: actions.${actionName}.webhook cannot be combined with acl "${String(acl)}" (webhooks have no signed-in caller)`);
    }
    if (runsOn === "mac") {
      throw new Error(`backend manifest: actions.${actionName}.webhook must run in the cloud (remove runsOn: "mac")`);
    }
    if (keyNames?.includes(webhook.verify.key)) {
      throw new Error(`backend manifest: actions.${actionName}: don't list the webhook secret ${webhook.verify.key} in "keys" — the host checks it and never hands it to the handler`);
    }
  }
  return {
    handler: handler.trim(),
    runtime,
    keys: keyNames,
    timeoutMs,
    description,
    sourceId,
    ...(input ? { input } : {}),
    ...(effect ? { effect } : {}),
    ...(runsOn ? { runsOn } : {}),
    ...(acl ? { acl } : {}),
    ...(webhook ? { webhook } : {}),
  };
}

const WEBHOOK_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH"]);
const VAULT_KEY_RE = /^[A-Z_][A-Z0-9_]{2,127}$/;
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;
const QUERY_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Headers a token may never live in: they carry Papr's own credentials. */
const FORBIDDEN_TOKEN_HEADERS = new Set(["cookie", "x-api-key", "x-session-token", "x-cloud-app-host-key", "host", "content-length"]);

/** Strict parser for `actions.X.webhook`. Unknown fields are errors, not ignored. */
export function parseWebhookSpec(actionName: string, raw: unknown): AppBackendWebhookSpec {
  const where = `backend manifest: actions.${actionName}.webhook`;
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(raw)) {
    if (!["methods", "verify", "deliveryIdHeader"].includes(k)) throw new Error(`${where}: unknown field "${k}"`);
  }
  let methods: AppBackendWebhookMethod[] = ["POST"];
  if (raw.methods !== undefined) {
    if (!Array.isArray(raw.methods) || raw.methods.length === 0 || raw.methods.some((m) => typeof m !== "string" || !WEBHOOK_METHODS.has(m.toUpperCase()))) {
      throw new Error(`${where}.methods must be a non-empty list of GET, POST, PUT, PATCH`);
    }
    methods = [...new Set(raw.methods.map((m) => (m as string).toUpperCase() as AppBackendWebhookMethod))];
  }
  const verify = parseWebhookVerify(`${where}.verify`, raw.verify);
  let deliveryIdHeader: string | undefined;
  if (raw.deliveryIdHeader !== undefined) {
    if (typeof raw.deliveryIdHeader !== "string" || !HEADER_RE.test(raw.deliveryIdHeader)) {
      throw new Error(`${where}.deliveryIdHeader must be a header name`);
    }
    deliveryIdHeader = raw.deliveryIdHeader.toLowerCase();
  }
  return { methods, verify, ...(deliveryIdHeader ? { deliveryIdHeader } : {}) };
}

function parseWebhookVerify(where: string, raw: unknown): AppBackendWebhookVerify {
  if (!isRecord(raw)) {
    throw new Error(`${where} is required: every webhook must be signed (token, hmac-sha256, github, stripe or slack)`);
  }
  const key = raw.key;
  if (typeof key !== "string" || !VAULT_KEY_RE.test(key)) {
    throw new Error(`${where}.key must name an owner vault key (e.g. "SF_HOOK_SECRET")`);
  }
  const allowOnly = (fields: string[]): void => {
    for (const k of Object.keys(raw)) if (!fields.includes(k)) throw new Error(`${where}: unknown field "${k}" for type ${String(raw.type)}`);
  };
  const tolerance = (): number | undefined => {
    const t = raw.toleranceSec;
    if (t === undefined) return undefined;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 30 || t > 900) throw new Error(`${where}.toleranceSec must be 30–900`);
    return t;
  };
  const optPrefix = (): string | undefined => {
    const p = raw.prefix;
    if (p === undefined) return undefined;
    if (typeof p !== "string" || p.length > 32) throw new Error(`${where}.prefix must be a short string`);
    return p;
  };
  switch (raw.type) {
    case "token": {
      allowOnly(["type", "key", "header", "query", "prefix"]);
      const h = raw.header;
      const q = raw.query;
      if (h === undefined && q === undefined) throw new Error(`${where}: token needs "header" (preferred) or "query"`);
      if (h !== undefined && (typeof h !== "string" || !HEADER_RE.test(h) || FORBIDDEN_TOKEN_HEADERS.has(h.toLowerCase()))) {
        throw new Error(`${where}.header must be a custom header name (not ${[...FORBIDDEN_TOKEN_HEADERS].join(", ")})`);
      }
      if (q !== undefined && (typeof q !== "string" || !QUERY_RE.test(q))) throw new Error(`${where}.query must be a parameter name`);
      const prefix = optPrefix();
      return {
        type: "token",
        key,
        ...(typeof h === "string" ? { header: h.toLowerCase() } : {}),
        ...(typeof q === "string" ? { query: q } : {}),
        ...(prefix ? { prefix } : {}),
      };
    }
    case "hmac-sha256": {
      allowOnly(["type", "key", "header", "encoding", "prefix"]);
      const h = raw.header;
      if (typeof h !== "string" || !HEADER_RE.test(h)) throw new Error(`${where}.header is required for hmac-sha256`);
      const enc = raw.encoding;
      if (enc !== undefined && enc !== "hex" && enc !== "base64") throw new Error(`${where}.encoding must be hex or base64`);
      const prefix = optPrefix();
      return { type: "hmac-sha256", key, header: h.toLowerCase(), ...(enc ? { encoding: enc } : {}), ...(prefix ? { prefix } : {}) };
    }
    case "github":
      allowOnly(["type", "key"]);
      return { type: "github", key };
    case "stripe":
    case "slack": {
      allowOnly(["type", "key", "toleranceSec"]);
      const t = tolerance();
      return { type: raw.type, key, ...(t ? { toleranceSec: t } : {}) };
    }
    default:
      throw new Error(`${where}.type must be token, hmac-sha256, github, stripe or slack`);
  }
}

const INPUT_TYPES = new Set(["string", "number", "integer", "boolean"]);

/** Small JSON Schema subset: flat object of scalar fields. Keeps forms and tools predictable. */
export function parseInputSchema(actionName: string, raw: unknown): AppBackendInputSchema {
  const where = `backend manifest: actions.${actionName}.input`;
  if (!isRecord(raw) || raw.type !== "object" || !isRecord(raw.properties)) {
    throw new Error(`${where} must be { "type": "object", "properties": { … } }`);
  }
  const properties: AppBackendInputSchema["properties"] = {};
  for (const [key, field] of Object.entries(raw.properties)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) throw new Error(`${where}: invalid field name "${key}"`);
    if (!isRecord(field) || typeof field.type !== "string" || !INPUT_TYPES.has(field.type)) {
      throw new Error(`${where}.properties.${key}.type must be string, number, integer or boolean`);
    }
    if (field.enum !== undefined && (!Array.isArray(field.enum) || field.enum.some((v) => typeof v !== "string" && typeof v !== "number"))) {
      throw new Error(`${where}.properties.${key}.enum must be a list of strings or numbers`);
    }
    properties[key] = field as unknown as AppBackendInputField;
  }
  const required = raw.required;
  if (required !== undefined && (!Array.isArray(required) || required.some((r) => typeof r !== "string" || !(r in properties)))) {
    throw new Error(`${where}.required must list fields from properties`);
  }
  return { type: "object", properties, ...(required ? { required: required as string[] } : {}) };
}

export function parseAppBackendManifest(raw: unknown): AppBackendManifest {
  if (!isRecord(raw)) {
    throw new Error("backend manifest: root must be an object");
  }
  if (raw.version !== 1) {
    throw new Error("backend manifest: version must be 1");
  }
  const actionsRaw = raw.actions;
  if (!isRecord(actionsRaw) || Object.keys(actionsRaw).length === 0) {
    throw new Error("backend manifest: actions must be a non-empty object");
  }
  const actions: Record<string, AppBackendActionSpec> = {};
  for (const [name, spec] of Object.entries(actionsRaw)) {
    if (!/^[a-z][a-z0-9-]*$/i.test(name)) {
      throw new Error(
        `backend manifest: invalid action name "${name}" (use alphanumeric and hyphens)`,
      );
    }
    actions[name] = parseActionSpec(name, spec);
  }
  return { version: 1, actions };
}

/** All vault key names declared across backend actions (deduped). */
export function collectBackendManifestKeyNames(
  manifest: AppBackendManifest,
): string[] {
  const names = new Set<string>();
  for (const spec of Object.values(manifest.actions)) {
    // Webhook secrets are owner vault keys too: declaring them lets publish
    // put them in requirements (the host resolves them from the owner vault).
    if (spec.webhook) names.add(spec.webhook.verify.key);
    for (const key of spec.keys ?? []) {
      const trimmed = key.trim();
      if (trimmed) {
        names.add(trimmed);
      }
    }
  }
  return filterVaultKeyNames([...names]);
}

export function backendManifestRelativePath(appId: string): string {
  return `apps/${appId}/backend/manifest.json`;
}

export function backendHandlerRelativePath(
  appId: string,
  handlerFile: string,
): string {
  return `apps/${appId}/backend/${handlerFile}`;
}
