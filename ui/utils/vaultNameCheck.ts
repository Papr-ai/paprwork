/**
 * "Is this key name free in my org's vault?" — asked while you type a new key's name.
 *
 * The cloud answers with who owns a *shared* key by that name and whether you can
 * already use it. A teammate's private key never shows up here (the server reports
 * the name as free), so nobody learns that someone privately holds a key.
 * Values are never part of this.
 */
import { getGatewayHttpBase } from "./gatewayHttpBase";

export interface VaultNameCheck {
  name: string;
  status: "free" | "mine" | "taken";
  ownerUserId?: string;
  shareScope?: string;
  youHaveAccess?: boolean;
}

/** One check per name. Null when offline / signed out: the sheet then behaves as before. */
export async function checkVaultName(name: string, targetOrgId?: string, signal?: AbortSignal): Promise<VaultNameCheck | null> {
  const n = name.trim().toUpperCase();
  if (!n) return null;
  const q = new URLSearchParams({ name: n });
  if (targetOrgId) q.set("target_org_id", targetOrgId);
  try {
    const res = await fetch(`${getGatewayHttpBase()}/api/cloud/vault/name-check?${q}`, { signal });
    if (!res.ok) return null;
    const j = (await res.json()) as Partial<VaultNameCheck>;
    if (j.status !== "free" && j.status !== "mine" && j.status !== "taken") return null;
    return { name: n, status: j.status, ownerUserId: j.ownerUserId, shareScope: j.shareScope, youHaveAccess: !!j.youHaveAccess };
  } catch {
    return null;
  }
}

/** First free `NAME_2`, `NAME_3`… not already used by one of your keys. */
export function suggestFreeName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((t) => t.toUpperCase()));
  const base = name.toUpperCase().replace(/_\d+$/, "");
  for (let i = 2; i < 100; i++) {
    const next = `${base}_${i}`;
    if (!used.has(next)) return next;
  }
  return `${base}_${Date.now() % 10000}`;
}

export type NameNotice =
  | { kind: "none" }
  | { kind: "yours"; keyId: string }
  | { kind: "use-theirs"; owner: string; keyId?: string }
  | { kind: "ask-or-rename"; owner: string; ownerUserId: string; suggestion: string };

/**
 * What the sheet shows under the name. Only a *shared* name owned by someone else
 * matters: a private key by the same name is allowed (only one shared key per name
 * per org), so the user only has to pick another name when they want to share theirs.
 */
export function nameNotice(input: {
  check: VaultNameCheck | null;
  ownerName: (userId?: string) => string;
  sharedWithMeKeyId?: string;
  myKeyNames: Iterable<string>;
  /** Your own key with exactly this name (checked locally, instantly). Saving would overwrite it. */
  myKeyIdWithName?: string;
}): NameNotice {
  const { check } = input;
  if (input.myKeyIdWithName) return { kind: "yours", keyId: input.myKeyIdWithName };
  if (!check || check.status !== "taken" || !check.ownerUserId) return { kind: "none" };
  const owner = input.ownerName(check.ownerUserId);
  if (check.youHaveAccess) return { kind: "use-theirs", owner, keyId: input.sharedWithMeKeyId };
  return { kind: "ask-or-rename", owner, ownerUserId: check.ownerUserId, suggestion: suggestFreeName(check.name, input.myKeyNames) };
}

/** Ask the owner to share their key with you. A normal Papr ask (they see it in Focus). */
export async function askOwnerToShare(input: { ownerUserId: string; keyName: string }): Promise<boolean> {
  try {
    const res = await fetch(`${getGatewayHttpBase()}/api/vault/ask-share`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return res.ok;
  } catch {
    return false;
  }
}
