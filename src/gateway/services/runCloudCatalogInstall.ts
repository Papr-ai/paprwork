/**
 * Single install entry for Community / Team catalog apps.
 * Used by POST /api/cloud/install and install_cloud_app agent tool.
 */

import type { CommunityCatalogScope } from "../../core/types/communityCatalog.js";
import type { CloudAppInstallMode } from "../../core/types/cloudAppLineage.js";
import {
  browseScopeFromCatalogScope,
  catalogScopeFromBrowseScope,
  getCloudCatalogInstallModeOptions,
  requiresInstallModeChoice,
  resolveOneInstallSelection,
  effectiveInstallCatalogScope,
} from "../../core/utils/cloudCatalogInstallPolicy.js";
import {
  getCloudAppInstallService,
  type CloudAppInstallInput,
  type CloudAppInstallResult,
} from "./CloudAppInstallService.js";

export class CloudCatalogInstallChoiceRequiredError extends Error {
  readonly code = "install_mode_choice_required";
  readonly catalogScope: CommunityCatalogScope;
  readonly namespaceId: string;
  readonly slug: string;
  readonly visibility?: string;
  readonly options: ReturnType<typeof getCloudCatalogInstallModeOptions>;

  constructor(input: {
    catalogScope: CommunityCatalogScope;
    namespaceId: string;
    slug: string;
    visibility?: string;
    codeInstallable: boolean;
  }) {
    const options = getCloudCatalogInstallModeOptions(input);
    // Community apps now reach this too, so the wording cannot assume a team.
    // It also cannot describe track as a shared database: on a community app
    // collaborate means own data plus an upstream code link, and the agent
    // relays this sentence to the user. The scope-correct phrasing is already
    // in `options`, so read it from there rather than restating it.
    const kind = input.catalogScope === "global" ? "Community app" : "Team app";
    const choices = options
      .map(
        (option) =>
          `mode "${option.mode}" with installDbPolicy "${option.installDbPolicy}" (${option.label} — ${option.description})`,
      )
      .join(" or ");
    super(
      `${kind} "${input.slug}" requires a copy vs collaborate choice. Ask the user, then call install_cloud_app with ${choices}.`,
    );
    this.name = "CloudCatalogInstallChoiceRequiredError";
    this.catalogScope = input.catalogScope;
    this.namespaceId = input.namespaceId;
    this.slug = input.slug;
    this.visibility = input.visibility;
    this.options = options;
  }
}

export interface RunCloudCatalogInstallInput {
  namespaceId: string;
  slug: string;
  mode?: CloudAppInstallMode;
  /** DATA policy from the install modal (team track can be private or shared). */
  installDbPolicy?: import("./cloudInstallDbPolicy.js").InstallDbPolicy;
  shareToken?: string;
  catalogScope?: CommunityCatalogScope | "community" | "team";
  visibility?: string;
  /** When known — drives fork vs collaborate gating. Defaults true for agent installs. */
  codeInstallable?: boolean;
  /** Name for the new app; defaults to the publisher's title. */
  title?: string;
  /** Catalog flag: false for team / specific-people shares (not in Community). */
  communityCatalogListed?: boolean;
}

/**
 * Who the source app is shared with, from the catalog entry. Team visibility is
 * a team app; a listed public app in the global catalog is Community; anything
 * else reachable by a signed-in installer (public_read but unlisted, allowlist)
 * is a specific-people share.
 */
export function resolveSourceAudience(input: {
  visibility?: string;
  catalogScope?: string;
  communityCatalogListed?: boolean;
}): "team" | "people" | "community" | undefined {
  const v = input.visibility;
  if (!v) return undefined;
  if (v === "team" || v.startsWith("team_")) return "team";
  if (v === "link_read" || v === "link_read_write") return undefined;
  if (v === "public_read") {
    return input.communityCatalogListed === false ? "people" : "community";
  }
  return undefined;
}

function normalizeCatalogScope(
  scope: RunCloudCatalogInstallInput["catalogScope"],
): CommunityCatalogScope | undefined {
  if (scope === "community") {
    return "global";
  }
  if (scope === "team") {
    return "namespace";
  }
  return scope;
}

export function buildCloudCatalogInstallInput(
  input: RunCloudCatalogInstallInput,
): CloudAppInstallInput {
  const requestedScope = normalizeCatalogScope(input.catalogScope);
  // A public app opened from Team Apps installs like it does from Community.
  const catalogScope = requestedScope
    ? effectiveInstallCatalogScope(requestedScope, input.visibility)
    : requestedScope;
  const codeInstallable = input.codeInstallable !== false;
  const policyInput = {
    catalogScope: catalogScope ?? "global",
    visibility: input.visibility,
    codeInstallable,
  };

  // v5: one Install. Without an explicit mode every installable copy stays
  // linked to the original, with data chosen by the catalog (see
  // resolveOneInstallSelection). An explicit "fork" still installs a detached
  // copy for older callers; CloudCatalogInstallChoiceRequiredError is no
  // longer thrown.
  const one = resolveOneInstallSelection(policyInput);
  const mode = input.mode ?? one.mode;
  const installDbPolicy =
    input.installDbPolicy ?? (input.mode === undefined ? one.installDbPolicy : undefined);

  return {
    namespaceId: input.namespaceId,
    slug: input.slug,
    mode,
    ...(installDbPolicy ? { installDbPolicy } : {}),
    shareToken: input.shareToken,
    // Forward the defaulted scope, not the raw one. Both entry points (the
    // /api/cloud/install route and the install_cloud_app tool) accept
    // catalogScope as optional, and an absent scope read as "namespace" is the
    // unsafe half of the guess: resolveInstallDbPolicy would attach the
    // publisher's primary database to a community app. Unknown means we were
    // not told, so take the community reading — own data plus a code link.
    catalogScope: policyInput.catalogScope,
    visibility: input.visibility,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    sourceAudience: resolveSourceAudience({
      visibility: input.visibility,
      catalogScope: policyInput.catalogScope,
      communityCatalogListed: input.communityCatalogListed,
    }),
  };
}

export async function runCloudCatalogInstall(
  input: RunCloudCatalogInstallInput,
): Promise<CloudAppInstallResult> {
  const installInput = buildCloudCatalogInstallInput(input);
  const result = await getCloudAppInstallService().installApp(installInput);
  // The owner's "Mine" keys are shared with people who can install the app;
  // pull them now so the new copy runs on first open, not after the next sync.
  void import("./VaultSyncService.js")
    .then(({ getVaultSyncService }) => getVaultSyncService()?.pullSharedKeys())
    .catch(() => undefined);
  return result;
}

export {
  browseScopeFromCatalogScope,
  catalogScopeFromBrowseScope,
  getCloudCatalogInstallModeOptions,
  requiresInstallModeChoice,
};
