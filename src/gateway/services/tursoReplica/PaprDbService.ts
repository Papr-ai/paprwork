/**
 * Agent-facing Papr DB operations (Plan A Turso replica path).
 */

import * as path from "path";
import type { AppDataSource } from "../appDataSources.js";
import {
  getDatabaseRegistryService,
  initializeDatabaseRegistry,
  tursoNameForRecord,
} from "../DatabaseRegistryService.js";
import {
  applyDatabaseMigrations,
  resolveMigrationRootFromDbPath,
} from "../jobs/databaseMigrations.js";
import { readMigrationSql } from "../jobs/jobMigrationManifest.js";
import {
  isTursoReplicaSyncFeatureEnabled,
} from "../../utils/tursoReplicaEnabled.js";
import {
  pullLinkedDbViaTursoReplica,
  pushLinkedDbViaTursoReplica,
  syncStatusForLinkedDb,
  writeLinkedDbViaTursoReplica,
  execLinkedDbViaTursoReplica,
} from "./tursoReplicaRouting.js";
import {
  applyRegistryMigrationSingleRoute,
  applyRegistryMigrationOnCloudPrimary,
  applyRegistryMigrationOnReplicaOnly,
  buildMigrationParityReport,
} from "./tursoReplicaMigrationDualApply.js";
import {
  reconcileReplicaSync,
  type ReconcileSyncAction,
} from "./tursoReplicaReconcileSync.js";
import { ensureReplicaSchemaMigrationsLedger } from "./tursoReplicaSchemaLedger.js";
import type { TursoReplicaSyncStatus } from "./tursoReplicaTypes.js";
import {
  assertPaprDbExecAllowed,
  assertPaprDbMigrationApplyAllowed,
  assertReplicaDdlAllowed,
  SCHEMA_VIA_MIGRATION_MSG,
} from "./replicaSchemaPolicy.js";
import { MIGRATION_CONFLICT_CODE, checkMigrationPushConflict } from "./tursoReplicaMigrationConflict.js";
import { rebaseLocalMigrationLedger } from "./tursoReplicaMigrationRebase.js";
import { promises as fsPromises } from "fs";

export interface PaprDbSourceRef {
  dbId?: string;
  localPath?: string;
}

function resolveSource(ref: PaprDbSourceRef): AppDataSource {
  const registry = getDatabaseRegistryService();
  const record = ref.dbId
    ? registry.getById(ref.dbId)
    : ref.localPath
      ? registry.getByPath(ref.localPath)
      : undefined;

  if (!record) {
    throw new Error(
      ref.dbId
        ? `Database not found in registry: ${ref.dbId}`
        : `Database not found at path: ${ref.localPath ?? "(missing)"}`,
    );
  }

  return {
    id: record.dbId,
    type: "sqlite",
    dbId: record.dbId,
    alias: record.label ?? record.dbId,
    dbPath: record.localPath,
    tables: [],
    linkedAt: record.createdAt,
  };
}

async function scheduleLegacyCutoverRetryAfterRepair(dbId: string): Promise<void> {
  try {
    const { retryReplicaCutoverAfterRepair } = await import(
      "./cutover/tursoReplicaCutoverOrchestrator.js"
    );
    await retryReplicaCutoverAfterRepair(dbId);
  } catch (error) {
    console.warn(
      `[PaprDbService] Legacy cutover retry after repair failed for ${dbId}:`,
      (error as Error).message.slice(0, 120),
    );
  }
}

export async function paprDbSyncStatus(
  ref: PaprDbSourceRef,
): Promise<TursoReplicaSyncStatus & { dbId: string; localPath: string }> {
  await initializeDatabaseRegistry();
  const source = resolveSource(ref);
  const status = await syncStatusForLinkedDb(source);
  return {
    ...status,
    dbId: source.dbId ?? source.id,
    localPath: source.dbPath,
  };
}

export async function paprDbPush(
  ref: PaprDbSourceRef,
  options?: { allowLargeBacklog?: boolean },
): Promise<{
  ok: boolean;
  error?: string;
  conflictCode?: string;
  localOnlyMigrationIds?: string[];
  cloudAheadMigrationIds?: string[];
  dbId: string;
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource(ref);
  const result = await pushLinkedDbViaTursoReplica(source, options);
  return { ...result, dbId: source.dbId ?? source.id };
}

export type RepairCloudSyncStrategy =
  | "pull"
  | "push"
  | "accept_cloud"
  | "merge_lww"
  | "force_local"
  | "bootstrap_remote"
  | "export_conflicts";

export interface MigrationConflictExport {
  code: typeof MIGRATION_CONFLICT_CODE;
  message: string;
  localOnlyMigrationIds: string[];
  remoteOnlyMigrationIds: string[];
  cloudAheadMigrationIds: string[];
}

export async function repairCloudSync(options: {
  dbId: string;
  strategy: RepairCloudSyncStrategy;
}): Promise<{
  strategy: RepairCloudSyncStrategy;
  dbId: string;
  pull?: { pulled: boolean; reseeded?: boolean; bootstrapPending?: boolean };
  push?: {
    ok: boolean;
    error?: string;
    conflictCode?: string;
    localOnlyMigrationIds?: string[];
    cloudAheadMigrationIds?: string[];
  };
  rebasedMigrationIds?: string[];
  backupPath?: string;
  conflicts?: MigrationConflictExport | null;
  syncStatus?: TursoReplicaSyncStatus & { dbId: string; localPath: string };
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const registry = getDatabaseRegistryService();
  const replica = (
    await import("./TursoReplicaService.js")
  ).getTursoReplicaService();

  // Explicit repair is the user saying "try again" — lift the daily re-download cap.
  if (options.strategy === "pull" || options.strategy === "accept_cloud") {
    (await import("./tursoReplicaBootstrapMarker.js")).clearBootstrapBudget(source.dbPath);
  }

  switch (options.strategy) {
    case "pull": {
      const { pullReplicaHonest } = await import("./tursoReplicaRepairHelpers.js");
      const result = await pullReplicaHonest(source, { allowReseed: true });
      const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
      return {
        strategy: options.strategy,
        dbId: options.dbId,
        pull: {
          pulled: result.pulled,
          reseeded: result.reseeded,
          bootstrapPending: result.bootstrapPending,
        },
        syncStatus,
      };
    }
    case "accept_cloud": {
      const record = registry.getById(options.dbId);
      if (record?.syncMode === "replica") {
        const { reseedTursoReplicaFromRemote } = await import(
          "./tursoReplicaProvision.js"
        );
        // accept_cloud is the explicit "cloud wins, drop local" choice.
        await reseedTursoReplicaFromRemote(record, { localRows: "discard" });
        await replica.close(source.dbPath);
      } else {
        await replica.close(source.dbPath);
        const { pullReplicaHonest } = await import("./tursoReplicaRepairHelpers.js");
        await pullReplicaHonest(source, { allowReseed: true });
      }
      const bootstrapPending = (
        await import("./tursoReplicaBootstrapMarker.js")
      ).hasBootstrapPendingMarker(source.dbPath);
      if (bootstrapPending) {
        throw new Error(
          `accept_cloud finished but bootstrap marker remains for ${options.dbId}`,
        );
      }
      await registry.updateReplicaPushState(options.dbId, {
        lastReplicaPushError: null,
        cutoverBlocked: false,
        cutoverBlockReason: null,
      });
      await scheduleLegacyCutoverRetryAfterRepair(options.dbId);
      const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
      return {
        strategy: options.strategy,
        dbId: options.dbId,
        pull: { pulled: true, bootstrapPending: false },
        syncStatus,
      };
    }
    case "push": {
      // An explicit push is the "upload anyway" choice for a held backlog.
      const push = await paprDbPush({ dbId: options.dbId }, { allowLargeBacklog: true });
      if (push.ok) {
        await scheduleLegacyCutoverRetryAfterRepair(options.dbId);
      }
      const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
      return {
        strategy: options.strategy,
        dbId: options.dbId,
        push: {
          ok: push.ok,
          error: push.error,
          conflictCode: push.conflictCode,
          localOnlyMigrationIds: push.localOnlyMigrationIds,
          cloudAheadMigrationIds: push.cloudAheadMigrationIds,
        },
        syncStatus,
      };
    }
    case "merge_lww": {
      console.warn(
        "[PaprDbService] merge_lww is deprecated for schema recovery — " +
          "use papr_db_migration_parity + papr_db_reconcile_sync instead.",
      );
      await paprDbPull({ dbId: options.dbId });
      let push = await paprDbPush({ dbId: options.dbId });
      let rebasedMigrationIds: string[] | undefined;

      if (
        !push.ok &&
        push.conflictCode === MIGRATION_CONFLICT_CODE &&
        push.cloudAheadMigrationIds &&
        push.cloudAheadMigrationIds.length > 0
      ) {
        rebasedMigrationIds = await rebaseLocalMigrationLedger(
          source,
          push.cloudAheadMigrationIds,
        );
        await paprDbPull({ dbId: options.dbId });
        push = await paprDbPush({ dbId: options.dbId });
      }

      await registry.updateReplicaPushState(options.dbId, {
        lastReplicaPushError: push.ok ? null : (push.error ?? "Push failed"),
        cutoverBlocked: !push.ok,
        cutoverBlockReason: push.ok ? null : (push.error ?? null),
      });

      if (push.ok) {
        await scheduleLegacyCutoverRetryAfterRepair(options.dbId);
      }

      const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
      return {
        strategy: options.strategy,
        dbId: options.dbId,
        pull: { pulled: true },
        push: {
          ok: push.ok,
          error: push.error,
          conflictCode: push.conflictCode,
          localOnlyMigrationIds: push.localOnlyMigrationIds,
          cloudAheadMigrationIds: push.cloudAheadMigrationIds,
        },
        rebasedMigrationIds,
        syncStatus,
      };
    }
    case "force_local": {
      const record = registry.getById(options.dbId);
      if (!record) {
        throw new Error(`Database not found: ${options.dbId}`);
      }

      const backupPath = `${record.localPath}.force-local-${Date.now()}.bak`;
      try {
        await fsPromises.copyFile(record.localPath, backupPath);
      } catch {
        // Local file may not exist yet — proceed with push attempt
      }

      const pushResult = await pushLinkedDbViaTursoReplica(source, {
        pullBeforePush: false,
        skipMigrationConflictCheck: true,
        allowLargeBacklog: true,
      });

      await registry.updateReplicaPushState(options.dbId, {
        lastReplicaPushError: pushResult.ok ? null : (pushResult.error ?? "Push failed"),
        cutoverBlocked: !pushResult.ok,
        cutoverBlockReason: pushResult.ok ? null : (pushResult.error ?? null),
      });

      if (pushResult.ok) {
        await scheduleLegacyCutoverRetryAfterRepair(options.dbId);
      }

      const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
      return {
        strategy: options.strategy,
        dbId: options.dbId,
        backupPath,
        push: pushResult.ok
          ? { ok: true as const }
          : {
              ok: false as const,
              error: pushResult.error,
              conflictCode: pushResult.conflictCode,
              localOnlyMigrationIds: pushResult.localOnlyMigrationIds,
              cloudAheadMigrationIds: pushResult.cloudAheadMigrationIds,
            },
        syncStatus,
      };
    }
    case "bootstrap_remote": {
      const record = registry.getById(options.dbId);
      if (!record) {
        throw new Error(`Database not found: ${options.dbId}`);
      }

      const backupPath = `${record.localPath}.bootstrap-remote-${Date.now()}.bak`;
      try {
        await fsPromises.copyFile(record.localPath, backupPath);
      } catch {
        // Local file may not exist yet — proceed
      }

      const replicaService = (
        await import("./TursoReplicaService.js")
      ).getTursoReplicaService();
      await replicaService.close(record.localPath);

      let pushResult:
        | { ok: true }
        | {
            ok: false;
            error?: string;
            conflictCode?: string;
            localOnlyMigrationIds?: string[];
            cloudAheadMigrationIds?: string[];
          };

      if (record.syncMode === "replica") {
        const { pushReplicaBootstrapAndReseedVerified } = await import(
          "./tursoReplicaProvision.js"
        );
        const syncPush = await pushReplicaBootstrapAndReseedVerified(record, source);
        pushResult = syncPush.ok
          ? { ok: true as const }
          : {
              ok: false as const,
              error: syncPush.error,
              conflictCode: syncPush.conflictCode,
              localOnlyMigrationIds: syncPush.localOnlyMigrationIds,
              cloudAheadMigrationIds: syncPush.cloudAheadMigrationIds,
            };
        if (!syncPush.ok) {
          await registry.updateReplicaPushState(options.dbId, {
            lastReplicaPushError: syncPush.error ?? "Bootstrap push failed",
            cutoverBlocked: true,
            cutoverBlockReason: syncPush.error ?? null,
          });
          const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
          return {
            strategy: options.strategy,
            dbId: options.dbId,
            backupPath,
            push: pushResult,
            syncStatus,
          };
        }
      } else {
        const { pushLocalLegacyFileToTursoPrimary } = await import(
          "./tursoReplicaProvision.js"
        );
        try {
          await pushLocalLegacyFileToTursoPrimary(record);
          pushResult = { ok: true as const };
        } catch (error) {
          const message = (error as Error).message;
          await registry.updateReplicaPushState(options.dbId, {
            lastReplicaPushError: message,
            cutoverBlocked: true,
            cutoverBlockReason: message,
          });
          const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
          return {
            strategy: options.strategy,
            dbId: options.dbId,
            backupPath,
            push: { ok: false as const, error: message },
            syncStatus,
          };
        }
        await pullLinkedDbViaTursoReplica(source);
      }

      await registry.updateReplicaPushState(options.dbId, {
        lastReplicaPushError: null,
        cutoverBlocked: false,
        cutoverBlockReason: null,
      });
      await scheduleLegacyCutoverRetryAfterRepair(options.dbId);

      const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
      return {
        strategy: options.strategy,
        dbId: options.dbId,
        backupPath,
        push: pushResult,
        pull: { pulled: true },
        syncStatus,
      };
    }
    case "export_conflicts": {
      const record = registry.getById(options.dbId);
      if (!record) {
        throw new Error(`Database not found: ${options.dbId}`);
      }
      const conflict = await checkMigrationPushConflict({
        source,
        tursoDatabase: tursoNameForRecord(record),
      });
      const syncStatus = await paprDbSyncStatus({ dbId: options.dbId });
      return {
        strategy: options.strategy,
        dbId: options.dbId,
        conflicts: conflict
          ? {
              code: conflict.code,
              message: conflict.message,
              localOnlyMigrationIds: conflict.localOnlyIds,
              remoteOnlyMigrationIds: conflict.remoteOnlyIds,
              cloudAheadMigrationIds: conflict.cloudAheadIds,
            }
          : null,
        syncStatus,
      };
    }
    default: {
      const exhaustive: never = options.strategy;
      throw new Error(`Unknown repair strategy: ${String(exhaustive)}`);
    }
  }
}

export async function paprDbPull(
  ref: PaprDbSourceRef,
): Promise<{
  pulled: boolean;
  dbId: string;
  reseeded?: boolean;
  bootstrapPending?: boolean;
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource(ref);
  const { pullReplicaHonest } = await import("./tursoReplicaRepairHelpers.js");
  const result = await pullReplicaHonest(source, { allowReseed: true });
  return {
    pulled: result.pulled,
    dbId: source.dbId ?? source.id,
    reseeded: result.reseeded,
    bootstrapPending: result.bootstrapPending,
  };
}

/**
 * Read rows from a registry database (SELECT / WITH only). Routes by storage the
 * same way /api/db/query does: cloud-direct → Turso primary, replica → sync
 * engine handle, otherwise a read-only file handle (never checkpoints the WAL).
 */
export async function paprDbQuery(options: {
  dbId?: string;
  localPath?: string;
  sql: string;
  params?: unknown[];
  limit?: number;
  target?: "preview" | "live";
  appId?: string;
}): Promise<{
  rows: Record<string, unknown>[];
  count: number;
  truncated: boolean;
  backend: "cloud-direct" | "turso-replica" | "local";
  target: string;
}> {
  await initializeDatabaseRegistry();
  const real = resolveSource({ dbId: options.dbId, localPath: options.localPath });
  const { assertReadOnlySql } = await import("../appRuntime/sqlValidation.js");
  assertReadOnlySql(options.sql);
  const { resolveAgentDbTarget } = await import("../previewData/agentDbTarget.js");
  const resolved = await resolveAgentDbTarget(real, options);
  const result = await queryResolvedSource(resolved.source, options);
  return { ...result, target: resolved.label };
}

async function queryResolvedSource(
  source: AppDataSource,
  options: { sql: string; params?: unknown[]; limit?: number },
): Promise<{
  rows: Record<string, unknown>[];
  count: number;
  truncated: boolean;
  backend: "cloud-direct" | "turso-replica" | "local";
}> {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
  const cap = (rows: Record<string, unknown>[]) => ({
    rows: rows.slice(0, limit),
    count: Math.min(rows.length, limit),
    truncated: rows.length > limit,
  });

  const { isCloudDirectSource, cloudDirectQuery } = await import("../cloudDirect/cloudDirectDb.js");
  if (isCloudDirectSource(source)) {
    const result = await cloudDirectQuery(source, options.sql, options.params);
    return { ...cap(result.rows), backend: "cloud-direct" };
  }
  const { shouldUseTursoReplicaForSource, queryLinkedDbViaTursoReplica } = await import(
    "./tursoReplicaRouting.js"
  );
  if (shouldUseTursoReplicaForSource(source)) {
    const result = await queryLinkedDbViaTursoReplica(source, options.sql, options.params);
    return { ...cap(result.rows), backend: "turso-replica" };
  }
  const { default: Database } = await import("better-sqlite3");
  const { openDiagnosticDatabase } = await import("../databaseDiagnostics/sqlite.js");
  const db = openDiagnosticDatabase(Database, "tools/papr_db_query", source.dbPath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const rows = db.prepare(options.sql).all(...(options.params ?? [])) as Record<string, unknown>[];
    return { ...cap(rows), backend: "local" };
  } finally {
    db.close();
  }
}

export async function paprDbExec(options: {
  dbId?: string;
  localPath?: string;
  sql: string;
  params?: unknown[];
  target?: "preview" | "live";
  appId?: string;
  confirmedWithUser?: boolean;
}): Promise<{
  changes: number;
  lastInsertRowid: number;
  pendingPush: boolean;
  backend: "turso-replica" | "legacy-local" | "cloud-direct" | "preview-copy";
  target: string;
}> {
  await initializeDatabaseRegistry();
  const real = resolveSource({
    dbId: options.dbId,
    localPath: options.localPath,
  });
  const { resolveAgentDbTarget, assertLiveWriteConfirmed } = await import("../previewData/agentDbTarget.js");
  const resolved = await resolveAgentDbTarget(real, options);
  if (resolved.target === "preview") {
    assertPaprDbExecAllowed(options.sql);
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(resolved.source.dbPath);
    try {
      const r = db.prepare(options.sql).run(...((options.params ?? []) as never[]));
      return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid), pendingPush: false, backend: "preview-copy", target: resolved.label };
    } finally {
      db.close();
    }
  }
  assertLiveWriteConfirmed(resolved, options.confirmedWithUser, options.sql);
  return { ...(await execOnLiveSource(real, options)), target: resolved.label };
}

async function execOnLiveSource(
  source: AppDataSource,
  options: { sql: string; params?: unknown[] },
): Promise<{
  changes: number;
  lastInsertRowid: number;
  pendingPush: boolean;
  backend: "turso-replica" | "legacy-local" | "cloud-direct";
}> {

  // Cloud-direct: no local file — the Turso primary is the only copy.
  const { isCloudDirectSource, cloudDirectWrite } = await import(
    "../cloudDirect/cloudDirectDb.js"
  );
  if (isCloudDirectSource(source)) {
    const { isDdlSql } = await import("./tursoReplicaPrimaryWrite.js");
    if (isDdlSql(options.sql)) {
      throw new Error(SCHEMA_VIA_MIGRATION_MSG);
    }
    const result = await cloudDirectWrite(source, options.sql, options.params);
    return { ...result, pendingPush: false, backend: "cloud-direct" };
  }

  if (!isTursoReplicaSyncFeatureEnabled()) {
    throw new Error(
      "papr_db_exec requires PAPR_TURSO_REPLICA_SYNC=force or syncMode=replica",
    );
  }

  assertPaprDbExecAllowed(options.sql);

  const trimmed = options.sql.trim().toLowerCase();
  const isDml =
    trimmed.startsWith("insert") ||
    trimmed.startsWith("update") ||
    trimmed.startsWith("delete") ||
    trimmed.startsWith("replace") ||
    trimmed.startsWith("upsert");

  if (isDml) {
    const result = await writeLinkedDbViaTursoReplica(
      source,
      options.sql,
      options.params,
    );
    await clearReplicaPushErrorOnSuccess(source);
    return result;
  }

  assertReplicaDdlAllowed(options.sql);

  const execResult = await execLinkedDbViaTursoReplica(source, options.sql);
  await clearReplicaPushErrorOnSuccess(source);
  return {
    changes: 0,
    lastInsertRowid: 0,
    pendingPush: execResult.pendingPush,
    backend: "turso-replica",
  };
}

async function clearReplicaPushErrorOnSuccess(source: AppDataSource): Promise<void> {
  if (!source.dbId) {
    return;
  }
  const registry = getDatabaseRegistryService();
  await registry.updateReplicaPushState(source.dbId, {
    lastReplicaPushError: null,
  });
}

/**
 * Create a migration with a system-assigned filename (NNNN_YYYYMMDDHHMMSS_name.sql)
 * and apply it. Agents supply only a short name + SQL.
 */
export async function paprDbCreateMigration(options: {
  dbId: string;
  name: string;
  sql: string;
  apply?: boolean;
}): Promise<{
  migrationId: string;
  fileName: string;
  path: string;
  apply?: Awaited<ReturnType<typeof paprDbApplyMigration>>;
  note?: string;
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }
  if (!options.sql.trim()) {
    throw new Error("sql is required");
  }
  // Platform tables are Papr's, not the app's: a migration that rebuilds
  // app_files or a _papr_* table works here and breaks every fresh install.
  const { splitSqlStatements } = await import("../jobs/migrationSqlHelpers.js");
  const { platformOwnedStatements } = await import("../jobs/platformOwnedTables.js");
  const platformHits = platformOwnedStatements(splitSqlStatements(options.sql));
  if (platformHits.length > 0) {
    const tables = [...new Set(platformHits.map((hit) => hit.table))].join(", ");
    throw new Error(
      `This migration changes Papr platform tables (${tables}). Papr creates and upgrades ` +
        "those itself (App Files, sync bookkeeping); an app migration that rebuilds them fails " +
        "on fresh installs with \"no such table\". Remove those statements and migrate only " +
        "the app's own tables.",
    );
  }
  // Portable by default: the current user's literal id becomes
  // {{papr.owner_user_id}} when they own this database, so forks/copies get
  // their own id instead of the author's. Same result on this machine.
  // Contributor's cloud run (#1188): the team's database isn't theirs to change.
  // Write the file into the app folder so the proposal carries it; the owner
  // tests it on a copy and Accept applies it, same as a desktop proposal.
  const { proposalMigrationRoot } = await import("../cloudAgentGateway/cloudRunCodePolicy.js");
  const proposalRoot = proposalMigrationRoot(source.dbPath);
  if (proposalRoot) {
    const { createMigrationFile } = await import("../jobs/migrationFileNaming.js");
    const created = await createMigrationFile({ migrationRoot: proposalRoot, name: options.name, sql: options.sql });
    return {
      migrationId: created.migrationId,
      fileName: created.fileName,
      path: created.fullPath,
      note:
        "Added to your proposal, not applied: the team's data gets it when the owner accepts. " +
        "Until then the new tables/columns don't exist, so don't write rows that need them.",
    };
  }
  const { getPaprUserId } = await import("../../utils/paprUserId.js");
  const { portableOwnerIdInSql, resolveMigrationOwnerUserId } = await import(
    "../jobs/migrationPlaceholders.js"
  );
  const currentUser = getPaprUserId()?.trim();
  const owner = await resolveMigrationOwnerUserId(migrationRoot);
  const portable =
    currentUser && owner === currentUser
      ? portableOwnerIdInSql(options.sql, currentUser)
      : { sql: options.sql, replaced: 0 };
  const { createMigrationFile } = await import("../jobs/migrationFileNaming.js");
  // Number after everything in the ledger: a teammate's copy of shared data has
  // the publisher's migrations applied but not their files.
  const { queryLinkedDbViaTursoReplica } = await import("./tursoReplicaRouting.js");
  const { isCloudDirectSource, cloudDirectQuery } = await import("../cloudDirect/cloudDirectDb.js");
  // Cloud-direct records migrations only in the primary's _papr_schema_migrations ledger.
  const ledger = await (isCloudDirectSource(source)
    ? cloudDirectQuery(source, "SELECT id FROM _papr_schema_migrations")
    : queryLinkedDbViaTursoReplica(source, "SELECT id FROM schema_migrations", [], {
        pullBeforeRead: false,
      })
  ).catch((error: unknown) => {
    console.warn(
      `[PaprDb] ${options.dbId}: couldn't read the migration ledger; numbering from files only:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  });
  const created = await createMigrationFile({
    migrationRoot,
    name: options.name,
    sql: portable.sql,
    appliedIds: (ledger?.rows ?? []).map((r) => String(r.id ?? "").replace(/\.sql$/, "")),
  });
  const note =
    portable.replaced > 0
      ? `Replaced ${portable.replaced} literal user id(s) with {{papr.owner_user_id}} — ` +
        "filled in with the database owner when the migration runs, so copies and forks get their own id."
      : undefined;
  if (options.apply === false) {
    return {
      migrationId: created.migrationId,
      fileName: created.fileName,
      path: created.fullPath,
      ...(note ? { note } : {}),
    };
  }
  const apply = await paprDbApplyMigration({
    dbId: options.dbId,
    migrationId: created.migrationId,
  });
  // Cloud run: the migration file sits beside the database, not in the app
  // folder, so no app save fires. Publish the owner app so the file ships.
  const { publishSchemaOwnerAfterMigration } = await import(
    "../cloudAgentGateway/cloudRunNewDatabase.js"
  );
  await publishSchemaOwnerAfterMigration(
    getDatabaseRegistryService().getById(options.dbId),
  );
  return {
    migrationId: created.migrationId,
    fileName: created.fileName,
    path: created.fullPath,
    apply,
    ...(note ? { note } : {}),
  };
}

export async function paprDbApplyMigration(options: {
  dbId: string;
  migrationId: string;
}): Promise<{
  applied: boolean;
  migrationId: string;
  pendingPush: boolean;
  backend: "turso-replica" | "legacy-local" | "cloud-direct";
  /** Teammate on shared data, or owner of a live app: passed on a test copy; the real copy is unchanged. */
  testedOnly?: boolean;
  note?: string;
  applyToken?: string;
  replicaApplied?: boolean;
  cloudApplied?: boolean;
  paired?: boolean;
  pulled?: boolean;
  pushError?: string;
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }

  const migrationFileName = options.migrationId.endsWith(".sql")
    ? options.migrationId
    : `${options.migrationId}.sql`;

  const { cloudRunCodePush } = await import("../cloudAgentGateway/cloudRunCodePolicy.js");
  const { isCloudRunSandbox } = await import("../cloudAgentGateway/cloudSandboxTursoDirect.js");
  if (isCloudRunSandbox() && cloudRunCodePush() === "proposal") {
    throw new Error(
      "Schema changes from a Contributor go to the owner as a proposal. Use papr_db_create_migration; " +
        "it adds the migration to your proposal without applying it.",
    );
  }

  // A teammate on the team's shared data never changes their real copy's
  // schema: the change runs on a throwaway test copy (schema + up to 100 rows
  // per table), and the team's database gets it when the proposal is accepted
  // (audit A, B, F2). No hold, so this copy stays live on the team's data.
  const { isCollaboratorOnSharedDatabase } = await import("../sharedPrimaryTursoResolve.js");
  // Owner of a live app (gap 2): same test copy; the real database gets it on publish.
  const { isOwnerPreviewDatabase } = await import("../previewData/ownerPreviewData.js");
  const ownerPreview = !isCollaboratorOnSharedDatabase(options.dbId) && (await isOwnerPreviewDatabase(options.dbId));
  if (isCollaboratorOnSharedDatabase(options.dbId) || ownerPreview) {
    const { testPendingMigrations } = await import("../cloudSync/proposalTestCopy.js");
    const { queryRegistryDatabase } = await import("../jobs/registryDbSchemaReader.js");
    const migrationId = migrationFileName.replace(/\.sql$/, "");
    const tested = await testPendingMigrations({
      dbId: options.dbId,
      migrationRoot,
      read: (sql) => queryRegistryDatabase({ dbPath: source.dbPath, dbId: options.dbId }, sql),
    });
    if (!tested.passed.includes(migrationId) && tested.pending.includes(migrationId)) {
      const why = tested.failed
        ? `${tested.failed.id === migrationId ? "it" : tested.failed.id} failed: ${tested.failed.error}`
        : "it did not run";
      throw new Error(
        `${migrationId} didn't pass on a test copy of the team's data (${why}). Your real data wasn't changed.`,
      );
    }
    if (ownerPreview) {
      // The pill reads "Not published yet" from sync status; tell the UI to refetch (#1125).
      const { ownerPreviewChanged } = await import("../previewData/ownerPreviewData.js");
      ownerPreviewChanged(options.dbId);
    }
    return {
      applied: false,
      testedOnly: true,
      migrationId,
      pendingPush: false,
      backend: "turso-replica",
      note: ownerPreview
        ? "Tried in Preview (a test copy). The real database gets it when you publish, together with the code."
        : "Tried on a test copy. The team's database gets it when the owner accepts the proposal.",
    };
  }

  const { isCloudDirectSource } = await import("../cloudDirect/cloudDirectDb.js");
  if (isCloudDirectSource(source)) {
    await assertNotCollaboratorOnSharedDatabase(options.dbId);
    const { applyCloudDirectMigrations } = await import(
      "../cloudDirect/cloudDirectMigrations.js"
    );
    const appliedIds = await applyCloudDirectMigrations(migrationRoot, source.dbPath);
    const migrationId = migrationFileName.replace(/\.sql$/, "");
    return {
      applied: appliedIds.includes(migrationId),
      migrationId,
      pendingPush: false,
      backend: "cloud-direct",
    };
  }

  if (!isTursoReplicaSyncFeatureEnabled()) {
    const appliedIds = await applyDatabaseMigrations(migrationRoot, source.dbPath);
    const migrationId = migrationFileName.replace(/\.sql$/, "");
    return {
      applied: appliedIds.includes(migrationId),
      migrationId,
      pendingPush: false,
      backend: "legacy-local",
    };
  }

  const sql = await readMigrationSql(migrationRoot, migrationFileName);
  if (!sql) {
    throw new Error(
      `Migration file not found: ${path.join(migrationRoot, "migrations", migrationFileName)}`,
    );
  }

  await ensureReplicaSchemaMigrationsLedger(source);

  assertPaprDbMigrationApplyAllowed();
  // Teammates on the team's shared data returned above (test copy only); the
  // single route also refuses them, so no path leaves an unsettleable hold.

  const result = await applyRegistryMigrationSingleRoute(
    source,
    migrationRoot,
    migrationFileName,
  );
  if (result.pushed) {
    await clearReplicaPushErrorOnSuccess(source);
  }
  if (result.applied || result.replicaApplied) {
    const { afterRegistryMigrationApplied } = await import(
      "./tursoReplicaPostMigration.js"
    );
    await afterRegistryMigrationApplied({
      dbId: options.dbId,
      migrationId: result.migrationId,
      source,
    });
  }

  return {
    applied: result.applied,
    migrationId: result.migrationId,
    pendingPush: !result.pushed,
    backend: "turso-replica",
    applyToken: result.applyToken,
    replicaApplied: result.replicaApplied,
    cloudApplied: result.cloudApplied,
    paired: result.paired,
    pulled: result.pushed,
    ...(result.pushError ? { pushError: result.pushError } : {}),
  };
}


/**
 * Manual recovery applies (replica / cloud) skip Preview. While Preview holds the
 * database's schema changes (owner of a live app, or a teammate on the team's data),
 * they would put the change on Live before publish/accept. Pen did exactly that (#1125).
 */
async function assertNotHeldInPreview(dbId: string): Promise<void> {
  const { isCollaboratorOnSharedDatabase } = await import("../sharedPrimaryTursoResolve.js");
  const { isOwnerPreviewDatabase } = await import("../previewData/ownerPreviewData.js");
  if (isCollaboratorOnSharedDatabase(dbId) || (await isOwnerPreviewDatabase(dbId))) {
    throw new Error(
      "This database's schema changes stay in Preview until the app is published (or the proposal accepted), " +
        "so they can't be applied to Live directly. Use papr_db_apply_migration (tries it in Preview) and tell " +
        "the user to publish when ready. Don't work around this.",
    );
  }
}

export async function paprDbApplyMigrationReplica(options: {
  dbId: string;
  migrationId: string;
}): Promise<{
  applied: boolean;
  migrationId: string;
  pendingPush: boolean;
  applyToken: string;
  sqlChecksum: string;
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }
  const migrationFileName = options.migrationId.endsWith(".sql")
    ? options.migrationId
    : `${options.migrationId}.sql`;

  assertPaprDbMigrationApplyAllowed();
  await assertNotHeldInPreview(options.dbId);
  await ensureReplicaSchemaMigrationsLedger(source);

  return applyRegistryMigrationOnReplicaOnly(
    source,
    migrationRoot,
    migrationFileName,
  );
}

export async function paprDbApplyMigrationCloud(options: {
  dbId: string;
  migrationId: string;
  applyToken: string;
}): Promise<{
  applied: boolean;
  migrationId: string;
  paired: boolean;
  applyToken: string;
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }
  const migrationFileName = options.migrationId.endsWith(".sql")
    ? options.migrationId
    : `${options.migrationId}.sql`;

  assertPaprDbMigrationApplyAllowed();
  await assertNotHeldInPreview(options.dbId);

  const result = await applyRegistryMigrationOnCloudPrimary(
    source,
    migrationRoot,
    migrationFileName,
    options.applyToken,
  );
  await clearReplicaPushErrorOnSuccess(source);
  return result;
}

/**
 * Put back a migration file that the ledger says was applied but is missing on
 * disk. Applied migrations are read-only, so this is the only sanctioned way:
 * ledger must list it, file must be absent, and the SQL must match the live
 * schema. Provenance goes to restored-migrations.json for proposal time.
 */
export async function paprDbRestoreMigration(options: {
  dbId: string;
  migrationId: string;
  /** Local file to copy from (e.g. an old app-folder copy). */
  fromPath?: string;
  /** Or the SQL itself (e.g. read from the owner's repo). */
  sql?: string;
  /** Label for provenance, e.g. "owner-repo" or "app-folder-copy". */
  source?: string;
}): Promise<{
  restored: boolean;
  migrationId: string;
  path: string;
  sha256: string;
  checked: string[];
}> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }
  const id = options.migrationId.replace(/\.sql$/i, "");
  const R = await import("../jobs/restoredMigrations.js");
  const { readLocalReplicaMigrationIds } = await import(
    "./tursoReplicaMigrationConflict.js"
  );
  const { queryLinkedDbViaTursoReplica } = await import("./tursoReplicaRouting.js");

  const applied = [...(await readLocalReplicaMigrationIds(source))].map((x) =>
    String(x).replace(/\.sql$/i, ""),
  );
  if (!applied.includes(id)) {
    throw new Error(
      `${id} is not recorded as applied on this database — nothing to restore. ` +
        `For a new schema change use papr_db_create_migration.`,
    );
  }
  const fullPath = path.join(migrationRoot, "migrations", `${id}.sql`);
  if (await fsPromises.access(fullPath).then(() => true, () => false)) {
    throw new Error(`${id}.sql already exists — applied migrations are never overwritten.`);
  }
  let sql = options.sql;
  if (sql === undefined && options.fromPath) {
    sql = await fsPromises.readFile(options.fromPath, "utf8");
  }
  if (!sql?.trim()) {
    throw new Error("Provide sql or fromPath (owner repo copy or old app-folder copy).");
  }

  const rows = await queryLinkedDbViaTursoReplica(
    source,
    "SELECT m.name AS t, p.name AS c FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table'",
    [],
    { pullBeforeRead: false },
  );
  const live = new Map<string, Set<string>>();
  for (const row of rows.rows) {
    const t = String(row.t).toLowerCase();
    if (!live.has(t)) live.set(t, new Set());
    live.get(t)!.add(String(row.c).toLowerCase());
  }
  const check = R.checkSqlAgainstSchema(sql, live);
  if (check.missing.length > 0) {
    throw new Error(
      `This SQL does not match the live schema (missing: ${check.missing.join(", ")}). ` +
        `It is not the file that was applied — not restoring.`,
    );
  }
  if (check.unverifiable && !options.source) {
    throw new Error(
      "This migration creates no tables/columns that can be verified; pass source (e.g. owner-repo) to record where it came from.",
    );
  }
  const written = await R.writeRestoredMigration({
    migrationRoot,
    migrationId: id,
    sql,
    source: options.source ?? (options.fromPath ? "local-copy" : "provided-sql"),
  });
  return {
    restored: true,
    migrationId: id,
    path: written.fullPath,
    sha256: written.record.sha256,
    checked: R.expectedSchemaFromSql(sql).map((e) => (e.column ? `${e.table}.${e.column}` : e.table)),
  };
}

/**
 * Collapse legacy apps/{appId}/data/databases/{slug}/migrations copies into the
 * real registry folder (see consolidateMigrationFolders.ts). Defaults to a dry run.
 */
export async function paprDbConsolidateMigrationFolders(options: {
  appId: string;
  dryRun?: boolean;
}): Promise<{
  dryRun: boolean;
  results: Array<{ slug: string; dir: string; actions: unknown[] }>;
}> {
  await initializeDatabaseRegistry();
  const dryRun = options.dryRun !== false;
  const { getPaprAppsRoot } = await import("../../../core/utils/paprRoot.js");
  const { registrySlugFromLocalPath } = await import("../DatabaseRegistryService.js");
  const { consolidateShadowDir } = await import("../jobs/consolidateMigrationFolders.js");
  const { readLocalReplicaMigrationIds } = await import("./tursoReplicaMigrationConflict.js");
  const registry = getDatabaseRegistryService();
  const results: Array<{ slug: string; dir: string; actions: unknown[] }> = [];

  for (const record of registry.listBySchemaOwnerApp(options.appId)) {
    const slug = registrySlugFromLocalPath(record.localPath);
    const realRoot = resolveMigrationRootFromDbPath(record.localPath);
    if (!slug || !realRoot) continue;
    const shadowDir = path.join(getPaprAppsRoot(), options.appId, "data", "databases", slug, "migrations");
    const applied = new Set(
      (await readLocalReplicaMigrationIds(resolveSource({ dbId: record.dbId }))).map((id) =>
        String(id).replace(/\.sql$/i, ""),
      ),
    );
    const res = await consolidateShadowDir({
      shadowDir,
      realDir: path.join(realRoot, "migrations"),
      appliedIds: applied,
      dryRun,
    });
    if (res.actions.length > 0) results.push({ slug, dir: shadowDir, actions: res.actions });
  }
  return { dryRun, results };
}

/** Applied-in-ledger migrations whose file is missing (internal rows excluded). */
export async function paprDbMissingMigrationFiles(options: {
  dbId: string;
}): Promise<{ dbId: string; missing: string[] }> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }
  const R = await import("../jobs/restoredMigrations.js");
  const { readLocalReplicaMigrationIds } = await import(
    "./tursoReplicaMigrationConflict.js"
  );
  let files: string[] = [];
  try {
    files = (await fsPromises.readdir(path.join(migrationRoot, "migrations"))).filter((f) =>
      f.endsWith(".sql"),
    );
  } catch {
    /* no folder yet */
  }
  const ids = [...(await readLocalReplicaMigrationIds(source))].map(String);
  return { dbId: options.dbId, missing: R.appliedWithoutFile(ids, files) };
}

export async function paprDbMigrationParity(options: {
  dbId: string;
}): Promise<Awaited<ReturnType<typeof buildMigrationParityReport>>> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }
  return buildMigrationParityReport({
    source,
    migrationRoot,
    dbId: options.dbId,
  });
}

export async function paprDbReconcileSync(options: {
  dbId: string;
  action: ReconcileSyncAction;
  applyToken?: string;
  migrationId?: string;
}): Promise<Awaited<ReturnType<typeof reconcileReplicaSync>>> {
  await initializeDatabaseRegistry();
  const source = resolveSource({ dbId: options.dbId });
  const migrationRoot = resolveMigrationRootFromDbPath(source.dbPath);
  if (!migrationRoot) {
    throw new Error(`No migrations/ folder for database ${options.dbId}`);
  }
  return reconcileReplicaSync({
    source,
    dbId: options.dbId,
    migrationRoot,
    action: options.action,
    applyToken: options.applyToken,
    migrationId: options.migrationId,
  });
}

/**
 * A teammate on the team's shared data does not own its schema: the publisher
 * migrates the shared primary (applyRegistryDatabaseMigrations already skips
 * these copies). Applying here would also start a publish hold this copy can
 * never release — its code reaches the team only by proposal.
 */
async function assertNotCollaboratorOnSharedDatabase(dbId: string): Promise<void> {
  const { isCollaboratorOnSharedDatabase } = await import("../sharedPrimaryTursoResolve.js");
  if (isCollaboratorOnSharedDatabase(dbId)) {
    throw new Error(
      `Database ${dbId} is the team's shared data and the publisher owns its schema. ` +
        "Propose it with submit_cloud_app_pr (a Maintainer/Admin can pass publishNow: true to " +
        "apply it to the team's database and publish), or switch this copy to your own data first.",
    );
  }
}
