/** User-selected visibility for integration keys. */
export type IntegrationKeyVaultAudience =
  /** Only on this device: never pushed to the cloud vault, never restored. */
  | "device"
  | "user"
  | "members"
  | "namespace"
  | "org";

export function normalizeIntegrationKeyVaultAudience(
  value?: IntegrationKeyVaultAudience | null,
): IntegrationKeyVaultAudience {
  if (
    value === "device" ||
    value === "namespace" ||
    value === "org" ||
    value === "members"
  ) {
    return value;
  }
  return "user";
}

export function isSharedVaultAudience(
  audience?: IntegrationKeyVaultAudience | null,
): boolean {
  return (
    audience === "namespace" ||
    audience === "org" ||
    audience === "members"
  );
}

/** Cross-org integration keys (shared across all Papr workspaces). */
export const SHARED_ORG_ID = "_shared";

/** Offline / pre-Papr-login vault. */
export const LOCAL_ORG_ID = "_local";

/** User-selected visibility for integration keys. */
export type IntegrationKeyOrgScope = "organization" | "all";

export function isSharedOrgId(organizationId: string): boolean {
  return organizationId.trim() === SHARED_ORG_ID;
}

export function isLocalOrgId(organizationId: string): boolean {
  return organizationId.trim() === LOCAL_ORG_ID;
}

export function resolveIntegrationKeyOrganizationId(input: {
  orgScope?: IntegrationKeyOrgScope;
  organizationId?: string;
  activeOrganizationId?: string | null;
}): string {
  // New keys default to the org the user is in. Only an explicit "all" goes to
  // the shared (all orgs) vault, so a key never lands in other orgs by default.
  if (input.orgScope === "all") {
    return SHARED_ORG_ID;
  }

  const explicit = input.organizationId?.trim();
  if (explicit && !isSharedOrgId(explicit)) {
    return explicit;
  }

  const active = input.activeOrganizationId?.trim();
  if (active && !isSharedOrgId(active) && !isLocalOrgId(active)) {
    return active;
  }

  return LOCAL_ORG_ID;
}
