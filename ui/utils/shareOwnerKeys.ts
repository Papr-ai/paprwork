/**
 * After the owner saves Share: give everyone who can install the app the
 * owner's "Mine" keys (Settings → Keys → Who can use it), so installs work
 * without pinging the owner. Plan: shareOwnerKeysModel.
 */

import type { AppAccess } from "./appRolesModel";
import { fetchAppRequirements } from "./cloudAppRequirementsApi";
import { keyShareTarget, planKeyShares } from "./shareOwnerKeysModel";
import { syncVaultKeyChange } from "./vaultPullShared";
import { useCustomKeysStore } from "../stores/customKeysStore";

export interface OwnerKeyShareResult {
  shared: string[];
  /** Saved on this Mac but the vault refused to share (name taken, org policy). */
  refused: string[];
}

export async function shareOwnerKeysWithInstallers(input: {
  appId: string;
  access: Pick<AppAccess, "workspaceRole" | "grants" | "publisherUserId" | "audiences">;
  members?: Array<{ userId: string; email?: string }>;
}): Promise<OwnerKeyShareResult> {
  const out: OwnerKeyShareResult = { shared: [], refused: [] };
  const { access } = input;
  const target = keyShareTarget({
    // A workspace role that can't open the app yet doesn't count.
    workspaceRole: access.audiences?.workspace === false ? "none" : access.workspaceRole,
    grants: access.grants,
    publisherUserId: access.publisherUserId,
    members: input.members,
  });
  if (!target.team && target.userIds.length === 0) return out;
  // The app runs on the publisher's keys; an Admin who isn't the publisher has nothing to share.
  const me = await window.electronAPI?.papr?.getProfile?.().catch(() => null);
  if (!me?.success || me.profile?.userId?.trim().toLowerCase() !== access.publisherUserId.trim().toLowerCase()) return out;

  const { requirements } = await fetchAppRequirements(input.appId);
  const ownerKeyNames = requirements.filter((r) => r.credentialScope === "owner").map((r) => r.name);
  if (ownerKeyNames.length === 0) return out;

  const store = useCustomKeysStore.getState();
  await store.loadKeys({ force: true });
  const plans = planKeyShares({ ownerKeyNames, keys: useCustomKeysStore.getState().keys, target });

  for (const plan of plans) {
    // Moving a key between vaults re-writes it, so the value travels along (same as KeySheet).
    const value = (await store.getKeyValue(plan.keyId)) ?? "";
    if (!value) continue;
    const ok = await store.updateKey(plan.keyId, {
      value,
      vaultAudience: plan.nextAudience,
      vaultAudienceMemberIds: plan.memberIds,
    });
    if (!ok) continue;
    const res = await syncVaultKeyChange({
      name: plan.name,
      previousAudience: plan.previousAudience,
      nextAudience: plan.nextAudience,
      targetOrgId: plan.organizationId,
      mode: "update",
    });
    const clash = res.conflicts?.some((c) => c.name.toUpperCase() === plan.name.toUpperCase());
    (clash ? out.refused : out.shared).push(plan.name);
  }
  return out;
}

/** One line for the share sheet, or null when nothing changed. */
export function ownerKeyShareNote(r: OwnerKeyShareResult): string | null {
  const parts: string[] = [];
  if (r.shared.length) {
    parts.push(`Shared ${r.shared.join(", ")} with people who can install it, so their copy runs on your ${r.shared.length === 1 ? "key" : "keys"}.`);
  }
  if (r.refused.length) {
    parts.push(`Couldn't share ${r.refused.join(", ")}: a teammate owns that name or your org doesn't allow it. Check Settings → Keys.`);
  }
  return parts.length ? parts.join(" ") : null;
}
