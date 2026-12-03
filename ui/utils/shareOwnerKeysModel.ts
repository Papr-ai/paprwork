/**
 * "Mine" keys follow the app: people who can install the app (Contributor and
 * up — Viewers only use the live app, which already runs on the owner's keys)
 * get the owner's "Mine" keys in the vault (Settings → Keys → Who can use it),
 * so their installed copy works without asking the owner for each key.
 *
 * Only ever widens access: never narrows or un-shares a key. Pure logic.
 */

import type { IntegrationKeyVaultAudience } from "../constants/integrationKeyVaultAudience";
import type { CustomKey } from "../types/settings";
import { rank, type AccessGrant, type AppRole } from "./appRolesModel";

/** Lowest role that can install the app's code (and so runs it on its own keys). */
export const INSTALL_ROLE: AppRole = "contributor";

export interface KeyShareTarget {
  /** Everyone in the workspace can install: share with the team. */
  team: boolean;
  /** Named people (user ids, lowercased) who can install. */
  userIds: string[];
}

export interface KeySharePlan {
  keyId: string;
  name: string;
  organizationId?: string;
  previousAudience: IntegrationKeyVaultAudience;
  nextAudience: IntegrationKeyVaultAudience;
  memberIds: string[];
}

/** Who should be able to use the app's "Mine" keys, from who can install it. */
export function keyShareTarget(input: {
  workspaceRole: AppRole;
  grants: AccessGrant[];
  publisherUserId: string;
  /** Workspace members: maps email grants to ids, and anyone not listed is skipped. */
  members?: Array<{ userId: string; email?: string }>;
}): KeyShareTarget {
  const byEmail = new Map<string, string>();
  for (const m of input.members ?? []) {
    if (m.email) byEmail.set(m.email.trim().toLowerCase(), m.userId.trim().toLowerCase());
  }
  const pub = input.publisherUserId.trim().toLowerCase();
  // Only people in this workspace: an outside grant never gets the owner's keys.
  const inWorkspace = new Set((input.members ?? []).map((m) => m.userId.trim().toLowerCase()));
  const ids = new Set<string>();
  for (const g of input.grants) {
    if (rank(g.role) < rank(INSTALL_ROLE)) continue;
    const id = g.userId?.trim().toLowerCase() || (g.email ? byEmail.get(g.email.trim().toLowerCase()) : undefined);
    if (id && id !== pub && inWorkspace.has(id)) ids.add(id);
  }
  return { team: rank(input.workspaceRole) >= rank(INSTALL_ROLE), userIds: [...ids].sort() };
}

/** Keys whose "Who can use it" has to widen so installers can use them. */
export function planKeyShares(input: {
  ownerKeyNames: string[];
  keys: CustomKey[];
  target: KeyShareTarget;
}): KeySharePlan[] {
  const { target } = input;
  if (!target.team && target.userIds.length === 0) return [];
  const plans: KeySharePlan[] = [];
  for (const raw of new Set(input.ownerKeyNames.map((n) => n.trim().toUpperCase()))) {
    // Only my own copy: a teammate's shared key isn't mine to re-share, one the
    // cloud refused to share (name owned by someone else) can't be, and a
    // signed-in (OAuth) account stays personal.
    const key = input.keys.find(
      (k) => k.name.toUpperCase() === raw && k.vaultOrigin !== "shared" && !k.vaultShareBlocked && k.managedBy !== "oauth",
    );
    if (!key) continue;
    const current: IntegrationKeyVaultAudience = key.vaultAudience ?? "user";
    if (current === "org" || current === "namespace") continue; // already reaches the team
    const base = { keyId: key.id, name: key.name, organizationId: key.organizationId, previousAudience: current };
    if (target.team) {
      plans.push({ ...base, nextAudience: "namespace", memberIds: [] });
      continue;
    }
    const have = current === "members" ? key.vaultAudienceMemberIds ?? [] : [];
    const haveSet = new Set(have.map((id) => id.toLowerCase()));
    const missing = target.userIds.filter((id) => !haveSet.has(id));
    if (missing.length === 0) continue;
    plans.push({ ...base, nextAudience: "members", memberIds: [...have, ...missing] });
  }
  return plans;
}
