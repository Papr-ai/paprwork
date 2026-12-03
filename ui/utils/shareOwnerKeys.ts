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

  // Local reads only, in parallel; nothing is written unless a key needs widening.
  const store = useCustomKeysStore.getState();
  const [me, reqs] = await Promise.all([
    window.electronAPI?.papr?.getProfile?.().catch(() => null),
    fetchAppRequirements(input.appId),
    store.loadKeys(),
  ]);
  // The app runs on the publisher's keys; an Admin who isn't the publisher has nothing to share.
  if (!me?.success || me.profile?.userId?.trim().toLowerCase() !== access.publisherUserId.trim().toLowerCase()) return out;
  const ownerKeyNames = reqs.requirements.filter((r) => r.credentialScope === "owner").map((r) => r.name);
  const plans = planKeyShares({ ownerKeyNames, keys: useCustomKeysStore.getState().keys, target });
  if (plans.length === 0) return out;

  // All keys at once: one local write + one vault push each; the key list reloads once at the end.
  await Promise.all(plans.map(async (plan) => {
    const value = (await store.getKeyValue(plan.keyId)) ?? "";
    if (!value) return void out.refused.push(plan.name); // never skip silently
    try {
      await window.electronAPI.customKeys.update(plan.keyId, {
        value, vaultAudience: plan.nextAudience, vaultAudienceMemberIds: plan.memberIds,
      } as Parameters<typeof window.electronAPI.customKeys.update>[1]); // preload type predates "members"
    } catch {
      return;
    }
    const res = await syncVaultKeyChange({
      name: plan.name, previousAudience: plan.previousAudience, nextAudience: plan.nextAudience,
      targetOrgId: plan.organizationId, mode: "update",
    });
    const clash = res.conflicts?.some((c) => c.name.toUpperCase() === plan.name.toUpperCase());
    (clash ? out.refused : out.shared).push(plan.name);
  }));
  store.invalidate();
  void store.loadKeys({ force: true });
  return out;
}

const n = (k: number) => `${k} ${k === 1 ? "key" : "keys"}`;

/** One short line for the share sheet, or null when nothing changed. */
export function ownerKeyShareNote(r: OwnerKeyShareResult): string | null {
  const parts: string[] = [];
  if (r.shared.length) parts.push(`Shared ${n(r.shared.length)} with people who can install it.`);
  if (r.refused.length) parts.push(`${n(r.refused.length)} couldn't be shared (see Settings → Keys).`);
  return parts.length ? parts.join(" ") : null;
}
