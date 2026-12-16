/**
 * Collect repo-relative file ops for an app flush (Sync V3 writer path).
 *
 * App source → repo root (metadata.json, index.html, …)
 * Linked jobs → jobs/{jobId}/…
 * Schema-owner migrations → databases/{slug}/migrations/…
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import type { AppRepoOpFile } from "../../../core/types/appRepoWriterOps.js";
import {
  filterAbusiveOpFiles,
  isNeverTrackRepoPath,
} from "../appRepoWriter/abuseFilter.js";
import { resolveAppDependentJobIds } from "../cloudSync/resolveAppDependentJobs.js";
import {
  formatGitSyncSizeLimitMb,
  isTooLargeForGitSync,
  MAX_GIT_SYNC_FILE_BYTES,
} from "../cloudSync/gitSyncLimits.js";
import {
  DATABASES_REGISTRY_FILENAME,
  type DatabaseRecord,
  type DatabasesRegistryFile,
  registrySlugFromLocalPath,
} from "../DatabaseRegistryService.js";
import { computeBlobOidForContent } from "./computeParentHash.js";
import { isExcludedFromFolderContentHash } from "../cloudSync/syncState.js";
import { readOidCache } from "./OidCache.js";
import { appliedSet, isAppliedMigration, ledgerForFolder, type AppliedMigrations } from "../jobs/migrationOwnership.js";
import { readSyncManifest, updateSyncManifest } from "./SyncManifest.js";
import {
  isUnderScannedRoot,
  planLocalDeletes,
  readJobConfigJson,
  type LocalDeletePlan,
} from "./syncDeletes.js";

const SKIP_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "dist-demo",
  "__pycache__",
  ".venv",
  "venv",
]);

/** Dotfiles excluded from git sync except these (cache revision for apps.papr.ai). */
const ALLOWED_DOTFILE_NAMES = new Set([".papr-cloud-revision"]);

const JOB_SKIP_DIR_NAMES = new Set([...SKIP_DIR_NAMES, "data", "logs"]);

const JOB_SKIP_FILE_NAMES = new Set(["job.runtime.json"]);

const JOB_SKIP_EXTENSIONS = new Set([".db", ".pyc", ".log", ".wal", ".shm"]);

/**
 * Ceiling on the content a single flush may carry.
 *
 * One flush becomes one outbox line and one writer request. Without a ceiling,
 * an app folder holding a few hundred assets produced a ~400MB op that could
 * neither be pushed nor held in memory, and every retry rebuilt it. Files past
 * the budget are deferred to the next flush, so a large app converges over
 * several passes instead of failing on all of them.
 *
 * Sized below the outbox line cap to leave room for JSON escaping.
 */
export const MAX_OP_BATCH_CONTENT_BYTES = 6 * 1024 * 1024;

interface WalkCandidate {
  repoPath: string;
  fullPath: string;
  readContent?: () => Promise<string>;
}

/**
 * Would the publish walk produce this repo path if the file existed? Built
 * from the same rule sets the walkers use, so a delete can only be inferred
 * for a path the walk would otherwise have sent.
 */
export function wouldWalkRepoPath(repoPath: string): boolean {
  const parts = repoPath.split("/");
  if (parts.some((p) => p === "" || p === "..") || isNeverTrackRepoPath(repoPath)) return false;
  const name = parts[parts.length - 1]!;
  if (parts[0] === "jobs") {
    if (parts.length < 3) return false;
    const rel = parts.slice(2);
    if (rel.some((p) => p.startsWith("."))) return false;
    if (rel.slice(0, -1).some((d) => JOB_SKIP_DIR_NAMES.has(d))) return false;
    if (JOB_SKIP_FILE_NAMES.has(name)) return false;
    return !JOB_SKIP_EXTENSIONS.has(path.extname(name).toLowerCase());
  }
  if (parts[0] === "databases") {
    return parts.length === 4 && parts[2] === "migrations" && !name.startsWith(".");
  }
  if (parts.slice(0, -1).some((d) => d.startsWith(".") || SKIP_DIR_NAMES.has(d))) return false;
  return !name.startsWith(".") || ALLOWED_DOTFILE_NAMES.has(name);
}

async function walkAppFiles(appDir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") && !ALLOWED_DOTFILE_NAMES.has(entry.name)) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) {
          continue;
        }
        await walk(full, rel);
        continue;
      }
      if (entry.isFile()) {
        const repoPath = rel.replace(/\\/g, "/");
        // Excluded here rather than after reading: this walk covers app
        // folders that hold SQLite databases and their `.bak` copies, and
        // reading one of those as a string is what exhausted the heap.
        if (isNeverTrackRepoPath(repoPath)) {
          continue;
        }
        results.push(repoPath);
      }
    }
  }

  await walk(appDir, "");
  return results.sort();
}

async function walkJobFiles(
  jobDir: string,
  jobId: string,
): Promise<WalkCandidate[]> {
  const results: WalkCandidate[] = [];

  async function walk(currentDir: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (JOB_SKIP_DIR_NAMES.has(entry.name)) {
          continue;
        }
        await walk(full, rel);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (JOB_SKIP_FILE_NAMES.has(entry.name)) {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (JOB_SKIP_EXTENSIONS.has(ext)) {
        continue;
      }

      const repoPath = `jobs/${jobId}/${rel.replace(/\\/g, "/")}`;
      if (isNeverTrackRepoPath(repoPath)) {
        continue;
      }
      if (entry.name === "job.json") {
        results.push({
          repoPath,
          fullPath: full,
          readContent: async () => readJobConfigJson(full),
        });
        continue;
      }

      results.push({ repoPath, fullPath: full });
    }
  }

  await walk(jobDir, "");
  return results.sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

async function collectLinkedJobCandidates(
  paprDir: string,
  appId: string,
  roots?: Set<string>,
): Promise<WalkCandidate[]> {
  const jobIds = resolveAppDependentJobIds(paprDir, appId);
  const candidates: WalkCandidate[] = [];

  for (const jobId of jobIds) {
    const jobDir = path.join(paprDir, "Jobs", jobId);
    try {
      const stat = await fs.stat(jobDir);
      if (!stat.isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    roots?.add(`jobs/${jobId}/`);
    candidates.push(...(await walkJobFiles(jobDir, jobId)));
  }

  return candidates;
}

async function readSchemaOwnerRecords(
  paprDir: string,
  appId: string,
): Promise<DatabaseRecord[]> {
  const registryPath = path.join(paprDir, "data", DATABASES_REGISTRY_FILENAME);
  try {
    const raw = await fs.readFile(registryPath, "utf8");
    const parsed = JSON.parse(raw) as DatabasesRegistryFile;
    return Object.values(parsed.databases ?? {}).filter(
      (record) =>
        record.status === "active" && record.schemaOwnerAppId === appId,
    );
  } catch {
    return [];
  }
}

/**
 * The file publish really sends for an app-relative path, when the app folder
 * only holds a copy: jobs/{id}/… → Jobs/{id}/…, and a schema-owned
 * databases/{slug}/migrations/… → data/databases/{slug}/migrations/… (the walk
 * never reads those copies). Null when the app folder's file is the real one.
 */
export async function ownedRealPathFor(
  paprDir: string,
  appId: string,
  repoPath: string,
): Promise<string | null> {
  const parts = repoPath.split("/");
  if (parts[0] === "jobs" && parts.length >= 3) {
    if (!resolveAppDependentJobIds(paprDir, appId).includes(parts[1]!)) return null;
    return path.join(paprDir, "Jobs", ...parts.slice(1));
  }
  if (parts[0] === "databases" && parts.length === 4 && parts[2] === "migrations") {
    const owned = await readSchemaOwnerRecords(paprDir, appId);
    if (!owned.some((r) => registrySlugFromLocalPath(r.localPath) === parts[1])) return null;
    return path.join(paprDir, "data", "databases", parts[1]!, "migrations", parts[3]!);
  }
  return null;
}

async function collectSchemaOwnerMigrationCandidates(
  paprDir: string,
  appId: string,
  roots?: Set<string>,
): Promise<WalkCandidate[]> {
  const owned = await readSchemaOwnerRecords(paprDir, appId);
  const candidates: WalkCandidate[] = [];

  for (const record of owned) {
    const slug = registrySlugFromLocalPath(record.localPath);
    if (!slug) {
      continue;
    }
    const migrationsDir = path.join(
      paprDir,
      "data",
      "databases",
      slug,
      "migrations",
    );
    let entries: string[];
    try {
      entries = await fs.readdir(migrationsDir);
    } catch {
      continue;
    }
    roots?.add(`databases/${slug}/migrations/`);

    for (const fileName of entries.sort()) {
      if (fileName.startsWith(".")) {
        continue;
      }
      const fullPath = path.join(migrationsDir, fileName);
      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      candidates.push({
        repoPath: `databases/${slug}/migrations/${fileName}`,
        fullPath,
      });
    }
  }

  return candidates;
}

type CandidateOutcome =
  | { kind: "op"; file: AppRepoOpFile; byteLength: number }
  | { kind: "unchanged"; oid?: string }
  | { kind: "rejected"; reason: string };

async function candidateToOpFile(
  candidate: WalkCandidate,
  cachedOids: Readonly<Record<string, string>>,
): Promise<CandidateOutcome> {
  let stat;
  try {
    stat = await fs.stat(candidate.fullPath);
  } catch {
    return { kind: "unchanged" };
  }
  if (!stat.isFile()) {
    return { kind: "unchanged" };
  }

  // Checked before the read, not after. The writer rejects oversized files
  // anyway, and reading one first only to discard it is how a single large
  // asset took down the process.
  if (!candidate.readContent && isTooLargeForGitSync(stat.size)) {
    return {
      kind: "rejected",
      reason: `over ${formatGitSyncSizeLimitMb()} — store it with App Files`,
    };
  }

  const content = candidate.readContent
    ? await candidate.readContent()
    : await fs.readFile(candidate.fullPath, "utf8");

  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > MAX_GIT_SYNC_FILE_BYTES) {
    return {
      kind: "rejected",
      reason: `over ${formatGitSyncSizeLimitMb()} — store it with App Files`,
    };
  }

  const currentOid = await computeBlobOidForContent(content);
  const cachedOid = cachedOids[candidate.repoPath] ?? null;
  if (cachedOid === currentOid) {
    return { kind: "unchanged", oid: currentOid };
  }

  return {
    kind: "op",
    byteLength,
    file: {
      path: candidate.repoPath,
      content,
      parentHash: cachedOid ?? "",
    },
  };
}

interface AppWalk {
  candidates: WalkCandidate[];
  /** Every repo path the walk produced. */
  present: Set<string>;
  /** Folders the walk read (see isUnderScannedRoot). */
  roots: Set<string>;
}

/** The one walk publish, the panel and delete detection all share. */
async function walkAppForSync(paprDir: string, appId: string): Promise<AppWalk> {
  const appDir = path.join(paprDir, "apps", appId);
  const roots = new Set<string>();
  const owned = new Set<string>();
  const jobCandidates = await collectLinkedJobCandidates(paprDir, appId, owned);
  const schemaCandidates = await collectSchemaOwnerMigrationCandidates(paprDir, appId, owned);
  // The app folder can hold copies of job and schema files (a pull writes
  // repo paths there). Jobs/ and the registry are the real ones: a copy under
  // a folder they own is never read, or a stale copy would overwrite the job.
  const appPaths = (await walkAppFiles(appDir)).filter((p) => !isUnderScannedRoot(p, owned));
  if (appPaths.length > 0) roots.add("app");
  for (const r of owned) roots.add(r);
  const candidates: WalkCandidate[] = appPaths.map((repoPath) => ({
    repoPath,
    fullPath: path.join(appDir, repoPath),
  }));
  candidates.push(...jobCandidates, ...schemaCandidates);
  return { candidates, present: new Set(candidates.map((c) => c.repoPath)), roots };
}

/** Applied migrations per schema-owned database folder; null when the ledger can't be read. */
async function appliedMigrationsBySlug(
  paprDir: string,
  appId: string,
): Promise<Map<string, AppliedMigrations>> {
  const out = new Map<string, AppliedMigrations>();
  const { listAppliedMigrationIds } = await import("../cloudSync/cloudAppMeta.js");
  for (const record of await readSchemaOwnerRecords(paprDir, appId)) {
    const slug = registrySlugFromLocalPath(record.localPath);
    if (!slug) continue;
    try {
      const files = await fs.readdir(path.join(paprDir, "data", "databases", slug, "migrations")).catch(() => []);
      out.set(slug, ledgerForFolder(appliedSet(await listAppliedMigrationIds(record.localPath, record.dbId)), files));
    } catch {
      out.set(slug, null);
    }
  }
  return out;
}

/**
 * Cloud ledger lookup for migration deletes, read lazily (once per database,
 * only when a delete is actually planned). Any doubt — no cloud name, bridge
 * off, unreadable or empty ledger — answers "not confirmed", so the file stays.
 */
async function cloudLedgerCheck(
  paprDir: string,
  appId: string,
): Promise<(slug: string, file: string) => Promise<boolean>> {
  const records = await readSchemaOwnerRecords(paprDir, appId);
  const cache = new Map<string, Promise<AppliedMigrations>>();
  const ledgerFor = (slug: string): Promise<AppliedMigrations> => {
    let hit = cache.get(slug);
    if (!hit) {
      const record = records.find((r) => registrySlugFromLocalPath(r.localPath) === slug);
      hit = record?.tursoShortName
        ? import("../tursoReplica/tursoReplicaMigrationConflict.js")
            .then((m) => m.readRemoteTursoMigrationIds(record.tursoShortName))
            .then((ids) => appliedSet(ids))
            .catch(() => null)
        : Promise.resolve(null);
      cache.set(slug, hit);
    }
    return hit;
  };
  return async (slug, file) => {
    const cloud = await ledgerFor(slug);
    return cloud !== null && !isAppliedMigration(file, cloud);
  };
}

async function planDeletesFor(
  paprDir: string,
  appId: string,
  walk: AppWalk,
  cachedOids: Readonly<Record<string, string>>,
): Promise<LocalDeletePlan> {
  const manifest = await readSyncManifest(appId);
  const appliedBySlug = await appliedMigrationsBySlug(paprDir, appId);
  const cloudConfirmsNeverRan = await cloudLedgerCheck(paprDir, appId);
  const plan = await planLocalDeletes({
    paprDir,
    appId,
    wouldWalk: wouldWalkRepoPath,
    present: walk.present,
    roots: walk.roots,
    cachedOids,
    manifest,
    appliedBySlug,
    cloudConfirmsNeverRan,
  });
  if (plan.alreadyGone.length > 0) {
    await updateSyncManifest(appId, { remove: plan.alreadyGone });
  }
  return plan;
}

/**
 * Files that switch the web copy to a new version: the backend index (names
 * the handler files to run) and the revision marker (the host caches every
 * file per revision). They go in the flush that completes the publish, never
 * before the files they point at.
 */
export const FINAL_FLUSH_PATHS: ReadonlySet<string> = new Set([
  "backend/manifest.json",
  "backend/bundle.json",
  ".papr-cloud-revision",
]);

/** Walk order with the final-flush files last, so the batch budget defers them first. */
export function finalFlushLast<T extends { repoPath: string }>(candidates: readonly T[]): T[] {
  const rest = candidates.filter((c) => !FINAL_FLUSH_PATHS.has(c.repoPath));
  const last = candidates.filter((c) => FINAL_FLUSH_PATHS.has(c.repoPath));
  return [...rest, ...last];
}

/** Repo paths the local backend/manifest.json needs on the web: handlers + backend/lib. */
export async function backendRequiredPaths(appDir: string): Promise<(p: string) => boolean> {
  const handlers = new Set<string>();
  try {
    const raw = JSON.parse(await fs.readFile(path.join(appDir, "backend", "manifest.json"), "utf8")) as {
      actions?: Record<string, { handler?: unknown }>;
    };
    for (const a of Object.values(raw.actions ?? {})) {
      if (typeof a?.handler === "string") handlers.add(`backend/${a.handler}`);
    }
  } catch {
    // No backend, or unreadable: nothing is required.
  }
  return (p) => handlers.has(p) || p.startsWith("backend/lib/");
}

export interface FinalFlushHold {
  /** Final-flush files taken out of this flush. */
  held: string[];
  /** "deferred": more files follow in this publish. "blocked": a required backend file can't be uploaded. */
  reason: "deferred" | "blocked" | null;
  /** Required backend files refused by the size limit (reason "blocked"). */
  blockers: string[];
}

/**
 * Take the final-flush files out of this flush when the publish isn't complete:
 * other files were deferred by the batch budget, or a file the backend index
 * needs was refused. Mutates `files`.
 */
export function holdFinalFlushIfIncomplete(
  files: AppRepoOpFile[],
  refused: ReadonlyArray<{ path: string }>,
  deferred: number,
  isRequired: (repoPath: string) => boolean,
): FinalFlushHold {
  const blockers = refused.map((r) => r.path).filter((p) => isRequired(p));
  const reason = deferred > 0 ? "deferred" : blockers.length > 0 ? "blocked" : null;
  if (!reason) return { held: [], reason: null, blockers: [] };
  // Blocked: the old index and its handlers stay intact (deletes are held
  // too), so the revision marker can ship and frontend changes go live.
  const holdPath = (p: string) =>
    reason === "deferred" ? FINAL_FLUSH_PATHS.has(p) : p.startsWith("backend/") && FINAL_FLUSH_PATHS.has(p);
  const held: string[] = [];
  for (let i = files.length - 1; i >= 0; i -= 1) {
    if (holdPath(files[i]!.path) && files[i]!.content !== null) {
      held.push(files[i]!.path);
      files.splice(i, 1);
    }
  }
  return { held: held.reverse(), reason, blockers };
}

export interface CollectAppOpFilesResult {
  files: AppRepoOpFile[];
  rejected: Array<{ path: string; reason: string }>;
  skippedUnchanged: number;
  /** Changed files held back by the batch budget; sent on a later flush. */
  deferred: number;
  /** Deletes over the threshold, waiting for the user's confirmation. */
  heldDeletes: string[];
}

/**
 * Build writer op files for an app folder plus linked jobs and schema-owner migrations.
 * Sends files whose current blob OID differs from OID cache (or cache miss).
 */
export async function collectAppOpFiles(
  paprDir: string,
  appId: string,
): Promise<CollectAppOpFilesResult> {
  const walk = await walkAppForSync(paprDir, appId);
  const candidates = finalFlushLast(walk.candidates);

  // Loaded once per flush. Reading it per file meant parsing the whole cache
  // several hundred times for one app.
  const cachedOids = (await readOidCache()).apps[appId] ?? {};

  const opCandidates: AppRepoOpFile[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let skippedUnchanged = 0;
  let deferred = 0;
  let batchBytes = 0;
  // Unchanged files are proof both sides hold the same bytes: they seed the
  // manifest, so installs that predate it learn their baseline here.
  const agreed: Array<{ path: string; oid: string }> = [];

  for (const candidate of candidates) {
    if (batchBytes >= MAX_OP_BATCH_CONTENT_BYTES) {
      deferred += 1;
      continue;
    }

    const outcome = await candidateToOpFile(candidate, cachedOids);
    if (outcome.kind === "unchanged") {
      skippedUnchanged += 1;
      if (outcome.oid) agreed.push({ path: candidate.repoPath, oid: outcome.oid });
      continue;
    }
    if (outcome.kind === "rejected") {
      skipped.push({ path: candidate.repoPath, reason: outcome.reason });
      continue;
    }

    opCandidates.push(outcome.file);
    batchBytes += outcome.byteLength;
  }

  // The version switch (backend index + revision marker) only ships once every
  // file it points at is on the web. Otherwise the web copy names handlers
  // that aren't there (TruPointe, Dec 2026: 8 of 22 actions failed), and the
  // host caches that half-state under the new revision.
  const isRequired = await backendRequiredPaths(path.join(paprDir, "apps", appId));
  const hold = holdFinalFlushIfIncomplete(opCandidates, skipped, deferred, isRequired);
  if (hold.reason === "deferred") {
    deferred += hold.held.length;
  } else if (hold.reason === "blocked") {
    // Not counted as deferred: another flush can't fix it, so no re-queue loop.
    const why = `waiting for ${hold.blockers.join(", ")}, which can't be uploaded (size limit)`;
    for (const p of hold.held) skipped.push({ path: p, reason: why });
    console.warn(`[collectAppOpFiles] ${appId}: backend update not published — ${why}`);
  }

  if (deferred > 0) {
    console.warn(
      `[collectAppOpFiles] ${appId}: batch budget reached — sending ` +
        `${opCandidates.length} files, deferring ${deferred} to the next flush.`,
    );
  }

  await updateSyncManifest(appId, { add: agreed });

  // Deletes: files this computer synced before and has since removed. The
  // parentHash is the version both sides agreed on, so the writer refuses the
  // delete if someone changed the web copy in the meantime.
  const deletePlan = await planDeletesFor(paprDir, appId, walk, cachedOids);
  for (const d of deletePlan.deletes) {
    // Deletes ride with the version switch: removing old handlers before the
    // new index is live breaks the version the web is still serving. Blocked
    // backend: keep its old files; everything else can go.
    if (hold.reason === "deferred") continue;
    if (hold.reason === "blocked" && d.path.startsWith("backend/")) continue;
    opCandidates.push({ path: d.path, content: null, parentHash: d.parentHash });
  }

  const { accepted, rejected } = filterAbusiveOpFiles(opCandidates);
  return {
    files: accepted,
    rejected: [...skipped, ...rejected],
    skippedUnchanged,
    deferred,
    heldDeletes: deletePlan.held,
  };
}

export type UnsyncableKind = "oversized" | "untracked-media";

export interface UnsyncableFile {
  path: string;
  sizeBytes: number;
  reason: string;
  kind: UnsyncableKind;
}

/**
 * SQLite databases and their runtime sidecars. They are excluded from git on
 * purpose (databases sync through the registry, not the app folder), so there
 * is nothing for the user to act on and they are not reported.
 */
const DB_ARTIFACT = /\.(db|sqlite3?|db-wal|db-shm|db-journal|db-changes|db-info)$/i;

export function isDbArtifactPath(repoPath: string): boolean {
  return DB_ARTIFACT.test(repoPath);
}

/** Files in an app folder that exceed the git sync size limit (local only — not uploaded). */
export async function listOversizedAppFiles(
  paprDir: string,
  appId: string,
): Promise<UnsyncableFile[]> {
  const appDir = path.join(paprDir, "apps", appId);
  return listOversizedFilesInAppDir(appDir);
}

/**
 * Scan a mini-app directory for files the user may expect on the web that git
 * sync will skip: files over the size limit, and media/archives that are never
 * tracked. Database files and their sidecars are skipped silently.
 */
export async function listOversizedFilesInAppDir(
  appDir: string,
): Promise<UnsyncableFile[]> {
  const repoPaths = await walkAllAppFilesForReporting(appDir);
  const unsyncable: UnsyncableFile[] = [];

  for (const repoPath of repoPaths) {
    const fullPath = path.join(appDir, repoPath);
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) {
        continue;
      }
      if (isDbArtifactPath(repoPath)) {
        continue;
      }
      if (isTooLargeForGitSync(stat.size)) {
        unsyncable.push({
          path: repoPath,
          sizeBytes: stat.size,
          reason: `over ${formatGitSyncSizeLimitMb()}`,
          kind: "oversized",
        });
        continue;
      }
      if (isNeverTrackRepoPath(repoPath)) {
        unsyncable.push({
          path: repoPath,
          sizeBytes: stat.size,
          reason: "media/archive files are not synced to git",
          kind: "untracked-media",
        });
      }
    } catch {
      // Missing or unreadable — skip
    }
  }

  return unsyncable;
}

async function walkAllAppFilesForReporting(appDir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) {
          continue;
        }
        await walk(full, rel);
        continue;
      }
      if (entry.isFile()) {
        results.push(rel.replace(/\\/g, "/"));
      }
    }
  }

  await walk(appDir, "");
  return results.sort();
}

/** Recompute parentHash from OID cache before outbox replay. */
export async function refreshOpParentHashes(
  appId: string,
  files: AppRepoOpFile[],
): Promise<AppRepoOpFile[]> {
  const cachedOids = (await readOidCache()).apps[appId] ?? {};
  const refreshed: AppRepoOpFile[] = [];
  for (const file of files) {
    const cachedOid = cachedOids[file.path] ?? null;
    const content = file.content;
    if (content === null) {
      // A delete's parentHash is the agreed version from the manifest; the
      // cache may already show someone else's newer web copy, and adopting
      // that would delete their edit without a conflict.
      refreshed.push(file);
      continue;
    }
    {
      const oid = await computeBlobOidForContent(content);
      if (cachedOid === oid) {
        continue;
      }
    }
    refreshed.push({
      ...file,
      parentHash: cachedOid ?? "",
      content,
    });
  }
  return refreshed;
}

/** Local papr-relative paths covered by writer ops (for sync state marking). */
export async function resolveWriterSyncedLocalPaths(
  paprDir: string,
  appId: string,
): Promise<string[]> {
  const paths = [`apps/${appId}`];
  for (const jobId of resolveAppDependentJobIds(paprDir, appId)) {
    paths.push(path.join("Jobs", jobId));
  }

  for (const record of await readSchemaOwnerRecords(paprDir, appId)) {
    const slug = registrySlugFromLocalPath(record.localPath);
    if (slug) {
      paths.push(path.join("data", "databases", slug, "migrations"));
    }
  }

  return paths;
}

export interface LocalCodeChange {
  /** Repo-relative: app files at root, jobs/{id}/…, schema files under databases/. */
  path: string;
  change: "added" | "edited" | "removed";
  /** A removal over the threshold, waiting for the user's confirmation. */
  needsConfirm?: boolean;
}

export interface LocalCodeChanges {
  changes: LocalCodeChange[];
  /** On the web, not here, and never synced from here — removed only on request. */
  webOnly: string[];
}

/**
 * What Publish would send, file by file — the status panel's "what changed"
 * list. Same walk, OID comparison and delete plan as collectAppOpFiles,
 * without the batch budget or file content.
 */
export async function listLocalCodeChanges(
  paprDir: string,
  appId: string,
): Promise<LocalCodeChanges> {
  const walk = await walkAppForSync(paprDir, appId);
  const cachedOids = (await readOidCache()).apps[appId] ?? {};
  const changes: LocalCodeChange[] = [];
  for (const candidate of walk.candidates) {
    // Same rule as the "unpublished changes" flag (appDirtyState): files Papr
    // writes itself before publish (.papr-cloud-revision, app-meta.json,
    // papr-cloud-dependencies.json, ...) still upload with a real change but
    // are never listed as the user's edits on their own.
    if (isExcludedFromFolderContentHash(`apps/${appId}/${candidate.repoPath}`)) continue;
    const outcome = await candidateToOpFile(candidate, cachedOids);
    if (outcome.kind !== "op") continue;
    changes.push({
      path: candidate.repoPath,
      change: cachedOids[candidate.repoPath] ? "edited" : "added",
    });
  }
  const plan = await planDeletesFor(paprDir, appId, walk, cachedOids);
  for (const d of plan.deletes) changes.push({ path: d.path, change: "removed" });
  for (const p of plan.held) changes.push({ path: p, change: "removed", needsConfirm: true });
  return {
    changes: changes.sort((a, b) => a.path.localeCompare(b.path)),
    webOnly: plan.webOnly,
  };
}

/** Paths the user may confirm for removal from the web right now, with the web's OID. */
export async function listRemovableWebPaths(
  paprDir: string,
  appId: string,
): Promise<Map<string, string>> {
  const walk = await walkAppForSync(paprDir, appId);
  const cachedOids = (await readOidCache()).apps[appId] ?? {};
  const plan = await planDeletesFor(paprDir, appId, walk, cachedOids);
  const out = new Map<string, string>();
  for (const p of [...plan.held, ...plan.webOnly]) {
    const oid = cachedOids[p];
    if (oid) out.set(p, oid);
  }
  return out;
}
