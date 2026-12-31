/**
 * apps.papr.ai Settings › API keys: the browser has no Keychain, so the cloud vault (memory
 * /v1/cloud/vault/*) is the only copy. Same calls the desktop Keys screen makes (customKeys.*,
 * /api/cloud/vault/name-check, /api/vault/sync-key), answered from the vault with the visitor's
 * session. Values are only sent, never read back: a key is added or replaced, not revealed.
 *
 *   vault:list            → CustomKey[] (yours + shared with you; shared ones read-only)
 *   vault:add / vault:update { name, value?, permission, clientAccess, vaultAudience, ... }
 *   vault:delete          { name, vaultAudience?, organizationId? }
 *   vault:name-check      { name, targetOrgId? }
 */
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";

type Row = Record<string, unknown>;
export interface VaultCaller { token: string; userId?: string }

export class VaultError extends Error {
  constructor(message: string, public code = "error", public data: Row = {}) { super(message); }
}

const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const AUDIENCES = new Set(["user", "namespace", "org", "members"]);
/** AI provider sign-ins and Papr's own key are managed elsewhere (Models, sign-in). */
const HIDDEN = /^(PAPR_API_KEY|MCP_.+_OAUTH)$/;
const NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

async function vault(c: VaultCaller, path: string, method = "GET", body?: unknown): Promise<Row> {
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud/vault${path}`, {
    method,
    headers: { "X-Session-Token": c.token, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, 30_000);
  const json = (await res.json().catch(() => ({}))) as Row;
  if (res.status === 401 || res.status === 403) throw new VaultError("Sign in to Papr again.", "unauthorized");
  if (!res.ok) throw new VaultError(typeof json.detail === "string" ? json.detail : "Couldn't reach your key vault. Try again.");
  return json;
}

/** Vault list entry → the desktop's CustomKey (id = name: the vault has one key per name). */
export function toCustomKey(k: Row, userId?: string): Row {
  const owner = s(k.ownerUserId).toLowerCase();
  const mine = !owner || (!!userId && owner === userId.toLowerCase());
  const scope = AUDIENCES.has(s(k.shareScope)) ? s(k.shareScope) : "user";
  const at = s(k.syncedAt) || new Date(0).toISOString();
  return {
    id: s(k.name), name: s(k.name),
    permission: k.permission === "ask" ? "ask" : "always",
    clientAccess: k.clientAccess === "client" ? "client" : "server",
    ...(k.penAccess ? { penAccess: k.penAccess } : {}),
    createdAt: at, updatedAt: at,
    // oauth = a ChatGPT/Claude sign-in pushed by the desktop (memory#920); never offered for overwrite.
    ...(k.source === "oauth" ? { source: "oauth", managedBy: "oauth" } : { source: "manual" }),
    ...(mine
      ? { vaultAudience: scope, vaultOrigin: "local" }
      : { vaultOrigin: "shared", sharedShareScope: scope, sharedOwnerUserId: s(k.ownerUserId), sharedSyncedAt: at }),
  };
}

function entry(p: Row, value: string): Row {
  const audience = AUDIENCES.has(s(p.vaultAudience)) ? s(p.vaultAudience) : "user";
  const members = Array.isArray(p.vaultAudienceMemberIds) ? p.vaultAudienceMemberIds.map(s).filter(Boolean) : [];
  const target = p.orgScope === "organization" ? s(p.organizationId) : "";
  return {
    name: s(p.name).toUpperCase(), value, source: "manual",
    clientAccess: p.clientAccess === "client" ? "client" : "server",
    shareScope: audience,
    permission: p.permission === "ask" ? "ask" : "always_allow",
    ...(p.penAccess ? { penAccess: s(p.penAccess) } : {}),
    ...(audience === "members" && members.length ? { allowedUserIds: members } : {}),
    ...(target ? { targetOrgId: target } : {}),
  };
}

/** Same sentence the desktop shows for a refused share (KeySheet syncWithAlerts). */
function conflictMessage(out: Row, name: string): string | null {
  const c = ((out.conflicts as Row[]) ?? []).find((x) => s(x.name).toUpperCase() === name);
  if (!c) return null;
  if (c.reason === "papr_credential_not_allowed") return "That name is reserved for Papr. Pick another.";
  if (c.reason === "name_taken" || !c.reason) return `A teammate already shares a key named ${name} in this org. Give yours a different name.`;
  return "Not saved: your org doesn't allow sharing this key that widely.";
}

export async function runVault(c: VaultCaller, type: string, p: Row): Promise<unknown> {
  if (type === "vault:list") {
    const out = await vault(c, "/keys?scope=context");
    return ((out.keys as Row[]) ?? []).filter((k) => !HIDDEN.test(s(k.name))).map((k) => toCustomKey(k, c.userId));
  }
  if (type === "vault:context") return { organizationId: null, isLocalVault: false };
  if (type === "vault:add" || type === "vault:update") {
    const name = s(p.name).toUpperCase();
    if (!NAME.test(name)) throw new VaultError("Use capital letters, numbers and underscores, starting with a letter.", "invalid_name");
    const value = s(p.value);
    // Changing who can use a key re-writes it, so the vault needs the value again.
    if (!value) throw new VaultError(type === "vault:add" ? "Paste the key." : "Paste the key again to save changes.", "value_required");
    const out = await vault(c, "/sync", "POST", { scope: "user", keys: [entry({ ...p, name }, value)] });
    const refused = conflictMessage(out, name);
    if (refused) throw new VaultError(refused, "conflict");
    return { success: true };
  }
  if (type === "vault:delete") {
    const name = s(p.name).toUpperCase();
    if (!NAME.test(name)) throw new VaultError("Unknown key.", "invalid_name");
    const shareScope = AUDIENCES.has(s(p.vaultAudience)) ? s(p.vaultAudience) : undefined;
    const target = s(p.organizationId);
    const out = await vault(c, "/delete", "POST", { keys: [{ name, ...(shareScope ? { shareScope } : {}), ...(target ? { targetOrgId: target } : {}) }] });
    // Memory leaves a key it refused (someone else owns it) out of both lists; gone already is fine.
    const has = (k: unknown) => Array.isArray(out[k as string]) && (out[k as string] as unknown[]).map(s).map((n) => n.toUpperCase()).includes(name);
    if (!has("deleted") && !has("not_found") && !has("notFound")) {
      throw new VaultError(`Only the teammate who shared ${name} can delete it.`, "not_owner");
    }
    return { success: true };
  }
  if (type === "vault:name-check") {
    const q = new URLSearchParams({ name: s(p.name).toUpperCase() });
    if (s(p.targetOrgId)) q.set("target_org_id", s(p.targetOrgId));
    return vault(c, `/name-check?${q}`);
  }
  return null;
}
