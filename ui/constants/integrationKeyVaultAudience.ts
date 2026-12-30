export type IntegrationKeyVaultAudience =
  | "device"
  | "user"
  | "members"
  | "namespace"
  | "org";

export const VAULT_AUDIENCE_LABELS: Record<
  IntegrationKeyVaultAudience,
  { label: string; hint: string }
> = {
  device: {
    label: "This device only",
    hint: "Stays on this Mac. Not backed up: if you reset this Mac, the key is gone",
  },
  user: {
    label: "Only me",
    hint: "Private to you. Backed up to your cloud vault and restored on your other devices",
  },
  members: {
    label: "Selected members",
    hint: "Shared with specific workspace members you choose",
  },
  namespace: {
    label: "Team",
    hint: "Shared with everyone on your team (namespace vault)",
  },
  org: {
    label: "Organization",
    hint: "Shared with all members of this organization",
  },
};

export function formatVaultAudienceLabel(
  audience?: IntegrationKeyVaultAudience | null,
): string {
  if (
    audience === "device" ||
    audience === "members" ||
    audience === "namespace" ||
    audience === "org"
  ) {
    return VAULT_AUDIENCE_LABELS[audience].label;
  }
  return VAULT_AUDIENCE_LABELS.user.label;
}

export function isSharedVaultAudience(
  audience?: IntegrationKeyVaultAudience | null,
): boolean {
  return (
    audience === "members" ||
    audience === "namespace" ||
    audience === "org"
  );
}
