/**
 * Read local install metadata (lineage + data-sources) to identify a team
 * track app's publisher slug/namespace for explicit install/db-token calls.
 * Routine replica sync uses memory ``/v1/cloud/databases/token`` ACL instead.
 */

import { readdirSync, readFileSync, statSync } from "fs";
import path from "path";
import type { CloudAppLineageFile } from "../../core/types/cloudAppLineage.js";
import { parseCloudAppLineageFile } from "../../core/utils/cloudAppLineage.js";
import { getPaprAppsRoot } from "../../core/utils/paprRoot.js";
import { parseDataSourcesFile } from "./appDataSources.js";
import { CLOUD_LINEAGE_FILENAME } from "./CloudAppLineageService.js";
import {
  getDatabaseRegistryService,
  tursoNameForRecord,
} from "./DatabaseRegistryService.js";
import type { SharedPrimaryTursoEntry } from "./sharedPrimaryTursoStore.js";
import { getPaprUserId } from "../utils/paprUserId.js";

export function lineageUsesSharedPrimaryDatabase(
  lineage: CloudAppLineageFile,
): boolean {
  if (lineage.databasePolicy === "forked") {
    return false;
  }
  if (lineage.databasePolicy === "shared") {
    return true;
  }
  return lineage.mode === "track";
}

/**
 * Read-only: map a Turso short name to publisher app identity from local
 * install metadata (lineage + data-sources). Does not write any registry file.
 *
 * Turso credentials for team shared DBs are authorized on the memory server
 * (``POST /v1/cloud/databases/token`` resolves publisher segment via ACL).
 * This helper is only for explicit install/db-token call sites that already
 * know they need publisher routing during install/bootstrap.
 */
export function resolveSharedPrimaryTursoEntry(
  tursoShortName: string,
  _paprDir?: string,
): SharedPrimaryTursoEntry | null {
  const normalized = tursoShortName.trim();
  if (!normalized) {
    return null;
  }

  const discovered = discoverSharedPrimaryTursoEntryFromApps(normalized);
  if (!discovered) {
    return null;
  }

  return {
    namespaceId: discovered.source.namespaceId,
    slug: discovered.source.slug,
    publisherUserId: discovered.source.userId,
    localAppId: discovered.localAppId,
    shareToken: discovered.shareToken,
  };
}

interface DiscoveredSharedPrimary {
  localAppId: string;
  source: CloudAppLineageFile["source"];
  registryDbIds: string[];
  shareToken?: string;
}

function discoverSharedPrimaryTursoEntryFromApps(
  tursoShortName: string,
): DiscoveredSharedPrimary | null {
  const appsRoot = getPaprAppsRoot();
  let appIds: string[];
  try {
    appIds = readdirSync(appsRoot);
  } catch {
    return null;
  }

  const registry = getDatabaseRegistryService();

  for (const appId of appIds) {
    const appDir = path.join(appsRoot, appId);
    let stat;
    try {
      stat = statSync(appDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) {
      continue;
    }

    const lineage = readLineageSync(appDir);
    if (!lineage || !lineageUsesSharedPrimaryDatabase(lineage)) {
      continue;
    }

    const registryDbIds = teamDbIdsForCopy(appId, appDir, lineage);
    if (registryDbIds.length === 0) {
      continue;
    }

    for (const dbId of registryDbIds) {
      const record = registry.getById(dbId);
      if (!record || record.isolation === "per-user") {
        continue;
      }
      const shortName = tursoNameForRecord(record, lineage.source.userId);
      if (shortName === tursoShortName) {
        return {
          localAppId: appId,
          source: lineage.source,
          registryDbIds,
        };
      }
    }
  }

  return null;
}

/** One team copy on this desktop that links a Turso database. */
export interface TeamCopyUsingDatabase {
  localAppId: string;
  appTitle?: string;
  /** Link names (aliases) in the copy's data-sources.json for this database. */
  aliases: string[];
  source: CloudAppLineageFile["source"];
  databasePolicy?: CloudAppLineageFile["databasePolicy"];
}

function readAppTitleSync(appDir: string): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(path.join(appDir, "metadata.json"), "utf8")) as { title?: unknown };
    return typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : undefined;
  } catch {
    return undefined;
  }
}

function aliasesForDbIds(appDir: string, dbIds: ReadonlySet<string>): string[] {
  try {
    const raw = readFileSync(path.join(appDir, "data-sources.json"), "utf8");
    return parseDataSourcesFile(raw)
      .sources.filter((s) => s.dbId && dbIds.has(s.dbId.trim()))
      .map((s) => s.alias || s.id);
  } catch {
    return [];
  }
}

/**
 * Every team copy on this desktop that uses `tursoShortName` as team data.
 * The token check must consider all of them: the first one found used to
 * decide alone, so whichever app folder sorted first picked the publisher.
 */
export function listTeamCopiesUsingDatabase(tursoShortName: string): TeamCopyUsingDatabase[] {
  const name = tursoShortName.trim();
  if (!name) return [];
  const appsRoot = getPaprAppsRoot();
  let appIds: string[];
  try {
    appIds = readdirSync(appsRoot);
  } catch {
    return [];
  }
  const registry = getDatabaseRegistryService();
  const out: TeamCopyUsingDatabase[] = [];
  for (const appId of appIds) {
    const appDir = path.join(appsRoot, appId);
    const lineage = readLineageSync(appDir);
    if (!lineage || !lineageUsesSharedPrimaryDatabase(lineage)) continue;
    const matching = new Set<string>();
    for (const dbId of teamDbIdsForCopy(appId, appDir, lineage)) {
      const record = registry.getById(dbId);
      if (!record || record.isolation === "per-user") continue;
      if (tursoNameForRecord(record, lineage.source.userId) === name) matching.add(dbId);
    }
    if (matching.size === 0) continue;
    out.push({
      localAppId: appId,
      appTitle: readAppTitleSync(appDir),
      aliases: aliasesForDbIds(appDir, matching),
      source: lineage.source,
      databasePolicy: lineage.databasePolicy,
    });
  }
  return out;
}

function readLineageSync(appDir: string): CloudAppLineageFile | null {
  try {
    const raw = readFileSync(
      path.join(appDir, CLOUD_LINEAGE_FILENAME),
      "utf8",
    );
    return parseCloudAppLineageFile(raw);
  } catch {
    return null;
  }
}

/** dbIds in a data-sources.json body. */
export function dbIdsInDataSources(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    return parseDataSourcesFile(raw)
      .sources.map((s) => s.dbId?.trim())
      .filter((id): id is string => Boolean(id));
  } catch {
    return [];
  }
}

/**
 * The databases a team copy uses as TEAM data: the publisher's linked ids at
 * the copy's base commit. A database the contributor added on their own
 * desktop is their draft (own token, normal migrations, never held) until a
 * proposal adding it is accepted. Older lineages without teamDbIds: anything
 * this copy owns the schema of and created after install is a draft.
 */
export function teamDbIdsForCopy(appId: string, appDir: string, lineage: CloudAppLineageFile): string[] {
  const linked = readRegistryDbIdsSync(appDir);
  if (Array.isArray(lineage.teamDbIds)) {
    const team = new Set(lineage.teamDbIds);
    return linked.filter((id) => team.has(id));
  }
  const installedAt = Date.parse(lineage.installedAt ?? "");
  const registry = getDatabaseRegistryService();
  return linked.filter((id) => {
    const rec = registry.getById(id);
    if (!rec || rec.schemaOwnerAppId?.trim() !== appId) return true;
    const created = Date.parse(rec.createdAt ?? "");
    return !(Number.isFinite(created) && Number.isFinite(installedAt) && created > installedAt);
  });
}

function readRegistryDbIdsSync(appDir: string): string[] {
  try {
    const raw = readFileSync(path.join(appDir, "data-sources.json"), "utf8");
    const config = parseDataSourcesFile(raw);
    const ids: string[] = [];
    for (const source of config.sources) {
      const dbId = source.dbId?.trim();
      if (dbId) {
        ids.push(dbId);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

/**
 * True when this desktop is a COLLABORATOR on a team-shared database: a local
 * app installed with the shared-primary policy points at it, and the app that
 * owns its schema is not on this desktop. The publisher migrates the shared
 * primary; collaborators only pull. Running migrations here replays them over
 * live team rows whenever the local ledger lags (Enrichment install, 2026-10).
 */
export function isCollaboratorOnSharedDatabase(dbId: string): boolean {
  const record = getDatabaseRegistryService().getById(dbId);
  if (!record || record.isolation === "per-user") {
    return false;
  }
  const owner = record.schemaOwnerAppId?.trim();
  const appsRoot = getPaprAppsRoot();
  if (owner) {
    try {
      const ownerDir = path.join(appsRoot, owner);
      // A real installed app, not a stray folder (e.g. a leftover __papr__/ write).
      if (statSync(path.join(ownerDir, "metadata.json")).isFile()) {
        // A shared-data install is never the schema owner, even when an older
        // install recorded itself as owner (publisher id remapped to copy id).
        const ownerLineage = readLineageSync(ownerDir);
        if (!ownerLineage || !lineageUsesSharedPrimaryDatabase(ownerLineage)) {
          // A local app that isn't a shared-data install is recorded as owner.
          // That is this desktop's own database, unless a team copy here links
          // the same database from SOMEONE ELSE's app: then the owner record is
          // a stale claim by a standalone copy (E2E #755: "Team Data 680_2"
          // made a Maintainer's desktop skip the team database step).
          return linkedByAnotherPublishersTeamCopy(dbId, appsRoot);
        }
      }
    } catch {
      /* owner app not on this desktop */
    }
  }
  let appIds: string[];
  try {
    appIds = readdirSync(appsRoot);
  } catch {
    return false;
  }
  for (const appId of appIds) {
    const appDir = path.join(appsRoot, appId);
    const lineage = readLineageSync(appDir);
    if (!lineage || !lineageUsesSharedPrimaryDatabase(lineage)) {
      continue;
    }
    if (teamDbIdsForCopy(appId, appDir, lineage).includes(dbId)) {
      return true;
    }
  }
  return false;
}

/** A shared-data copy here links `dbId`, published by a known user who isn't us. */
function linkedByAnotherPublishersTeamCopy(dbId: string, appsRoot: string): boolean {
  const me = getPaprUserId()?.trim();
  if (!me) return false; // can't tell who we are: keep the local owner
  let appIds: string[];
  try {
    appIds = readdirSync(appsRoot);
  } catch {
    return false;
  }
  for (const appId of appIds) {
    const appDir = path.join(appsRoot, appId);
    const lineage = readLineageSync(appDir);
    if (!lineage || !lineageUsesSharedPrimaryDatabase(lineage)) continue;
    const publisher = lineage.source?.userId?.trim();
    if (publisher && publisher !== me && teamDbIdsForCopy(appId, appDir, lineage).includes(dbId)) {
      return true;
    }
  }
  return false;
}

/**
 * Publisher of the team copy on this desktop that links `dbId` with shared
 * data — the user who owns that database. Undefined when no local team copy
 * links it (this desktop's own database, or a copy on its own data).
 *
 * Read from install lineage, not the retired `.shared-primary-turso.json`
 * store (nothing has written it since installs stopped calling
 * registerSharedPrimaryTursoEntries), so collaborators who installed later
 * fell back to their own id for owner placeholders and per-user routing.
 */
export function resolveTeamCopyPublisherUserId(dbId: string): string | undefined {
  const id = dbId.trim();
  if (!id) return undefined;
  let appIds: string[];
  const appsRoot = getPaprAppsRoot();
  try {
    appIds = readdirSync(appsRoot);
  } catch {
    return undefined;
  }
  for (const appId of appIds) {
    const appDir = path.join(appsRoot, appId);
    const lineage = readLineageSync(appDir);
    if (!lineage || !lineageUsesSharedPrimaryDatabase(lineage)) continue;
    const publisher = lineage.source?.userId?.trim();
    if (publisher && teamDbIdsForCopy(appId, appDir, lineage).includes(id)) {
      return publisher;
    }
  }
  return undefined;
}
