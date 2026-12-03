/**
 * Team copies follow the publisher's data links.
 *
 * Updates used to only ADD links, so a bad local link could never be fixed by
 * the publisher: 2026-12, a teammate's GTM Gap Audit Report had a second
 * "audit" link pointing at another team app's database. Every read failed
 * ("the cloud returned a different database than this team copy uses") and
 * Get updates said "Up to date".
 *
 * Startup repair, deliberately narrow. A link is dropped only when ALL hold:
 *  - the copy was installed on team data (databasePolicy "shared");
 *  - it is a database link (not a job link) whose database the publisher
 *    doesn't link, under a name the publisher uses for a database;
 *  - the copy still has the publisher's own link for that name (a duplicate:
 *    dropping never leaves the app without the name);
 *  - the database is not this copy's own draft (see isDraftDbForCopy).
 * The previous file is saved under data/team-link-repairs/ first; if that
 * fails nothing is changed. Databases and their data are never touched.
 */
import { readdirSync, readFileSync, promises as fs } from "fs";
import path from "path";
import { parseCloudAppLineageFile } from "../../core/utils/cloudAppLineage.js";
import { getPaprAppsRoot, getPaprRoot } from "../../core/utils/paprRoot.js";
import { CLOUD_LINEAGE_FILENAME } from "./CloudAppLineageService.js";
import { conflictingTeamSources, dataSourcesWithout } from "./cloudSync/proposalFileMerge.js";
import { getDatabaseRegistryService } from "./DatabaseRegistryService.js";
import { liveCodeDir } from "./liveCode/liveCodeCopy.js";
import { dbIdsInDataSources } from "./sharedPrimaryTursoResolve.js";

export interface TeamCopyLinkFix {
  appId: string;
  dropped: Array<{ alias?: string; dbId?: string }>;
}

/** True when another app installed on team data uses `dbId` as team data. */
export function usedByAnotherTeamCopy(appsRoot: string, appId: string, dbId: string): boolean {
  let appIds: string[] = [];
  try {
    appIds = readdirSync(appsRoot);
  } catch {
    return false;
  }
  for (const other of appIds) {
    if (other === appId) continue;
    try {
      const lineage = parseCloudAppLineageFile(
        readFileSync(path.join(appsRoot, other, CLOUD_LINEAGE_FILENAME), "utf8"),
      );
      if (lineage?.databasePolicy !== "shared") continue;
      const ids = Array.isArray(lineage.teamDbIds)
        ? lineage.teamDbIds
        : dbIdsInDataSources(readFileSync(path.join(appsRoot, other, "data-sources.json"), "utf8"));
      if (ids.includes(dbId)) return true;
    } catch {
      /* not an installed copy */
    }
  }
  return false;
}

/**
 * Is `dbId` this copy's own draft (never dropped)? Unknown → yes.
 * - Not in the registry → yes (can't tell; leave it).
 * - Created by this copy (schema owner) → yes, unless another team copy uses
 *   it as team data (then it's that app's database, linked here by mistake).
 */
export function isDraftDbForCopy(appId: string, appsRoot = getPaprAppsRoot()): (dbId: string) => boolean {
  return (dbId) => {
    try {
      const record = getDatabaseRegistryService().getById(dbId);
      if (!record) return true;
      if (record.schemaOwnerAppId?.trim() !== appId) return false;
      return !usedByAnotherTeamCopy(appsRoot, appId, dbId);
    } catch {
      return true;
    }
  };
}

async function readOrUndefined(file: string): Promise<string | undefined> {
  return fs.readFile(file, "utf8").catch(() => undefined);
}

/** Drop duplicate conflicting links on one team copy. Null when nothing changed. */
export async function healTeamCopyLinks(
  appId: string,
  options: {
    appsRoot?: string;
    publisherDataSources?: string;
    dryRun?: boolean;
    skipSideEffects?: boolean;
    isDraftDb?: (dbId: string) => boolean;
    backupDir?: string;
  } = {},
): Promise<TeamCopyLinkFix | null> {
  const appsRoot = options.appsRoot ?? getPaprAppsRoot();
  const appDir = path.join(appsRoot, appId);
  const lineageRaw = await readOrUndefined(path.join(appDir, CLOUD_LINEAGE_FILENAME));
  const lineage = lineageRaw ? parseCloudAppLineageFile(lineageRaw) : null;
  if (!lineage || lineage.databasePolicy !== "shared") return null;
  const localRaw = await readOrUndefined(path.join(appDir, "data-sources.json"));
  const publisherRaw =
    options.publisherDataSources ??
    (await readOrUndefined(path.join(liveCodeDir(appId), "data-sources.json")));
  if (!localRaw || !publisherRaw) return null;
  const conflicts = conflictingTeamSources(localRaw, publisherRaw, {
    isDraftDb: options.isDraftDb ?? isDraftDbForCopy(appId, appsRoot),
    onlyDuplicates: true,
  });
  const next = dataSourcesWithout(localRaw, conflicts);
  if (!next) return null;
  const dropped = conflicts.map((s) => ({
    alias: typeof s.alias === "string" ? s.alias : undefined,
    dbId: s.dbId,
  }));
  if (!options.dryRun) {
    // Backup first; a failed backup throws and nothing is changed.
    const backupDir = options.backupDir ?? path.join(getPaprRoot(), "data", "team-link-repairs");
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(
      path.join(backupDir, `${appId}-${Date.now()}.json`),
      JSON.stringify({ appId, at: new Date().toISOString(), dropped, before: localRaw }, null, 2),
      "utf8",
    );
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
  console.warn(
    `[TeamCopyLinks] ${appId}: dropped duplicate link(s) that give a publisher link name to another database: ` +
      dropped.map((d) => `${d.alias ?? "?"} → ${d.dbId ?? "?"}`).join(", "),
  );
  return { appId, dropped };
}

/** Startup sweep over every installed app. Never throws. */
export async function healAllTeamCopyLinks(appsRoot = getPaprAppsRoot()): Promise<TeamCopyLinkFix[]> {
  try {
    // Draft checks read the registry; without it loaded nothing is judged.
    const { initializeDatabaseRegistry } = await import("./DatabaseRegistryService.js");
    await initializeDatabaseRegistry();
  } catch (err) {
    console.warn("[TeamCopyLinks] Registry unavailable, skipping:", (err as Error).message.slice(0, 120));
    return [];
  }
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
