/**
 * Independent database registry — ~/Papr/data/databases.json
 *
 * Databases are first-class resources; apps/jobs attach via data-sources.json.
 * Turso short names: legacy j-{jobId8} or d-{dbId8} for standalone DBs.
 */

import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { getPaprDataDir, getPaprRoot } from "../../core/utils/paprRoot.js";
import {
  canPerformWorkspaceWrite,
  getWorkspaceWriteGeneration,
} from "./workspaceWriteGuard.js";
import {
  dbTursoDatabaseName,
  jobTursoDatabaseName,
  resolveTursoShortName,
} from "./tursoDatabaseNaming.js";
import {
  parseDataSourcesFile,
  type AppDataSource,
} from "./appDataSources.js";
import type { DatabaseSyncMode } from "./tursoReplica/tursoReplicaTypes.js";
import { defaultSyncModeForNewRegistryDb } from "../utils/tursoReplicaEnabled.js";
import { isJobScratchDatabasePath } from "./jobs/jobScratchDatabasePath.js";
import { assignMissingLocalPaths } from "./registryLocalPathAssign.js";
import {
  assertEligibleRegistryLocalPath,
  isEligibleRegistryLocalPath,
} from "./registryDatabaseEligibility.js";

export const DATABASES_REGISTRY_FILENAME = "databases.json";

export type DatabaseIsolation = "shared" | "per-user";
export type DatabaseStatus = "active" | "tombstone";

export type TableAccess = "private" | "public";

export function normalizeTableName(table: string): string {
  const name = table.trim().replace(/^["'`[]|["'`\]]$/g, "").toLowerCase();
  if (!/^[a-z_][a-z0-9_$]*$/.test(name)) {
    throw new Error(`Invalid table name: ${table}`);
  }
  return name;
}

/** Private tables declared on a registry record (lower-case). */
export function privateTablesOf(
  record: Pick<DatabaseRecord, "privateTables"> | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const t of record?.privateTables ?? []) {
    try {
      out.add(normalizeTableName(t));
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

export interface DatabaseRecord {
  dbId: string;
  localPath: string;
  tursoShortName: string;
  label?: string;
  ownerJobId?: string;
  /** App whose repo ships migrations/ for this dbId (one owner per shared db). */
  schemaOwnerAppId?: string;
  isolation: DatabaseIsolation;
  /**
   * Tables declared private (lower-case names). Raw /api/db/* SQL from the
   * browser is refused on these for non-owners; rows are read through backend
   * actions filtered by `_acl`. Ships with app code via linked-databases.json,
   * so the switch goes live in the same publish as the frontend fix.
   * Omitted / empty = every table public (default).
   */
  privateTables?: string[];
  status: DatabaseStatus;
  /** legacy = CDC/log path; replica = Turso Sync (@tursodatabase/sync). */
  syncMode?: DatabaseSyncMode;
  cutoverAt?: string;
  /** True while cutover is running — cleared on success or rollback (crash resume). */
  cutoverInProgress?: boolean;
  cutoverStartedAt?: string;
  cutoverBlocked?: boolean;
  cutoverBlockReason?: string;
  lastReplicaPushError?: string;
  /** ISO timestamp of last successful replica push (Plan A phantom CDC guard). */
  lastReplicaPushAt?: string;
  /** ISO timestamp of last local replica mutation (DML/DDL/migration). */
  lastReplicaLocalMutationAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Fields an app-repo registry file may update on an existing local record. */
const REGISTRY_FILE_PORTABLE_FIELDS = [
  "tursoShortName",
  "label",
  "ownerJobId",
  "schemaOwnerAppId",
  "isolation",
  "privateTables",
  "status",
] as const;

export interface DatabaseRegistrySaveOptions {
  /** Local-only bookkeeping (replica push timestamps) — skip memory server upload. */
  skipCloudUpload?: boolean;
}

export interface DatabasesRegistryFile {
  version: 1;
  databases: Record<string, DatabaseRecord>;
}

function defaultRegistry(): DatabasesRegistryFile {
  return { version: 1, databases: {} };
}

export function normalizeDbPath(dbPath: string): string {
  return path.normalize(dbPath);
}

/** Slug segment from a registry db path (`data/databases/{slug}/data.db`). */
/**
 * Active records that share one local file. Identity is the dbId; two dbIds on
 * one data.db means two sync engines claim the file and each app reads the
 * other database's rows. Returns path → dbIds for every collision.
 */
export function findRegistryLocalPathCollisions(
  state: DatabasesRegistryFile,
): Map<string, string[]> {
  const byPath = new Map<string, string[]>();
  for (const [dbId, record] of Object.entries(state.databases)) {
    if (record?.status !== "active" || !record.localPath?.trim()) {
      continue;
    }
    const key = normalizeDbPath(record.localPath);
    byPath.set(key, [...(byPath.get(key) ?? []), dbId]);
  }
  return new Map([...byPath].filter(([, ids]) => ids.length > 1));
}

export function registrySlugFromLocalPath(localPath: string): string | null {
  const normalized = localPath.replace(/\\/g, "/");
  const match = normalized.match(/\/data\/databases\/([^/]+)\/data\.db$/);
  return match?.[1] ?? null;
}

export function dbIdFromPath(dbPath: string): string {
  const hash = createHash("sha256")
    .update(normalizeDbPath(dbPath))
    .digest("hex")
    .slice(0, 8);
  return `db-${hash}`;
}

export function newDbId(): string {
  return `db-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

export function tursoNameForRecord(
  record: Pick<
    DatabaseRecord,
    "dbId" | "tursoShortName" | "ownerJobId" | "isolation"
  >,
  userId?: string,
): string {
  return resolveTursoShortName(
    {
      dbId: record.dbId,
      tursoShortName: record.tursoShortName,
      ownerJobId: record.ownerJobId,
      isolation: record.isolation,
    },
    userId,
  );
}

/** Resolve Turso short name for a linked data source (registry → jobId fallback). */
export function resolveTursoDatabaseNameForSource(
  source: AppDataSource,
  userId?: string,
): string | null {
  const registry = getDatabaseRegistryService();
  if (source.dbId) {
    const record = registry.getById(source.dbId);
    if (record) {
      return tursoNameForRecord(record, userId);
    }
    return dbTursoDatabaseName(source.dbId);
  }
  const byPath = registry.getByPath(source.dbPath);
  if (byPath) {
    return tursoNameForRecord(byPath, userId);
  }
  if (source.jobId) {
    return jobTursoDatabaseName(source.jobId);
  }
  return null;
}

/** A local file with real content (promotion / bundle import) — not an empty placeholder. */
function hasPopulatedFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

let registryInstance: DatabaseRegistryService | null = null;

export class DatabaseRegistryService {
  private registryPath: string;
  private appsRootDir: string;
  private cache: DatabasesRegistryFile | null = null;
  private saveLock: Promise<void> | null = null;
  private boundPaprDir: string | null = null;
  private boundWriteGeneration: number | null = null;

  constructor(paprDataDir?: string, appsRootDir?: string) {
    const dataDir = paprDataDir ?? getPaprDataDir();
    this.registryPath = path.join(dataDir, DATABASES_REGISTRY_FILENAME);
    this.appsRootDir =
      appsRootDir ?? path.join(path.dirname(dataDir), "apps");
  }

  async initialize(): Promise<void> {
    this.bindWorkspaceWriteContext();
    this.cache = await this.loadAfterPendingSaves();
    await this.backfillFromAppsIfNeeded();
    // Records adopted from the cloud registry arrive with localPath "" (paths are
    // stripped before upload). Give each one this machine's standard path.
    const assigned = assignMissingLocalPaths(
      this.cache.databases,
      path.dirname(this.registryPath),
    );
    if (assigned.length > 0) {
      console.warn(`[DatabaseRegistry] Assigned local paths to ${assigned.join(", ")}`);
      await this.save(this.cache, { skipCloudUpload: true });
    }
    for (const [localPath, dbIds] of findRegistryLocalPathCollisions(this.cache)) {
      console.warn(
        `[DatabaseRegistry] ${dbIds.length} databases share one local file ${localPath}: ${dbIds.join(", ")}. ` +
          "Each needs its own folder — reads/writes are mixing databases.",
      );
    }
  }

  private bindWorkspaceWriteContext(): void {
    this.boundPaprDir = getPaprRoot();
    this.boundWriteGeneration = getWorkspaceWriteGeneration();
  }

  private isWriteContextValid(context: string): boolean {
    if (this.boundPaprDir === null || this.boundWriteGeneration === null) {
      return true;
    }
    return canPerformWorkspaceWrite(
      this.boundWriteGeneration,
      this.boundPaprDir,
      context,
    );
  }

  getRegistryPath(): string {
    return this.registryPath;
  }

  /**
   * Reload from disk in the same queue as save(). A reload that read the file
   * while a save was still writing it got the old contents, then replaced the
   * cache after the save finished; the next save wrote that stale copy back
   * and silently dropped the saved change (e.g. an install's syncMode).
   */
  private async loadAfterPendingSaves(): Promise<DatabasesRegistryFile> {
    const previous = this.saveLock ?? Promise.resolve();
    let loaded: DatabasesRegistryFile = defaultRegistry();
    const op = (async () => {
      await previous.catch(() => {});
      loaded = await this.load();
    })();
    this.saveLock = op;
    try {
      await op;
    } finally {
      if (this.saveLock === op) this.saveLock = null;
    }
    return loaded;
  }

  private async load(): Promise<DatabasesRegistryFile> {
    try {
      const raw = await fs.promises.readFile(this.registryPath, "utf8");
      const parsed = JSON.parse(raw) as DatabasesRegistryFile;
      if (parsed?.databases && typeof parsed.databases === "object") {
        return parsed;
      }
    } catch {
      /* first run */
    }
    return defaultRegistry();
  }

  private async save(
    state: DatabasesRegistryFile,
    options?: DatabaseRegistrySaveOptions,
  ): Promise<void> {
    if (!this.isWriteContextValid("databases.json save")) {
      return;
    }
    // Chain onto whatever is in flight instead of `if (lock) await lock`.
    // Two callers arriving while saveLock was null both skipped the await and
    // both assigned, so they ran concurrently — and with a tmp name built only
    // from pid+ms they collided on the SAME file. The loser's rename then hit
    // "ENOENT: rename databases.json.tmp-... -> databases.json", which is what
    // crashed sequence editing (delete step + add step + change delay fire
    // several /api/db/write calls in the same millisecond).
    const previous = this.saveLock ?? Promise.resolve();

    this.saveLock = (async () => {
      await previous.catch(() => {});
      // Random suffix: pid+ms is not unique within a single process tick.
      const unique = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const tmpPath = `${this.registryPath}.tmp-${unique}`;
      await fs.promises.mkdir(path.dirname(this.registryPath), {
        recursive: true,
      });
      await fs.promises.writeFile(tmpPath, JSON.stringify(state, null, 2), "utf8");
      await fs.promises.rename(tmpPath, this.registryPath);
      this.cache = state;

      // Cloud upload is deliberately NOT awaited. It fetches the memory server
      // with a 15s timeout, and awaiting it made every registry save — i.e.
      // every /api/app/backend write that touches a linked DB — block on a
      // network round trip. In the app that surfaced as "Adding..." hanging for
      // seconds and deletes reporting "Could not delete" after the write had
      // already succeeded on disk.
      //
      // Durability is unaffected: the file rename above is the source of truth,
      // and a failed upload is retried from the metadata outbox.
      //
      // Replica push timestamps are local bookkeeping only — memory server ignores
      // them, so skip uploading ~50KB full registry snapshots on every row write.
      if (!options?.skipCloudUpload) {
        const paprDir = path.dirname(path.dirname(this.registryPath));
        void (async () => {
          try {
            const { syncDatabasesRegistryToCloudCoalesced } = await import(
              "./syncV3/databasesRegistryCloudSync.js"
            );
            await syncDatabasesRegistryToCloudCoalesced(paprDir, state, {
              force: true,
            });
          } catch (err) {
            console.warn(
              "[DatabaseRegistry] cloud upload failed:",
              (err as Error).message.slice(0, 120),
            );
          }
        })();
      }
    })();

    const mine = this.saveLock;
    try {
      await mine;
    } finally {
      // Only clear the tail. Unconditional `= null` let a later caller chain
      // onto a lock this one had already dropped, reopening the same race.
      if (this.saveLock === mine) this.saveLock = null;
    }
  }

  private getState(): DatabasesRegistryFile {
    return this.cache ?? defaultRegistry();
  }

  getById(dbId: string): DatabaseRecord | undefined {
    const record = this.getState().databases[dbId];
    if (!record || record.status === "tombstone") {
      return undefined;
    }
    return record;
  }

  async updateLocalPath(dbId: string, localPath: string): Promise<void> {
    const state = this.getState();
    const record = state.databases[dbId];
    if (!record || record.status === "tombstone") {
      return;
    }
    const owner = this.getByPath(localPath);
    if (owner && owner.dbId !== dbId) {
      // Path repairs run at startup — never crash, never merge two databases.
      console.warn(
        `[DatabaseRegistry] Refusing to point ${dbId} at ${localPath}: that file belongs to ${owner.dbId}.`,
      );
      return;
    }
    state.databases[dbId] = {
      ...record,
      localPath: normalizeDbPath(localPath),
      updatedAt: new Date().toISOString(),
    };
    await this.save(state);
  }

  /** Mark legacy database as cut over to Plan A replica sync. */
  async markSyncModeReplicaCutover(dbId: string): Promise<void> {
    const state = this.getState();
    const record = state.databases[dbId];
    if (!record || record.status === "tombstone") {
      return;
    }
    const now = new Date().toISOString();
    state.databases[dbId] = {
      ...record,
      syncMode: "replica",
      cutoverAt: now,
      cutoverInProgress: false,
      cutoverStartedAt: undefined,
      cutoverBlocked: false,
      cutoverBlockReason: undefined,
      updatedAt: now,
    };
    await this.save(state);
  }

  async updateReplicaPushState(
    dbId: string,
    patch: {
      lastReplicaPushError?: string | null;
      lastReplicaPushAt?: string | null;
      lastReplicaLocalMutationAt?: string | null;
      cutoverBlocked?: boolean;
      cutoverBlockReason?: string | null;
      cutoverInProgress?: boolean;
      cutoverStartedAt?: string | null;
    },
  ): Promise<void> {
    const state = this.getState();
    const record = state.databases[dbId];
    if (!record || record.status === "tombstone") {
      return;
    }
    state.databases[dbId] = {
      ...record,
      ...(patch.lastReplicaPushError !== undefined
        ? {
            lastReplicaPushError:
              patch.lastReplicaPushError === null
                ? undefined
                : patch.lastReplicaPushError,
          }
        : {}),
      ...(patch.lastReplicaPushAt !== undefined
        ? {
            lastReplicaPushAt:
              patch.lastReplicaPushAt === null
                ? undefined
                : patch.lastReplicaPushAt,
          }
        : {}),
      ...(patch.lastReplicaLocalMutationAt !== undefined
        ? {
            lastReplicaLocalMutationAt:
              patch.lastReplicaLocalMutationAt === null
                ? undefined
                : patch.lastReplicaLocalMutationAt,
          }
        : {}),
      ...(patch.cutoverBlocked !== undefined
        ? { cutoverBlocked: patch.cutoverBlocked }
        : {}),
      ...(patch.cutoverBlockReason !== undefined
        ? {
            cutoverBlockReason:
              patch.cutoverBlockReason === null
                ? undefined
                : patch.cutoverBlockReason,
          }
        : {}),
      ...(patch.cutoverInProgress !== undefined
        ? { cutoverInProgress: patch.cutoverInProgress }
        : {}),
      ...(patch.cutoverStartedAt !== undefined
        ? {
            cutoverStartedAt:
              patch.cutoverStartedAt === null
                ? undefined
                : patch.cutoverStartedAt,
          }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    await this.save(state, { skipCloudUpload: true });
  }

  getByPath(dbPath: string): DatabaseRecord | undefined {
    const normalized = normalizeDbPath(dbPath);
    for (const record of Object.values(this.getState().databases)) {
      if (
        record.status === "active" &&
        normalizeDbPath(record.localPath) === normalized
      ) {
        return record;
      }
    }
    return undefined;
  }

  listActive(): DatabaseRecord[] {
    return Object.values(this.getState().databases).filter(
      (r) => r.status === "active",
    );
  }

  async register(input: {
    localPath: string;
    label?: string;
    ownerJobId?: string;
    schemaOwnerAppId?: string;
    isolation?: DatabaseIsolation;
    dbId?: string;
    tursoShortName?: string;
    /**
     * Caller already decided (cloud install). Omit to let
     * chooseSyncModeForNewDatabase() decide — the normal case.
     */
    syncMode?: DatabaseSyncMode | null;
  }): Promise<DatabaseRecord> {
    const normalizedPath = normalizeDbPath(input.localPath);
    if (isJobScratchDatabasePath(normalizedPath)) {
      throw new Error(
        `Refusing to register job scratch in databases.json: ${normalizedPath}. ` +
          "Use data/databases/{slug}/data.db for app data; Jobs/{id}/data/data.db is local job infra only.",
      );
    }
    const existing = this.getByPath(normalizedPath);
    if (existing) {
      return existing;
    }

    const dbId = input.dbId ?? newDbId();
    const now = new Date().toISOString();
    const tursoShortName =
      input.tursoShortName ??
      (input.ownerJobId
        ? jobTursoDatabaseName(input.ownerJobId)
        : dbTursoDatabaseName(dbId));

    const syncMode =
      input.syncMode === null
        ? undefined
        : input.syncMode ??
          defaultSyncModeForNewRegistryDb({
            hasExistingLocalData: hasPopulatedFile(normalizedPath),
          });
    const record: DatabaseRecord = {
      dbId,
      localPath: normalizedPath,
      tursoShortName,
      ...(input.label ? { label: input.label } : {}),
      ...(input.ownerJobId ? { ownerJobId: input.ownerJobId } : {}),
      ...(input.schemaOwnerAppId
        ? { schemaOwnerAppId: input.schemaOwnerAppId }
        : {}),
      isolation: input.isolation ?? "shared",
      status: "active",
      ...(syncMode ? { syncMode } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const state = this.getState();
    state.databases[dbId] = record;
    await this.save(state);

    if (syncMode === "replica") {
      try {
        const { provisionTursoReplicaForRecord } = await import(
          "./tursoReplica/tursoReplicaProvision.js"
        );
        await provisionTursoReplicaForRecord(record);
        await this.updateReplicaPushState(dbId, { lastReplicaPushError: null });
      } catch (error) {
        const message = (error as Error).message.slice(0, 500);
        console.warn(
          `[DatabaseRegistry] Turso replica provision failed for ${dbId}: ${message}`,
        );
        await this.updateReplicaPushState(dbId, {
          lastReplicaPushError: message,
        });
      }
    }
    // cloud-direct needs no provisioning: the Turso primary is created on the
    // first credential fetch, and there is deliberately no local file.

    return record;
  }

  /**
   * Set the storage mode on an existing record. Cloud install uses this after
   * the registry merge (see provisionInstalledDatabase), which then does the
   * provisioning for the chosen mode.
   */
  async assignSyncMode(
    dbId: string,
    syncMode: DatabaseSyncMode | undefined,
  ): Promise<DatabaseRecord | undefined> {
    const state = this.getState();
    const record = state.databases[dbId];
    if (!record || record.status === "tombstone") {
      return undefined;
    }
    if (
      syncMode === "replica" &&
      !isEligibleRegistryLocalPath(record.localPath)
    ) {
      throw new Error(
        `Cannot assign syncMode=replica to job scratch path: ${record.localPath}`,
      );
    }
    const { syncMode: _previous, ...rest } = record;
    const next: DatabaseRecord = {
      ...rest,
      ...(syncMode ? { syncMode } : {}),
      updatedAt: new Date().toISOString(),
    };
    state.databases[dbId] = next;
    await this.save(state);
    return next;
  }

  async ensureForPath(
    dbPath: string,
    options?: {
      label?: string;
      ownerJobId?: string;
      schemaOwnerAppId?: string;
    },
  ): Promise<DatabaseRecord> {
    const normalized = normalizeDbPath(dbPath);
    const existing = this.getByPath(normalized);
    if (existing) {
      const ownerJobId = options?.ownerJobId;
      const schemaOwnerAppId = options?.schemaOwnerAppId;
      if (
        (ownerJobId && !existing.ownerJobId) ||
        (schemaOwnerAppId && !existing.schemaOwnerAppId)
      ) {
        const state = this.getState();
        state.databases[existing.dbId] = {
          ...existing,
          ...(ownerJobId && !existing.ownerJobId ? { ownerJobId } : {}),
          ...(schemaOwnerAppId && !existing.schemaOwnerAppId
            ? { schemaOwnerAppId }
            : {}),
          updatedAt: new Date().toISOString(),
        };
        await this.save(state);
        return state.databases[existing.dbId]!;
      }
      return existing;
    }

    const deterministicId = dbIdFromPath(normalized);
    return this.register({
      dbId: deterministicId,
      localPath: normalized,
      label: options?.label,
      ownerJobId: options?.ownerJobId,
      schemaOwnerAppId: options?.schemaOwnerAppId,
    });
  }

  /** Drop an app's schema ownership (the database outlives the app). Returns how many changed. */
  async releaseSchemaOwner(appId: string): Promise<number> {
    const owned = this.listBySchemaOwnerApp(appId);
    if (!owned.length) return 0;
    const state = this.getState();
    const now = new Date().toISOString();
    for (const record of owned) {
      const next = { ...state.databases[record.dbId]!, updatedAt: now };
      delete next.schemaOwnerAppId;
      state.databases[record.dbId] = next;
    }
    await this.save(state);
    return owned.length;
  }

  /** Registry DBs whose migration SQL ships in this app's repo (schema owner). */
  listBySchemaOwnerApp(appId: string): DatabaseRecord[] {
    const trimmed = appId.trim();
    if (!trimmed) {
      return [];
    }
    return Object.values(this.getState().databases).filter(
      (record) =>
        record.status === "active" && record.schemaOwnerAppId === trimmed,
    );
  }

  isSchemaOwner(appId: string, dbId: string): boolean {
    const record = this.getById(dbId);
    return record?.schemaOwnerAppId === appId.trim();
  }

  async setIsolation(
    dbId: string,
    isolation: DatabaseIsolation,
  ): Promise<DatabaseRecord> {
    const state = this.getState();
    const record = state.databases[dbId];
    if (!record || record.status !== "active") {
      throw new Error(`Database not found: ${dbId}`);
    }
    record.isolation = isolation;
    record.updatedAt = new Date().toISOString();
    await this.save(state);
    return record;
  }

  /** Declare one table private or public. Returns the updated private list. */
  async setTableAccess(
    dbId: string,
    table: string,
    access: TableAccess,
  ): Promise<string[]> {
    const state = this.getState();
    const record = state.databases[dbId];
    if (!record || record.status !== "active") {
      throw new Error(`Database not found: ${dbId}`);
    }
    const name = normalizeTableName(table);
    const next = new Set((record.privateTables ?? []).map(normalizeTableName));
    if (access === "private") next.add(name);
    else next.delete(name);
    record.privateTables = [...next].sort();
    if (record.privateTables.length === 0) delete record.privateTables;
    record.updatedAt = new Date().toISOString();
    await this.save(state);
    return record.privateTables ?? [];
  }

  async tombstone(
    dbId: string,
    options?: DatabaseRegistrySaveOptions,
  ): Promise<void> {
    const state = this.getState();
    const record = state.databases[dbId];
    if (!record) {
      return;
    }
    const { assertMayTombstoneDatabaseRecord } = await import(
      "./databaseRegistryTombstonePolicy.js"
    );
    assertMayTombstoneDatabaseRecord(record);
    record.status = "tombstone";
    record.updatedAt = new Date().toISOString();
    await this.save(state, options);
  }

  /**
   * Count app data-source references to a database (by dbId or normalized path).
   */
  async countReferences(dbId: string, dbPath: string): Promise<number> {
    const normalized = normalizeDbPath(dbPath);
    if (!fs.existsSync(this.appsRootDir)) {
      return 0;
    }

    const entries = await fs.promises.readdir(this.appsRootDir, {
      withFileTypes: true,
    });
    let count = 0;

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const configPath = path.join(
        this.appsRootDir,
        entry.name,
        "data-sources.json",
      );
      let raw: string;
      try {
        raw = await fs.promises.readFile(configPath, "utf8");
      } catch {
        continue;
      }
      try {
        const config = parseDataSourcesFile(raw);
        for (const source of config.sources) {
          if (
            source.dbId === dbId ||
            normalizeDbPath(source.dbPath) === normalized
          ) {
            count += 1;
          }
        }
      } catch {
        continue;
      }
    }

    return count;
  }

  /** App IDs whose data-sources.json references this database. */
  async listReferencingAppIds(
    dbId: string,
    dbPath: string,
  ): Promise<string[]> {
    const normalized = normalizeDbPath(dbPath);
    if (!fs.existsSync(this.appsRootDir)) {
      return [];
    }

    const appIds: string[] = [];
    const entries = await fs.promises.readdir(this.appsRootDir, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const configPath = path.join(
        this.appsRootDir,
        entry.name,
        "data-sources.json",
      );
      let raw: string;
      try {
        raw = await fs.promises.readFile(configPath, "utf8");
      } catch {
        continue;
      }
      try {
        const config = parseDataSourcesFile(raw);
        const matches = config.sources.some(
          (source) =>
            source.dbId === dbId ||
            normalizeDbPath(source.dbPath) === normalized,
        );
        if (matches) {
          appIds.push(entry.name);
        }
      } catch {
        continue;
      }
    }

    return appIds;
  }

  /**
   * Backfill registry from existing app data-sources (dedupe by normalized dbPath).
   */
  async backfillFromAppsIfNeeded(): Promise<number> {
    if (!fs.existsSync(this.appsRootDir)) {
      return 0;
    }

    const entries = await fs.promises.readdir(this.appsRootDir, {
      withFileTypes: true,
    });
    const byPath = new Map<
      string,
      {
        dbPath: string;
        label?: string;
        ownerJobId?: string;
        schemaOwnerAppId?: string;
      }
    >();

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const configPath = path.join(
        this.appsRootDir,
        entry.name,
        "data-sources.json",
      );
      let raw: string;
      try {
        raw = await fs.promises.readFile(configPath, "utf8");
      } catch {
        continue;
      }
      try {
        const config = parseDataSourcesFile(raw);
        for (const source of config.sources) {
          if (!source.dbPath) {
            continue;
          }
          const normalized = normalizeDbPath(source.dbPath);
          if (isJobScratchDatabasePath(normalized)) {
            console.warn(
              `[DatabaseRegistry] Skipping job scratch dbPath in data-sources sync: ${normalized}`,
            );
            continue;
          }
          if (
            source.dbId &&
            this.getState().databases[source.dbId]?.status === "tombstone"
          ) {
            // The app points at a database that was deleted (e.g. an install
            // rollback that has not removed the app folder yet). Registering
            // the path again would mint a new id — and on replica devices a
            // new cloud database — for something that was just cleaned up.
            continue;
          }
          const existing = byPath.get(normalized);
          if (!existing) {
            byPath.set(normalized, {
              dbPath: normalized,
              label: source.alias,
              ownerJobId: source.jobId,
              schemaOwnerAppId: entry.name,
            });
          } else {
            if (!existing.ownerJobId && source.jobId) {
              existing.ownerJobId = source.jobId;
            }
            if (!existing.schemaOwnerAppId) {
              existing.schemaOwnerAppId = entry.name;
            }
          }
        }
      } catch {
        continue;
      }
    }

    let added = 0;
    for (const item of byPath.values()) {
      const before = this.getByPath(item.dbPath);
      await this.ensureForPath(item.dbPath, {
        label: item.label,
        ownerJobId: item.ownerJobId,
        schemaOwnerAppId: item.schemaOwnerAppId,
      });
      if (!before) {
        added += 1;
      }
    }
    return added;
  }

  enrichSource(source: AppDataSource): AppDataSource {
    const record = this.getRecordForSource(source);
    if (!record) {
      return source;
    }
    if (source.dbId === record.dbId) {
      return source;
    }
    return { ...source, dbId: record.dbId };
  }

  /** Lookup by dbId, then normalized dbPath. */
  getRecordForSource(source: AppDataSource): DatabaseRecord | undefined {
    if (source.dbId) {
      const byId = this.getById(source.dbId);
      if (byId) {
        return byId;
      }
    }
    if (source.dbPath) {
      return this.getByPath(source.dbPath);
    }
    return undefined;
  }

  /**
   * Merge registry entries from synced git / an app's linked-databases.json.
   * Does not write disk. Existing local records only take portable fields;
   * machine state (connection mode, paths, replica bookkeeping) stays local.
   */
  mergeFromRegistryFile(raw: string): number {
    let parsed: DatabasesRegistryFile;
    try {
      parsed = JSON.parse(raw) as DatabasesRegistryFile;
    } catch {
      return 0;
    }
    if (!parsed?.databases || typeof parsed.databases !== "object") {
      return 0;
    }

    const state = this.getState();
    let merged = 0;
    for (const [dbId, incoming] of Object.entries(parsed.databases)) {
      if (!incoming || incoming.status === "tombstone") {
        continue;
      }
      const existing = state.databases[dbId];
      if (existing && existing.status !== "tombstone") {
        // App-repo copies (linked-databases.json) only carry portable fields and no
        // reliable timestamps. Overlay the portable fields; never take machine state
        // (localPath, cutover/replica bookkeeping, this machine's connection mode)
        // from a file another machine — e.g. a cloud sandbox — wrote. The one
        // syncMode change accepted is a protocol upgrade: legacy → replica after a
        // cutover elsewhere. A local replica or cloud-direct record is never touched.
        // Full registry copies (databases.json) carry updatedAt: keep "newer wins".
        // Portable app-repo copies have no timestamp; they are the published truth.
        if (incoming.updatedAt && existing.updatedAt && incoming.updatedAt <= existing.updatedAt) {
          continue;
        }
        let changed = false;
        const next: DatabaseRecord = { ...existing };
        const incomingMode = incoming.syncMode === "cloud-direct" ? "replica" : incoming.syncMode;
        if (
          incomingMode === "replica" &&
          (existing.syncMode === undefined || existing.syncMode === "legacy")
        ) {
          next.syncMode = "replica";
          changed = true;
        }
        for (const field of REGISTRY_FILE_PORTABLE_FIELDS) {
          // No privateTables in a record = every table public (not "unknown").
          const value = field === "privateTables" ? (incoming.privateTables ?? []) : incoming[field];
          if (value === undefined) continue;
          if (field === "privateTables" && (existing.privateTables ?? []).length === 0 && (value as string[]).length === 0) continue;
          if (JSON.stringify(existing[field]) === JSON.stringify(value)) continue;
          (next as unknown as Record<string, unknown>)[field] = value;
          changed = true;
        }
        if (changed) {
          if (incoming.updatedAt) next.updatedAt = incoming.updatedAt;
          state.databases[dbId] = next;
          merged += 1;
        }
        continue;
      }
      // New to this machine: adopt the database's protocol, not the writer's
      // connection mode (cloud-direct → replica) or its bookkeeping.
      const { syncMode: foreignSyncMode, cutoverInProgress: _c, cutoverBlocked: _b,
        cutoverBlockReason: _r, lastReplicaPushError: _e, lastReplicaPushAt: _p,
        lastReplicaLocalMutationAt: _m, ...rest } = incoming;
      const now = new Date().toISOString();
      // Cloud copies carry localPath "" (paths stripped before upload) and keep
      // replica. A real path that is job scratch is not a replica DB — drop it.
      const incomingPath = incoming.localPath?.trim() ?? "";
      const scratchReplica =
        incomingPath.length > 0 && !isEligibleRegistryLocalPath(incomingPath);
      const mapped = foreignSyncMode === "cloud-direct" ? "replica" : foreignSyncMode;
      const protocol = scratchReplica && mapped === "replica" ? undefined : mapped;
      state.databases[dbId] = {
        ...rest,
        ...(protocol ? { syncMode: protocol } : {}),
        localPath: incoming.localPath ?? "",
        createdAt: incoming.createdAt || now,
        updatedAt: incoming.updatedAt || now,
      } as DatabaseRecord;
      merged += 1;
    }
    // New-to-this-machine records carry localPath "" — assign before anything opens them.
    assignMissingLocalPaths(state.databases, path.dirname(this.registryPath));
    this.cache = state;
    return merged;
  }

  /**
   * Register databases an app's linked-databases.json declares that this
   * workspace has never seen (a merged proposal or Get updates brought a new
   * link), and persist them. Existing records are left alone. Without this the
   * link only lived in the in-memory cache, so the next publish reconcile saw
   * the dbId as deleted and removed it from data-sources.json.
   */
  async adoptLinkedDatabasesFile(raw: string): Promise<string[]> {
    let parsed: DatabasesRegistryFile;
    try {
      parsed = JSON.parse(raw) as DatabasesRegistryFile;
    } catch {
      return [];
    }
    if (!parsed?.databases || typeof parsed.databases !== "object") return [];
    if (!this.cache) this.cache = await this.load();
    const state = this.getState();
    const fresh: Record<string, DatabaseRecord> = {};
    for (const [dbId, record] of Object.entries(parsed.databases)) {
      if (!record || record.status === "tombstone" || !dbId.startsWith("db-")) continue;
      if (state.databases[dbId]) continue;
      fresh[dbId] = record;
    }
    const ids = Object.keys(fresh);
    if (ids.length === 0) return [];
    this.mergeFromRegistryFile(JSON.stringify({ version: 1, databases: fresh }));
    await this.save(this.getState());
    return ids;
  }

  /**
   * Ensure an in-memory registry record exists for Turso routing (cloud fallback).
   * Only used when databases.json is missing entries — assumes shared isolation.
   */
  ensureRecordForSource(source: AppDataSource): DatabaseRecord {
    const existing = this.getRecordForSource(source);
    if (existing) {
      return existing;
    }

    if (!source.dbPath) {
      throw new Error(
        `Cannot resolve database registry record for source ${source.alias}: missing dbPath`,
      );
    }

    const normalizedPath = normalizeDbPath(source.dbPath);
    assertEligibleRegistryLocalPath(normalizedPath);
    const dbId = source.dbId ?? dbIdFromPath(normalizedPath);
    const now = new Date().toISOString();
    const record: DatabaseRecord = {
      dbId,
      localPath: normalizedPath,
      tursoShortName: source.jobId
        ? jobTursoDatabaseName(source.jobId)
        : dbTursoDatabaseName(dbId),
      ...(source.alias ? { label: source.alias } : {}),
      ...(source.jobId ? { ownerJobId: source.jobId } : {}),
      isolation: "shared",
      status: "active",
      createdAt: now,
      updatedAt: now,
    };

    const state = this.getState();
    state.databases[dbId] = record;
    this.cache = state;
    return record;
  }
}

export function getDatabaseRegistryService(): DatabaseRegistryService {
  if (!registryInstance) {
    registryInstance = new DatabaseRegistryService();
  }
  return registryInstance;
}

export async function initializeDatabaseRegistry(): Promise<DatabaseRegistryService> {
  const service = getDatabaseRegistryService();
  await service.initialize();
  return service;
}

/** Reset singleton after org/namespace workspace switch. */
export function resetDatabaseRegistryForWorkspaceSwitch(): void {
  registryInstance = null;
}
