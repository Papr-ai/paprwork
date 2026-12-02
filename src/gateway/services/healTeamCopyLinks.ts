/**
 * Team copies follow the publisher's data links.
 *
 * Updates used to only ADD links, so a bad local link could never be fixed by
 * the publisher: 2026-12, a teammate's GTM Gap Audit Report had a second
 * "audit" link pointing at another team app's database. Every read failed
 * ("the cloud returned a different database than this team copy uses") and
 * Get updates said "Up to date".
 *
 * On a copy on the team's shared data, a link that gives one of the
 * publisher's link names to a different database is never right. This drops
 * those links, comparing against the Live copy (the publisher's files as last
 * pulled). Links the publisher doesn't name at all are left alone, and copies
 * on their own data are never touched.
 */
import { promises as fs } from "fs";
import path from "path";
import { parseCloudAppLineageFile } from "../../core/utils/cloudAppLineage.js";
import { getPaprAppsRoot } from "../../core/utils/paprRoot.js";
import { CLOUD_LINEAGE_FILENAME } from "./CloudAppLineageService.js";
import { conflictingTeamSources, dataSourcesWithout } from "./cloudSync/proposalFileMerge.js";
import { getDatabaseRegistryService } from "./DatabaseRegistryService.js";
import { liveCodeDir } from "./liveCode/liveCodeCopy.js";

export interface TeamCopyLinkFix {
  appId: string;
  dropped: Array<{ alias?: string; dbId?: string }>;
}

/**
 * Draft check for one copy: a database this copy created (registry schema
 * owner = this app) is the collaborator's own and is never dropped. Registry
 * unavailable → every database counts as a draft, so nothing is dropped.
 */
export function isDraftDbForCopy(appId: string): (dbId: string) => boolean {
  return (dbId) => {
    try {
      const owner = getDatabaseRegistryService().getById(dbId)?.schemaOwnerAppId?.trim();
      return owner === appId;
    } catch {
      return true;
    }
  };
}

async function readOrUndefined(file: string): Promise<string | undefined> {
  return fs.readFile(file, "utf8").catch(() => undefined);
}

/** Drop conflicting links on one team copy. Null when nothing changed. */
export async function healTeamCopyLinks(
  appId: string,
  options: {
    appsRoot?: string;
    publisherDataSources?: string;
    dryRun?: boolean;
    skipSideEffects?: boolean;
    isDraftDb?: (dbId: string) => boolean;
  } = {},
): Promise<TeamCopyLinkFix | null> {
  const appDir = path.join(options.appsRoot ?? getPaprAppsRoot(), appId);
  const lineageRaw = await readOrUndefined(path.join(appDir, CLOUD_LINEAGE_FILENAME));
  const lineage = lineageRaw ? parseCloudAppLineageFile(lineageRaw) : null;
  // Explicit team-data installs only (older policy-less track installs may be
  // on their own databases with the same link names).
  if (!lineage || lineage.databasePolicy !== "shared") return null;
  const localRaw = await readOrUndefined(path.join(appDir, "data-sources.json"));
  const publisherRaw =
    options.publisherDataSources ??
    (await readOrUndefined(path.join(liveCodeDir(appId), "data-sources.json")));
  if (!localRaw || !publisherRaw) return null;
  const conflicts = conflictingTeamSources(localRaw, publisherRaw, {
    isDraftDb: options.isDraftDb ?? isDraftDbForCopy(appId),
    onlyDuplicates: true,
  });
  const next = dataSourcesWithout(localRaw, conflicts);
  if (!next) return null;
  if (!options.dryRun) {
    await fs.writeFile(path.join(appDir, "data-sources.json"), next, "utf8");
    if (!options.skipSideEffects) {
      try {
        const { getAppService } = await import("./AppService.js");
        await getAppService().ensureAppDbTs(appId);
        const { forgetTursoCredentialsForApp } = await import("./tursoCredentialsForApp.js");
        await forgetTursoCredentialsForApp(appId, "dropped conflicting team link");
      } catch {
        /* db.ts regenerates on next build; tokens re-resolve on next use */
      }
    }
  }
  const dropped = conflicts.map((s) => ({
    alias: typeof s.alias === "string" ? s.alias : undefined,
    dbId: s.dbId,
  }));
  console.warn(
    `[TeamCopyLinks] ${appId}: dropped link(s) that point a publisher link name at another database: ` +
      dropped.map((d) => `${d.alias ?? "?"} → ${d.dbId ?? "?"}`).join(", "),
  );
  return { appId, dropped };
}

/** Startup sweep over every installed app. Never throws. */
export async function healAllTeamCopyLinks(appsRoot = getPaprAppsRoot()): Promise<TeamCopyLinkFix[]> {
  let appIds: string[] = [];
  try {
    appIds = await fs.readdir(appsRoot);
  } catch {
    return [];
  }
  const fixes: TeamCopyLinkFix[] = [];
  for (const appId of appIds) {
    try {
      const fix = await healTeamCopyLinks(appId, { appsRoot });
      if (fix) fixes.push(fix);
    } catch (err) {
      console.warn(`[TeamCopyLinks] Skipped ${appId}:`, (err as Error).message.slice(0, 120));
    }
  }
  return fixes;
}
