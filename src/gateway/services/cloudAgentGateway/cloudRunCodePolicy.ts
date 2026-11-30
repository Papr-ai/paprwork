/**
 * Where this cloud run's changes go (set once per run from the caller's role):
 *   main     — Maintainer / Admin / publisher: code and schema go live
 *   proposal — Contributor: code AND schema changes become a proposal (#1188)
 *   none     — Viewer, or a run that didn't say
 *
 * A Contributor's schema change can't run on the team's database (their token
 * only reads and writes rows), so it is written into the app folder at the same
 * repo path a desktop proposal uses — databases/{slug}/migrations/ — and the
 * proposal diff carries it. The owner tests it on a copy when reviewing, and
 * Accept applies it to the team's data, exactly like a desktop proposal.
 */
import * as path from "node:path";

import { getPaprRoot } from "../../../core/utils/paprRoot.js";
import { registrySlugFromLocalPath } from "../DatabaseRegistryService.js";

let codePush: "main" | "proposal" | "none" = "none";
let runAppId: string | null = null;

export function setCloudRunCodePolicy(push: string | undefined, appId: string | undefined): void {
  codePush = push === "main" || push === "proposal" ? push : "none";
  runAppId = appId?.trim() || null;
}

export function cloudRunCodePush(): "main" | "proposal" | "none" {
  return codePush;
}

/**
 * Proposal run: the folder (with a migrations/ child) where a new migration for
 * this database goes, inside the app so the proposal carries it. null otherwise.
 */
export function proposalMigrationRoot(dbPath: string, paprRoot = getPaprRoot()): string | null {
  if (codePush !== "proposal" || !runAppId) return null;
  const slug = registrySlugFromLocalPath(dbPath);
  if (!slug) return null;
  // Same slug the per-app repo uses (databases/{slug}/migrations/, cloned into the app folder).
  return path.join(paprRoot, "apps", runAppId, "databases", slug);
}

export function resetCloudRunCodePolicyForTests(): void {
  codePush = "none";
  runAppId = null;
}
