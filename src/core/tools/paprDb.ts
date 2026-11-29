/**
 * Agent tools for Plan A Turso replica DB sync (papr_db_*).
 */

import { createTool } from "@mastra/core/tools";
import { z } from "zod";

function unwrapContext<T>(input: T | { context?: T }): T {
  if (input && typeof input === "object" && "context" in input) {
    return (input as { context?: T }).context ?? (input as T);
  }
  return input as T;
}

const dbRefSchema = z.object({
  dbId: z
    .string()
    .min(1)
    .optional()
    .describe("Registry dbId from create_database"),
  localPath: z
    .string()
    .min(1)
    .optional()
    .describe("Absolute path to data.db (alternative to dbId)"),
});

export const paprDbSyncStatusTool = createTool({
  id: "papr_db_sync_status",
  description:
    "Plan A sync status for a registry database. Two tiers only: " +
    "**replica** (embedded @tursodatabase/sync handle on desktop) and **cloud** (Turso primary). " +
    "Returns online, syncMode, pendingPush, pendingOps, sidecarWedge, cutoverBlocked, lastPushError. " +
    "pendingOps/cdcOperations on syncMode=replica is normal Turso Sync pending push — NOT legacy CDC; check syncMode first. " +
    "sidecarWedge means the recorded WAL watermark names a frame the WAL does not hold. " +
    "Connecting now resets those sidecars automatically, so this is normally false; if it stays " +
    "true the replica could not be opened at all and needs repair_cloud_sync. " +
    "Repair escalation (try in order — do not skip to accept_cloud unless needed): " +
    "(1) repair_cloud_sync pull — refresh from cloud; " +
    "(2) papr_db_reconcile_sync repair_sidecar_wedge — reset sidecars + pull (auto full reseed if WAL I/O persists); " +
    "(3) accept_cloud — LAST RESORT: wipe local replica and re-pull from Turso primary. " +
    "Only use accept_cloud after confirming Turso has the rows you need (local-only unpushed data is lost). " +
    "Never sqlite3 the data.db path — that reads the on-disk file, not the replica handle. " +
    "Requires PAPR_TURSO_REPLICA_SYNC and Papr cloud sync enabled.",
  inputSchema: dbRefSchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    if (!args.dbId && !args.localPath) {
      throw new Error("dbId or localPath is required");
    }
    const { paprDbSyncStatus } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbSyncStatus(args);
    return { success: true, data };
  },
});

export const paprDbPushTool = createTool({
  id: "papr_db_push",
  description:
    "Recovery only: push local replica rows to Turso primary. " +
    "Under Plan A cloud sync, DML auto-pushes when online — use repair_cloud_sync instead. " +
    "Hidden from main agent when cloud sync + replica rollout are active.",
  inputSchema: dbRefSchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    if (!args.dbId && !args.localPath) {
      throw new Error("dbId or localPath is required");
    }
    const { paprDbPush } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbPush(args);
    return { success: true, data };
  },
});

export const paprDbPullTool = createTool({
  id: "papr_db_pull",
  description:
    "Recovery only: pull Turso primary into local replica. " +
    "Prefer repair_cloud_sync({ strategy: 'pull' | 'accept_cloud' }) under Plan A. " +
    "Hidden from main agent when cloud sync + replica rollout are active.",
  inputSchema: dbRefSchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    if (!args.dbId && !args.localPath) {
      throw new Error("dbId or localPath is required");
    }
    const { paprDbPull } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbPull(args);
    return { success: true, data };
  },
});

const targetFields = {
  target: z
    .enum(["preview", "live"])
    .optional()
    .describe(
      "Default live = the real data (adding/fixing rows there is normal). preview = the app's test copy, rows thrown away: " +
        "only when the user asks for test data, or the rows need a field/table from a pending, unpublished data change. Say which you used.",
    ),
  appId: z.string().min(1).optional().describe("App whose preview to use, when several apps share this database"),
};

const paprDbQuerySchema = dbRefSchema.extend({
  ...targetFields,
  sql: z.string().min(1).describe("SELECT or WITH … SELECT only"),
  params: z.array(z.unknown()).optional().describe("Bound params"),
  limit: z.number().int().min(1).max(1000).optional().describe("Max rows returned (default 200)"),
});

export const paprDbQueryTool = createTool({
  id: "papr_db_query",
  description:
    "Read rows from a registry database (SELECT / WITH only). Works the same on desktop and in " +
    "cloud runs, for replica, cloud-direct (web-only, no local file) and local databases. " +
    "Use this instead of sqlite3, curl to the gateway, or raw Turso credentials. " +
    "Pair with papr_db_exec for INSERT/UPDATE/DELETE.",
  inputSchema: paprDbQuerySchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    if (!args.dbId && !args.localPath) {
      throw new Error("dbId or localPath is required");
    }
    const { paprDbQuery } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbQuery(args);
    return { success: true, data };
  },
});

const paprDbExecSchema = dbRefSchema.extend({
  ...targetFields,
  confirmedWithUser: z
    .boolean()
    .optional()
    .describe("Teammate on the team's data writing Live rows: true only after the user agreed (you told them how many rows)"),
  sql: z.string().min(1).describe("SQL to execute (DML or DDL)"),
  params: z.array(z.unknown()).optional().describe("Bound params for DML"),
});

export const paprDbExecTool = createTool({
  id: "papr_db_exec",
  description:
    "Execute DML (INSERT/UPDATE/DELETE/REPLACE) on a registry database. " +
    "Replica: writes the local replica then pushes to cloud. Cloud-direct (web-only): writes the cloud database directly. " +
    "Returns a change count only — read rows with papr_db_query. " +
    "Schema is NOT allowed — use papr_db_create_migration.",
  inputSchema: paprDbExecSchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    if (!args.dbId && !args.localPath) {
      throw new Error("dbId or localPath is required");
    }
    const { paprDbExec } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbExec(args);
    return { success: true, data };
  },
});

const paprDbApplyMigrationSchema = z.object({
  dbId: z.string().min(1),
  migrationId: z
    .string()
    .min(1)
    .describe("Existing migration filename without .sql (e.g. 0001_init). For NEW migrations use papr_db_create_migration instead — it assigns the filename."),
});

export const paprDbCreateMigrationTool = createTool({
  id: "papr_db_create_migration",
  description:
    "Create AND apply a new schema migration on a registry database. Pass a short name + SQL only — " +
    "the system assigns the filename NNNN_YYYYMMDDHHMMSS_name.sql (next number + UTC timestamp) so " +
    "collaborators can never produce the same filename. Then applies it like papr_db_apply_migration " +
    "(once on the replica, then pushed to Turso through sync). On the team's shared data (or an owner's live app with Preview data on) it " +
    "returns testedOnly: true instead: passed on a test copy, shown in Preview, applied for real on accept/publish. Use this for EVERY new schema change; do not write_file " +
    "migration files or pick numbers yourself. Never edit or rename existing migration files. " +
    "Never hard-code a user id: write '{{papr.owner_user_id}}' (quoted) for owner/user columns in " +
    "seed rows or backfills — it is filled with the database owner when the migration runs " +
    "(publisher for a team shared DB, the installer on forks/copies). A literal copy of your own id " +
    "is converted automatically. Only migrate the app's own tables: app_files, app_file_hashes, " +
    "_papr_* and turso_* belong to Papr (it creates and upgrades them) and are rejected here.",
  inputSchema: z.object({
    dbId: z.string().min(1),
    name: z.string().min(1).describe("Short description, e.g. add_notes_column"),
    sql: z.string().min(1).describe("DDL (CREATE TABLE / ALTER TABLE / CREATE INDEX …)"),
    apply: z
      .boolean()
      .optional()
      .describe("Default true. false = write the file only (apply later with papr_db_apply_migration)."),
  }),
  execute: async (input) => {
    const args = unwrapContext(input);
    const { paprDbCreateMigration } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbCreateMigration(args);
    return { success: true, data };
  },
});

export const paprDbApplyMigrationTool = createTool({
  id: "papr_db_apply_migration",
  description:
    "Apply migrations/{id}.sql to a registry database (Plan A schema path). " +
    "Single route: applies once on the embedded replica (statements + ledger rows in one " +
    "transaction), then pushes that change to Turso through sync — the SQL is never run a " +
    "second time on the primary. Offline: the change uploads on reconnect. " +
    "Updates __papr__/app-meta.json requiredSchemaVersion for the schema-owner app. " +
    "For NEW schema changes use papr_db_create_migration (names + applies in one step). " +
    "This tool re-applies an EXISTING migration file (recovery, pulled files). " +
    "papr_db_apply_migration_replica / _cloud are manual recovery tools only — running both re-creates " +
    "the double-apply collision (non-idempotent seeds fail to replay); do not chain them.",
  inputSchema: paprDbApplyMigrationSchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    const { paprDbApplyMigration } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbApplyMigration(args);
    return { success: true, data };
  },
});

export const paprDbApplyMigrationReplicaTool = createTool({
  id: "papr_db_apply_migration_replica",
  description:
    "Apply migrations/{id}.sql on the embedded replica only (no push to Turso primary). " +
    "Returns applyToken and sqlChecksum — pass both to papr_db_apply_migration_cloud. " +
    "Use when debugging split-brain or when cloud apply must be verified separately.",
  inputSchema: paprDbApplyMigrationSchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    const { paprDbApplyMigrationReplica } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbApplyMigrationReplica(args);
    return { success: true, data };
  },
});

const paprDbApplyMigrationCloudSchema = paprDbApplyMigrationSchema.extend({
  applyToken: z
    .string()
    .min(1)
    .describe("Token from papr_db_apply_migration_replica"),
});

export const paprDbApplyMigrationCloudTool = createTool({
  id: "papr_db_apply_migration_cloud",
  description:
    "Apply the same migration on Turso primary via HTTP. Requires applyToken from " +
    "papr_db_apply_migration_replica (checksum must match). Then run " +
    "papr_db_reconcile_sync({ action: 'pull_and_align' }) to align replica frames.",
  inputSchema: paprDbApplyMigrationCloudSchema,
  execute: async (input) => {
    const args = unwrapContext(input);
    const { paprDbApplyMigrationCloud } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbApplyMigrationCloud(args);
    return { success: true, data };
  },
});

export const paprDbRestoreMigrationTool = createTool({
  id: "papr_db_restore_migration",
  description:
    "Put back a migration FILE that is recorded as applied but missing on disk (e.g. 0026_interviews exists in the " +
    "cloud ledger but not in migrations/). Applied migrations are read-only, so never recreate one with write_file — " +
    "use this. Pass migrationId plus either fromPath (an old app-folder copy) or sql (the owner's copy). The system " +
    "checks the ledger lists it, the file is absent, and its tables/columns exist in the live schema, then writes it " +
    "and records provenance in restored-migrations.json so a later proposal labels it 'restored', not 'new'. " +
    "Call with list: true to see which applied migrations have no file.",
  inputSchema: z.object({
    dbId: z.string().min(1),
    migrationId: z.string().optional().describe("e.g. 0026_interviews (no .sql)"),
    fromPath: z.string().optional(),
    sql: z.string().optional(),
    source: z.string().optional().describe("Provenance label, e.g. owner-repo, app-folder-copy"),
    list: z.boolean().optional().describe("Only list applied migrations that have no file"),
  }),
  execute: async (input) => {
    const args = unwrapContext(input);
    const svc = await import("../../gateway/services/tursoReplica/PaprDbService.js");
    if (args.list || !args.migrationId) {
      return { success: true, data: await svc.paprDbMissingMigrationFiles({ dbId: args.dbId }) };
    }
    const data = await svc.paprDbRestoreMigration({
      dbId: args.dbId,
      migrationId: args.migrationId,
      fromPath: args.fromPath,
      sql: args.sql,
      source: args.source,
    });
    return { success: true, data };
  },
});

export const paprDbConsolidateMigrationsTool = createTool({
  id: "papr_db_consolidate_migrations",
  description:
    "One migrations folder per database. Collapses the legacy copy under apps/{appId}/data/databases/{slug}/migrations " +
    "into the real data/databases/{slug}/migrations. Identical files are removed; applied files the real folder lacks are " +
    "moved in (they never re-run); anything unapplied, different, or a .backup/.disabled file goes to _quarantine/ — " +
    "never deleted, never run. Defaults to dryRun: true (report only); pass dryRun: false to apply.",
  inputSchema: z.object({
    appId: z.string().min(1),
    dryRun: z.boolean().optional(),
  }),
  execute: async (input) => {
    const args = unwrapContext(input);
    const { paprDbConsolidateMigrationFolders } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    return { success: true, data: await paprDbConsolidateMigrationFolders(args) };
  },
});

export const paprDbMigrationParityTool = createTool({
  id: "papr_db_migration_parity",
  description:
    "Compare **replica** vs **cloud** for a registry DB: migration ledgers AND user table lists. " +
    "ledgerPaired can be true while schemaPaired is false (split-brain — the bug merge_lww hides). " +
    "Inspect replicaOnlyTables / cloudOnlyTables before declaring recovery done.",
  inputSchema: z.object({
    dbId: z.string().min(1),
  }),
  execute: async (input) => {
    const args = unwrapContext(input);
    const { paprDbMigrationParity } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbMigrationParity(args);
    return { success: true, data };
  },
});

export const paprDbReconcileSyncTool = createTool({
  id: "papr_db_reconcile_sync",
  description:
    "Repair Plan A replica sync without pushing DDL. Try these before accept_cloud. Actions: " +
    "repair_sidecar_wedge (reset corrupt sidecars + pull; escalates to full reseed if WAL I/O persists), " +
    "pull_and_align (pull after cloud migration), " +
    "clear_push_error (clear lastReplicaPushError), " +
    "complete_pairing (mark replica+cloud paired after manual steps), " +
    "full_parity_check (ledger + wedge report), " +
    "dedupe_migration_ledger (remove legacy duplicate ids like 0001_init.sql when 0001_init exists). " +
    "Prefer this over repair_cloud_sync merge_lww for schema issues.",
  inputSchema: z.object({
    dbId: z.string().min(1),
    action: z.enum([
      "repair_sidecar_wedge",
      "pull_and_align",
      "clear_push_error",
      "complete_pairing",
      "full_parity_check",
      "dedupe_migration_ledger",
    ]),
    applyToken: z.string().optional(),
    migrationId: z.string().optional(),
  }),
  execute: async (input) => {
    const args = unwrapContext(input);
    const { paprDbReconcileSync } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await paprDbReconcileSync(args);
    return { success: true, data };
  },
});

export const repairCloudSyncTool = createTool({
  id: "repair_cloud_sync",
  description:
    "Repair Plan A Turso replica sync for a registry database. " +
    "Use when row push fails or local/cloud data diverged. " +
    "For schema/migration issues prefer papr_db_migration_parity + papr_db_reconcile_sync " +
    "and explicit papr_db_apply_migration_replica/cloud — NOT merge_lww. " +
    "Try strategies in order: pull (refresh from cloud) → papr_db_reconcile_sync repair_sidecar_wedge (sidecar/WAL) → " +
    "accept_cloud (LAST RESORT — wipe local replica, re-pull from Turso; only when Turso has the data you need). " +
    "Other strategies: push (pull-first then push rows), " +
    "force_local (replica sync push — does NOT upload rows inserted via bash/sqlite3), " +
    "bootstrap_remote (Plan A: sync push to Turso, verify remote has rows, then reseed — skips reseed if Turso stays empty; " +
    "NOT for empty-cloud + populated-local — use papr_db_apply_migration_cloud + papr_db_push instead; " +
    "legacy syncMode: HTTP table snapshot), " +
    "export_conflicts (inspect migration ledger conflicts without changing data). " +
    "merge_lww is DEPRECATED — use papr_db_reconcile_sync instead.",
  inputSchema: z.object({
    dbId: z.string().min(1).describe("Registry dbId"),
    strategy: z
      .enum([
        "pull",
        "push",
        "accept_cloud",
        "merge_lww",
        "force_local",
        "bootstrap_remote",
        "export_conflicts",
      ])
      .describe(
        "Repair action. Avoid merge_lww for schema fixes — use papr_db_reconcile_sync.",
      ),
  }),
  execute: async (input) => {
    const args = unwrapContext(input);
    const { repairCloudSync } = await import(
      "../../gateway/services/tursoReplica/PaprDbService.js"
    );
    const data = await repairCloudSync(args);
    return { success: true, data };
  },
});

export const paprDbSetTableAccessTool = createTool({
  id: "papr_db_set_table_access",
  description:
    "Make one table private or public. Private = the browser can't query it on the web (non-owners get 403); " +
    "rows are read through backend actions filtered by the `_acl` column (papr_db.acl_read_filter / acl_for_caller). " +
    "Making a table private first lints every linked app: if any frontend code queries the table, or a backend action " +
    "reads it without an _acl filter, NOTHING changes and you get { ok:false, error:{ code:'table_private_blocked', sites[], " +
    "backendStarter } } — move those call sites, then retry. On success it adds `_acl TEXT` + index via a migration when " +
    "missing. Existing rows keep _acl NULL (= public); write a migration to backfill them only if the user asks. " +
    "Publish to apply on the web.",
  inputSchema: z.object({
    dbId: z.string().min(1),
    table: z.string().min(1),
    access: z.enum(["private", "public"]),
  }),
  execute: async (input) => {
    const args = unwrapContext(input);
    const { setTableAccess } = await import("../../gateway/services/tableAccessService.js");
    const data = await setTableAccess(args);
    return { success: data.ok, data };
  },
});

export const paprDbTools = [
  paprDbSyncStatusTool,
  paprDbPushTool,
  paprDbPullTool,
  paprDbQueryTool,
  paprDbExecTool,
  paprDbCreateMigrationTool,
  paprDbSetTableAccessTool,
  paprDbApplyMigrationTool,
  paprDbApplyMigrationReplicaTool,
  paprDbApplyMigrationCloudTool,
  paprDbRestoreMigrationTool,
  paprDbConsolidateMigrationsTool,
  paprDbMigrationParityTool,
  paprDbReconcileSyncTool,
  repairCloudSyncTool,
];
