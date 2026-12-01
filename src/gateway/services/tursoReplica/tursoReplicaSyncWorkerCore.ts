/**
 * Sync worker core — WORKER PROCESS ONLY (and the in-process test shim).
 *
 * Owns the native Database handles and executes protocol requests against them. No I/O
 * here; tursoReplicaSyncWorkerEntry.ts wraps this in stdin/stdout. Keeping the engine logic
 * separate lets tests exercise it under a mocked `@tursodatabase/sync` without a child
 * process, while production still never loads the engine in the gateway.
 */

import { DatabaseConnectionTrace, databaseTracingEnabled } from "../databaseDiagnostics/trace.js";

import { connectTursoReplica } from "./tursoReplicaConnect.js";
import type {
  TursoSyncWorkerRequest,
  TursoSyncWorkerResult,
} from "./tursoReplicaSyncWorkerProtocol.js";
import { TursoReplicaPathScheduler } from "./tursoReplicaPathScheduler.js";
import { isReplicaRemoteHttpError } from "./tursoReplicaErrors.js";
import {
  applyMigrationInTx,
  type MigrationTx,
} from "../jobs/migrationAtomicApply.js";
import type { TursoSyncWorkerMigrateResult } from "./tursoReplicaSyncWorkerProtocol.js";
import type { TursoSyncWorkerOpTiming } from "./tursoReplicaSyncWorkerProtocol.js";
import {
  buildConflictPlan,
  landedQuery,
  makeConflictTransform,
  readSchema,
  type ConflictPlan,
  type RewriteCandidate,
} from "./replicaUniqueConflictTransform.js";

type Db = Awaited<ReturnType<typeof connectTursoReplica>>;

const IDLE_CLOSE_MS = 5 * 60_000;

interface Handle {
  db: Db;
  trace?: DatabaseConnectionTrace;
  idleTimer: NodeJS.Timeout | null;
}

/** Per-path state for the unique-conflict transform (survives handle reopen). */
interface ConflictState {
  plan: ConflictPlan;
  rewritten: RewriteCandidate[];
}

export type WorkerLogger = (message: string) => void;

function isParallelReadWorkerOp(op: TursoSyncWorkerRequest["op"]): boolean {
  return op === "query" || op === "queryBatch";
}

function isExclusiveInteractiveWorkerOp(op: TursoSyncWorkerRequest["op"]): boolean {
  return (
    op === "write" || op === "exec" || op === "migrate" || op === "connect" || op === "close"
  );
}

export class TursoSyncWorkerCore {
  private readonly handles = new Map<string, Handle>();
  private readonly opening = new Map<string, Promise<Db>>();
  /**
   * Latest token the gateway sent for each path. The engine reads it through a
   * function before every remote request, so a refreshed token takes effect on the
   * open handle; no reopen needed.
   */
  private readonly tokens = new Map<string, string>();
  private readonly scheduler = new TursoReplicaPathScheduler();
  private readonly conflicts = new Map<string, ConflictState>();

  constructor(private readonly log: WorkerLogger = () => {}) {}

  /** Per-path scheduling; read queries may run parallel to pull when relaxed. */
  run(
    request: TursoSyncWorkerRequest,
  ): Promise<{ result: TursoSyncWorkerResult; opTiming: TursoSyncWorkerOpTiming }> {
    const queuedAt = Date.now();
    const runTask = () => this.handle(request, queuedAt);
    if (isParallelReadWorkerOp(request.op)) {
      return this.scheduler.runParallelRead(request.localPath, runTask);
    }
    if (isExclusiveInteractiveWorkerOp(request.op)) {
      return this.scheduler.runInteractive(request.localPath, runTask);
    }
    return this.scheduler.runBackground(request.localPath, runTask);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.handles.keys()].map((p) => this.closeHandle(p)));
  }

  openCount(): number {
    return this.handles.size;
  }

  private async handle(
    request: TursoSyncWorkerRequest,
    queuedAt: number,
  ): Promise<{ result: TursoSyncWorkerResult; opTiming: TursoSyncWorkerOpTiming }> {
    const startedAt = Date.now();
    const hadHandle = this.handles.has(request.localPath);
    let outcome = "ok";
    let result: TursoSyncWorkerResult = {};
    try {
      result = await this.execute(request);
      return {
        result,
        opTiming: {
          queueMs: startedAt - queuedAt,
          execMs: Date.now() - startedAt,
          opened: !hadHandle,
        },
      };
    } catch (error) {
      outcome = "error";
      // An engine error may leave the handle poisoned; drop it so the next request reopens.
      // Remote/HTTP failures are the exception: nothing local changed, and a reopen of a
      // bootstrap-pending replica would hit the same failing remote on the caller's
      // local write — turning a background sync hiccup into a failed job write.
      if (request.op !== "close" && !isReplicaRemoteHttpError(error)) {
        await this.closeHandle(request.localPath);
      }
      throw error;
    } finally {
      this.armIdleClose(request.localPath);
      const now = Date.now();
      this.log(
        `op=${request.op} ${outcome} queueMs=${startedAt - queuedAt} execMs=${now - startedAt} ` +
          `opened=${!hadHandle} path=${request.localPath}`,
      );
    }
  }

  private async execute(request: TursoSyncWorkerRequest): Promise<TursoSyncWorkerResult> {
    if (request.op === "close") {
      await this.closeHandle(request.localPath);
      return {};
    }
    const db = await this.getOrOpen(request);
    const end = this.handles.get(request.localPath)?.trace?.begin(request.op);
    try {
      switch (request.op) {
        case "connect":
          return {};
        case "query": {
          const stmt = await db.prepare(request.sql ?? "");
          const rows = await stmt.all(...(request.params ?? []));
          return { rows: Array.isArray(rows) ? rows : [] };
        }
        case "queryBatch": {
          const results: { rows: unknown[] }[] = [];
          for (const statement of request.statements ?? []) {
            const stmt = await db.prepare(statement.sql);
            const rows = await stmt.all(...(statement.params ?? []));
            results.push({ rows: Array.isArray(rows) ? rows : [] });
          }
          return { results };
        }
        case "write": {
          let last = { changes: 0, lastInsertRowid: 0 };
          for (const statement of request.statements ?? []) {
            const stmt = await db.prepare(statement.sql);
            last = extractWriteMetrics(await stmt.run(...(statement.params ?? [])));
          }
          return last;
        }
        case "exec":
          await db.exec(request.sql ?? "");
          return {};
        case "migrate": {
          const migrated = await runMigrationTransaction(db, request);
          await this.refreshConflictPlan(request.localPath, db);
          return migrated;
        }
        case "pull":
          return await this.withConflictReport(request.localPath, db, async () => ({ pulled: Boolean(await db.pull()) }));
        case "push":
          return await this.withConflictReport(request.localPath, db, async () => {
            await db.push();
            return { pulled: false };
          });
        case "pullPush":
          return await this.withConflictReport(request.localPath, db, async () => {
            const pulled = Boolean(await db.pull());
            await db.push();
            return { pulled };
          });
        case "stats": {
          const stats = await db.stats();
          const cdcOperations =
            stats && typeof stats === "object" && "cdcOperations" in stats
              ? Number((stats as { cdcOperations: unknown }).cdcOperations)
              : 0;
          return { cdcOperations };
        }
        default: throw new Error("Unsupported sync worker operation");
      }
    } catch (error) {
      end?.(error);
      throw error;
    } finally {
      end?.();
    }
  }

  private async getOrOpen(request: TursoSyncWorkerRequest): Promise<Db> {
    if (request.authToken) this.tokens.set(request.localPath, request.authToken);
    const existing = this.handles.get(request.localPath);
    if (existing) {
      return existing.db;
    }
    const pending = this.opening.get(request.localPath);
    if (pending) {
      return pending;
    }
    const trace = databaseTracingEnabled() ? new DatabaseConnectionTrace(request.localPath, "turso-sync-worker", "turso") : undefined;
    const endOpen = trace?.begin("connect");
    const localPath = request.localPath;
    const state = this.conflictState(localPath);
    const openPromise = connectTursoReplica({
      localPath: request.localPath,
      tursoUrl: request.tursoUrl,
      authToken: async () => this.tokens.get(localPath) ?? request.authToken,
      bootstrapIfEmpty: request.bootstrapIfEmpty,
      clientName: request.clientName,
      transform: makeConflictTransform(() => state.plan, (c) => state.rewritten.push(c)),
    }).then(async (db) => {
      this.handles.set(request.localPath, { db, trace, idleTimer: null });
      await this.refreshConflictPlan(localPath, db);
      endOpen?.();
      return db;
    }).catch(error => { endOpen?.(error); trace?.close(); throw error; });
    this.opening.set(request.localPath, openPromise);
    try {
      return await openPromise;
    } finally {
      this.opening.delete(request.localPath);
    }
  }

  private conflictState(localPath: string): ConflictState {
    let state = this.conflicts.get(localPath);
    if (!state) {
      state = { plan: new Map(), rewritten: [] };
      this.conflicts.set(localPath, state);
    }
    return state;
  }

  /** Tables with a primary key plus another UNIQUE rule; their inserts replay as upsert-or-skip. */
  private async refreshConflictPlan(localPath: string, db: Db): Promise<void> {
    try {
      const all = async (sql: string) => {
        const rows = await (await db.prepare(sql)).all();
        return (Array.isArray(rows) ? rows : []) as Record<string, unknown>[];
      };
      this.conflictState(localPath).plan = buildConflictPlan(await readSchema(all));
    } catch (error) {
      this.log(`conflict plan refresh failed for ${localPath}: ${String(error)}`);
    }
  }

  /**
   * Run a sync op, then report rewritten inserts that did not land: each one was a local row
   * that clashed with a row another device added first (same UNIQUE values, different id).
   */
  private async withConflictReport<T extends object>(localPath: string, db: Db, op: () => Promise<T>): Promise<T & { skippedConflicts?: number }> {
    const state = this.conflictState(localPath);
    const result = await op();
    const candidates = state.rewritten.splice(0);
    let skipped = 0;
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const key = `${candidate.table}:${JSON.stringify(candidate.after)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const q = landedQuery(candidate);
        const rows = await (await db.prepare(q.sql)).all(...q.values);
        if (Array.isArray(rows) && rows.length > 0) continue;
        skipped += 1;
        this.log(
          `skipped clashing local insert into ${candidate.table} (another device added the same unique values first): ` +
            JSON.stringify(candidate.after).slice(0, 500),
        );
      } catch (error) {
        this.log(`conflict check failed for ${candidate.table}: ${String(error)}`);
      }
    }
    return skipped > 0 ? { ...result, skippedConflicts: skipped } : result;
  }

  private armIdleClose(localPath: string): void {
    const handle = this.handles.get(localPath);
    if (!handle) {
      return;
    }
    if (handle.idleTimer) {
      clearTimeout(handle.idleTimer);
    }
    handle.idleTimer = setTimeout(() => {
      void this.closeHandle(localPath);
    }, IDLE_CLOSE_MS);
    handle.idleTimer.unref();
  }

  private async closeHandle(localPath: string): Promise<void> {
    const handle = this.handles.get(localPath);
    if (!handle) {
      return;
    }
    this.handles.delete(localPath);
    if (handle.idleTimer) {
      clearTimeout(handle.idleTimer);
    }
    const endClose = handle.trace?.begin("close");
    try {
      await handle.db.close();
    } catch (error) {
      endClose?.(error);
      this.log(`close failed for ${localPath}: ${String(error)}`);
    } finally { endClose?.(); handle.trace?.close(); }
  }
}

function extractWriteMetrics(runResult: unknown): {
  changes: number;
  lastInsertRowid: number;
} {
  if (runResult && typeof runResult === "object") {
    const row = runResult as Record<string, unknown>;
    const changes =
      typeof row.changes === "number"
        ? row.changes
        : typeof row.rowsAffected === "number"
          ? row.rowsAffected
          : 0;
    const lastInsertRowid =
      typeof row.lastInsertRowid === "number"
        ? row.lastInsertRowid
        : typeof row.lastInsertRowid === "bigint"
          ? Number(row.lastInsertRowid)
          : 0;
    return { changes, lastInsertRowid };
  }
  return { changes: 0, lastInsertRowid: 0 };
}

type TxStatement = {
  all(...params: unknown[]): Promise<unknown>;
  run(...params: unknown[]): Promise<unknown>;
};
type TxHandle = { prepare(sql: string): Promise<TxStatement>; exec(sql: string): Promise<void> };

/**
 * One migration = one transaction on the handle's own connection
 * (transactionAsync holds the execution lock from BEGIN to COMMIT, so no app
 * write can interleave). Any failure rolls the whole migration back, ledger
 * row included.
 */
export async function runMigrationTransaction(
  db: Db,
  request: TursoSyncWorkerRequest,
): Promise<TursoSyncWorkerMigrateResult> {
  const statements = (request.statements ?? []).map((s) => s.sql);
  const ledger = request.ledger ?? [];
  const txFn = (db as unknown as {
    transactionAsync<T>(fn: (txn: TxHandle) => Promise<T>): { immediate: () => Promise<T> };
  }).transactionAsync(async (txn: TxHandle) => {
    const tx: MigrationTx = {
      async query(sql, params) {
        const stmt = await txn.prepare(sql);
        const rows = await stmt.all(...(params ?? []));
        return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
      },
      async run(sql, params) {
        if (params && params.length > 0) {
          const stmt = await txn.prepare(sql);
          await stmt.run(...params);
        } else {
          await txn.exec(sql);
        }
      },
    };
    return applyMigrationInTx(tx, statements, ledger);
  });
  return txFn.immediate();
}
