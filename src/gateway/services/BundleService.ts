import { runSetupCommand } from "../../core/utils/runSetupCommand.js";
import { promises as fs } from "fs";
import { getPaprBundlesDir } from "../../core/utils/paprRoot.js";
import { existsSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import os from "os";
import type {
  BundleDatabaseSpec,
  BundleJobSpec,
  BundleManifest,
  CommunityRegistryEntry,
  RequirementItem,
  RuntimeType,
} from "../../core/types/bundles.js";
import {
  BUNDLE_SCHEMA_VERSION,
  parseBundleManifest,
  parseValidRegistryEntries,
} from "../../core/types/bundles.js";
import { AppService, getAppService, type MiniApp } from "./AppService.js";
import {
  parseDataSourcesFile,
  serializeDataSourcesFile,
} from "./appDataSources.js";
import {
  JobsService,
  getJobsService,
  type JobRecord,
  type JobType,
} from "./JobsService.js";
import { STANDALONE_APP_ID } from "./jobs/appIds.js";
import {
  detectPlatformsFromDirectory,
  TEXT_EXTENSIONS,
  type CatalogPlatform,
} from "../utils/appPlatformDetection.js";

export interface ExportBundleInput {
  appId: string;
  bundleId: string;
  name: string;
  version: string;
  description?: string;
  minPaprworkVersion?: string;
  jobIds: string[];
  sqlite?: BundleDatabaseSpec[];
  /** Keep database files, logs, and caches in the bundle (user explicitly wants to share data) */
  includeData?: boolean;
  /** Override auto-detected platform. If omitted, platforms are detected from job types and source files. */
  platform?: CatalogPlatform[];
  /** Rich key requirements provided by the agent. Takes priority over auto-detection. */
  requirements?: RequirementItem[];
}

export interface ImportBundleInput {
  sourcePath: string;
  /** Map of original ID → new ID for conflict resolution. Applied to app ID, job IDs, dependsOn, runtimeCalls, and data-sources.json. */
  idRemaps?: Map<string, string>;
}

export interface BundleSummary {
  bundleId: string;
  name: string;
  version: string;
  path: string;
  createdAt: string;
}

export type { CommunityRegistryEntry };

export interface CommunityRegistry {
  schemaVersion: string;
  bundles: CommunityRegistryEntry[];
}

export interface ImportCommunityBundleInput {
  bundleId: string;
  repoPath: string;
}

const COMMUNITY_REGISTRY_URL =
  "https://raw.githubusercontent.com/Papr-ai/paprwork-community-apps/main/registry.json";
/** Human-readable link for fixing invalid JSON in the registry */
const COMMUNITY_REGISTRY_FILE_ON_GITHUB =
  "https://github.com/Papr-ai/paprwork-community-apps/blob/main/registry.json";
const COMMUNITY_REPO_URL =
  "https://github.com/Papr-ai/paprwork-community-apps.git";

let bundleServiceInstance: BundleService | null = null;

function mapJobTypeToRuntime(type: JobType): RuntimeType {
  if (type === "shell") {
    return "bash";
  }
  if (type === "subagent") {
    return "agent";
  }
  if (
    type === "bash" ||
    type === "node" ||
    type === "python" ||
    type === "swift" ||
    type === "agent"
  ) {
    return type;
  }
  return "bash";
}

function mapRuntimeToJobType(type: RuntimeType): JobType {
  if (type === "bash") {
    return "bash";
  }
  if (
    type === "node" ||
    type === "python" ||
    type === "swift" ||
    type === "agent"
  ) {
    return type;
  }
  return "shell";
}

/** File patterns that contain user data and must be removed from bundles */
const SCRUB_PATTERNS: RegExp[] = [
  /\.db$/,
  /\.db-shm$/,
  /\.db-wal$/,
  /\.sqlite$/,
  /\.sqlite3$/,
  /\.log$/,
  /\.backup\.[0-9]+$/,
  /\.bak(?:\.|$|-)/,
  /\.DS_Store$/,
  /^\.(?:groq|openai_platform|openai|anthropic)_key$/,
  /^pending_meetings\.json$/,
  /^monitor_state\.json$/,
  /^meeting_summary\.md$/,
  /^current_meeting\.txt$/,
];

/** Directory names that contain user data or build artifacts */
const SCRUB_DIRS = new Set([
  "logs",
  ".venv",
  "venv",
  "__pycache__",
  "node_modules",
  ".versions",
  "data",
  "dist",
]);

export interface LeakedSecretWarning {
  file: string;
  line: number;
  pattern: string;
  snippet: string;
}

export interface ScrubReport {
  removedFiles: string[];
  removedDirs: string[];
  totalBytesRemoved: number;
  leakedSecrets: LeakedSecretWarning[];
}

export interface PortabilityWarning {
  file: string;
  line: number;
  issue: string;
  snippet: string;
}

export interface PortabilityReport {
  warnings: PortabilityWarning[];
  portable: boolean;
}

/** Patterns that match hardcoded secret values (not key names — actual values) */
const HARDCODED_SECRET_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /sk-(?:proj|org|ant)-[A-Za-z0-9_-]{20,}/g, label: "OpenAI/Anthropic API key" },
  { pattern: /sk-[a-zA-Z0-9]{32,}/g, label: "API key (sk-...)" },
  { pattern: /AIza[A-Za-z0-9_-]{35}/g, label: "Google API key" },
  { pattern: /ghp_[A-Za-z0-9]{36}/g, label: "GitHub personal access token" },
  { pattern: /gho_[A-Za-z0-9]{36}/g, label: "GitHub OAuth token" },
  { pattern: /xoxb-[0-9]{10,}-[A-Za-z0-9-]+/g, label: "Slack bot token" },
  { pattern: /xoxp-[0-9]{10,}-[A-Za-z0-9-]+/g, label: "Slack user token" },
  { pattern: /postgres(?:ql)?:\/\/[^\s'"]+:[^\s'"]+@[^\s'"]+/g, label: "PostgreSQL connection string with password" },
  { pattern: /mysql:\/\/[^\s'"]+:[^\s'"]+@[^\s'"]+/g, label: "MySQL connection string with password" },
  { pattern: /mongodb(?:\+srv)?:\/\/[^\s'"]+:[^\s'"]+@[^\s'"]+/g, label: "MongoDB connection string with password" },
  { pattern: /gsk_[A-Za-z0-9]{20,}/g, label: "Groq API key" },
];

const SCANNABLE_EXTENSIONS = new Set([
  ".py", ".js", ".ts", ".tsx", ".jsx", ".sh", ".bash",
  ".json", ".yaml", ".yml", ".toml", ".env", ".cfg", ".ini",
  ".html", ".md", ".swift",
]);

/**
 * Recursively remove private data files and directories from an exported
 * bundle path. Also scans source files for hardcoded secret values.
 */
async function scrubPrivateData(bundlePath: string): Promise<ScrubReport> {
  const report: ScrubReport = {
    removedFiles: [],
    removedDirs: [],
    totalBytesRemoved: 0,
    leakedSecrets: [],
  };

  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(bundlePath, fullPath);

      if (entry.isDirectory()) {
        if (SCRUB_DIRS.has(entry.name)) {
          const size = await getDirSize(fullPath);
          await fs.rm(fullPath, { recursive: true, force: true });
          report.removedDirs.push(relPath);
          report.totalBytesRemoved += size;
        } else {
          await walk(fullPath);
        }
      } else if (SCRUB_PATTERNS.some((p) => p.test(entry.name))) {
        const stat = await fs.stat(fullPath).catch(() => null);
        const size = stat?.size ?? 0;
        await fs.rm(fullPath, { force: true });
        report.removedFiles.push(relPath);
        report.totalBytesRemoved += size;
      }
    }
  }

  await walk(bundlePath);

  // Scan remaining source files for hardcoded secret values
  async function scanForSecrets(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SCRUB_DIRS.has(entry.name) || entry.name === "node_modules")
          continue;
        await scanForSecrets(fullPath);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (!SCANNABLE_EXTENSIONS.has(ext)) continue;
      const stat = await fs.stat(fullPath).catch(() => null);
      if (!stat || stat.size > 512 * 1024) continue;
      let content: string;
      try {
        content = await fs.readFile(fullPath, "utf8");
      } catch {
        continue;
      }
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const { pattern, label } of HARDCODED_SECRET_PATTERNS) {
          pattern.lastIndex = 0;
          if (pattern.test(line)) {
            const relPath = path.relative(bundlePath, fullPath);
            const masked =
              line.length > 80 ? line.substring(0, 80) + "..." : line;
            report.leakedSecrets.push({
              file: relPath,
              line: i + 1,
              pattern: label,
              snippet: masked,
            });
          }
        }
      }
    }
  }

  await scanForSecrets(bundlePath);

  return report;
}

async function getDirSize(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await getDirSize(full);
      } else {
        const stat = await fs.stat(full).catch(() => null);
        total += stat?.size ?? 0;
      }
    }
  } catch {
    /* ignore errors */
  }
  return total;
}

/** Fields to keep in job.json during export (everything else is stripped) */
const JOB_JSON_KEEP_FIELDS = new Set([
  "id",
  "name",
  "description",
  "inputs",
  "type",
  "folder",
  "command",
  "requirements",
  "dependsOn",
  "runtimeCalls",
  "retries",
  "deliver",
  "retentionDays",
  "schedule",
  "subAgentId",
  "outputMode",
  "outputSchema",
  "maxTurns",
  "memoryPolicy",
  "provider",
  "model",
  "recipe",
]);

/**
 * Strip runtime state and private data from a copied job.json,
 * keeping only the job definition fields needed for portability.
 * Resets status to "pending" and sets fresh timestamps.
 */
/** Strip dev-only IDs from exported app metadata (cloud org/namespace from local export). */
async function sanitizeAppMetadata(appDest: string): Promise<void> {
  const metadataPath = path.join(appDest, "metadata.json");
  try {
    const raw = await fs.readFile(metadataPath, "utf8");
    const meta = JSON.parse(raw) as Record<string, unknown>;
    delete meta.organizationId;
    delete meta.namespaceId;
    await fs.writeFile(metadataPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  } catch {
    // No metadata.json or parse error — skip
  }
}

async function sanitizeJobJson(jobJsonPath: string): Promise<void> {
  try {
    const raw = await fs.readFile(jobJsonPath, "utf8");
    const full = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, unknown> = {};

    for (const key of JOB_JSON_KEEP_FIELDS) {
      if (key in full && full[key] !== undefined) {
        clean[key] = full[key];
      }
    }

    clean.status = "pending";
    clean.createdAt = new Date().toISOString();
    clean.updatedAt = clean.createdAt;

    await fs.writeFile(jobJsonPath, JSON.stringify(clean, null, 2), "utf8");
  } catch {
    // No job.json or parse error — skip
  }
}

/** Map provider names to the API key they require */
const PROVIDER_KEY_MAP: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  "openai-codex": "OPENAI_API_KEY",
  google: "GOOGLE_API_KEY",
};

/**
 * Items that look like env var names but are NOT API keys.
 * These get picked up from job.requirements or file scanning but shouldn't
 * appear in the bundle's requirements array.
 */
const KNOWN_NON_KEYS = new Set([
  "JOB_DIR",
  "JOB_DB",
  "HOME",
  "PATH",
  "USER",
  "SHELL",
  "LANG",
  "TERM",
  "PYTHONPATH",
  "NODE_PATH",
  "VIRTUAL_ENV",
]);

/**
 * Returns true if the string looks like an API key environment variable name.
 * Must be ALL_UPPERCASE_WITH_UNDERSCORES (allows digits). Rejects lowercase
 * package names (openai, pyobjc-framework-EventKit, ffmpeg, etc.) and
 * known built-in env vars.
 */
function isApiKeyName(name: string): boolean {
  if (!name || KNOWN_NON_KEYS.has(name)) return false;
  return /^[A-Z][A-Z0-9_]{2,}$/.test(name);
}

/** Patterns that indicate API key usage in source files */
const KEY_USAGE_PATTERNS = [
  /\$\{([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET))\}/g,
  /os\.environ\[['"]([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET))['"]\]/g,
  /os\.getenv\(['"]([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET))['"]\)/g,
  /process\.env\.([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET))/g,
  /process\.env\[['"]([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET))['"]\]/g,
  /ENV\[['"]([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET))['"]\]/g,
];

/**
 * Auto-detect API keys required by the bundle's jobs.
 * Scans: job commands, job types/providers, explicit requirements, and source files.
 */
async function detectRequiredKeys(
  jobs: Array<{
    command?: string;
    type: string;
    requirements?: string[];
    subAgentId?: string;
  }>,
  bundlePath: string,
): Promise<string[]> {
  const keys = new Set<string>();

  for (const job of jobs) {
    // 1. ${KEY_NAME} in job commands
    const cmd = job.command ?? "";
    for (const pattern of KEY_USAGE_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(cmd)) !== null) {
        keys.add(match[1]);
      }
    }

    // 2. Agent/subagent jobs need their provider's key
    if (job.type === "agent" || job.type === "subagent") {
      if (job.subAgentId) {
        try {
          const { getSubAgentService } = await import("./SubAgentService.js");
          const profile = await getSubAgentService().getAgent(job.subAgentId);
          if (profile?.provider && PROVIDER_KEY_MAP[profile.provider]) {
            keys.add(PROVIDER_KEY_MAP[profile.provider]);
          }
        } catch {
          // SubAgentService not available — skip
        }
      } else {
        keys.add("ANTHROPIC_API_KEY");
      }
    }

    // 3. Explicit requirements on the job record — only include API-key-shaped names
    for (const req of job.requirements ?? []) {
      if (isApiKeyName(req)) {
        keys.add(req);
      }
    }
  }

  // 4. Scan text files in the bundle for key usage patterns
  async function scanDir(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDir(full);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXTENSIONS.has(ext)) continue;
      const stat = await fs.stat(full).catch(() => null);
      if (!stat || stat.size > 512 * 1024) continue;
      let content: string;
      try {
        content = await fs.readFile(full, "utf8");
      } catch {
        continue;
      }
      for (const pattern of KEY_USAGE_PATTERNS) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(content)) !== null) {
          keys.add(match[1]);
        }
      }
    }
  }
  await scanDir(bundlePath);

  // Final pass: remove anything that isn't an API-key-shaped name
  for (const key of keys) {
    if (!isApiKeyName(key)) {
      keys.delete(key);
    }
  }

  return [...keys].sort();
}

/**
 * Build regex patterns that detect hardcoded user-specific paths.
 * Matches the current user's home dir and common home dir prefixes
 * with a username segment (e.g. /Users/john/, /home/john/, C:\Users\john\).
 */
function buildPortabilityPatterns(): Array<{
  pattern: RegExp;
  label: string;
}> {
  const home = os.homedir();
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  return [
    {
      pattern: new RegExp(escaped, "g"),
      label: `hardcoded home directory (${home})`,
    },
    {
      pattern: /\/Users\/[a-zA-Z0-9._-]+\//g,
      label: "hardcoded macOS user path (/Users/<user>/...)",
    },
    {
      pattern: /\/home\/[a-zA-Z0-9._-]+\//g,
      label: "hardcoded Linux user path (/home/<user>/...)",
    },
    {
      pattern: /[A-Z]:\\Users\\[a-zA-Z0-9._-]+\\/g,
      label: "hardcoded Windows user path (C:\\Users\\<user>\\...)",
    },
  ];
}

/**
 * Scan all text files in the bundle for portability issues:
 * hardcoded absolute home paths, user-specific directories, etc.
 */
async function checkPortability(
  bundlePath: string,
): Promise<PortabilityReport> {
  const warnings: PortabilityWarning[] = [];
  const patterns = buildPortabilityPatterns();

  async function scanDir(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        await scanDir(fullPath);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXTENSIONS.has(ext) && entry.name !== "manifest.json") {
        continue;
      }

      const stat = await fs.stat(fullPath).catch(() => null);
      if (!stat || stat.size > 512 * 1024) continue;

      let content: string;
      try {
        content = await fs.readFile(fullPath, "utf8");
      } catch {
        continue;
      }

      const relPath = path.relative(bundlePath, fullPath);
      const lines = content.split("\n");

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const { pattern, label } of patterns) {
          pattern.lastIndex = 0;
          if (pattern.test(line)) {
            const trimmed =
              line.length > 120 ? line.slice(0, 120) + "..." : line;
            warnings.push({
              file: relPath,
              line: i + 1,
              issue: label,
              snippet: trimmed.trim(),
            });
            break;
          }
        }
      }
    }
  }

  await scanDir(bundlePath);
  return { warnings, portable: warnings.length === 0 };
}

export class BundleService {
  private bundlesRootPath: string;
  private appService: AppService;
  private jobsService: JobsService;
  private initialized = false;

  constructor(
    appService: AppService = getAppService(),
    jobsService: JobsService = getJobsService(),
  ) {
    this.appService = appService;
    this.jobsService = jobsService;
    this.bundlesRootPath = getPaprBundlesDir();
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await fs.mkdir(this.bundlesRootPath, { recursive: true });
    this.initialized = true;
  }

  private getBundlePath(bundleId: string): string {
    return path.join(this.bundlesRootPath, bundleId);
  }

  private getManifestPath(bundleId: string): string {
    return path.join(this.getBundlePath(bundleId), "manifest.json");
  }

  /**
   * Build a job spec for the manifest. Re-reads job.json from disk so that
   * any edits (even via sed/bash) are picked up instead of using stale
   * in-memory state.
   */
  private async buildJobSpec(
    job: JobRecord,
    jobPath: string,
  ): Promise<BundleJobSpec> {
    let command = job.command;

    // Re-read from disk in case agent edited job.json directly
    const jobJsonPath = path.join(jobPath, "job.json");
    try {
      const raw = await fs.readFile(jobJsonPath, "utf8");
      const diskJob = JSON.parse(raw) as Record<string, unknown>;
      if (typeof diskJob.command === "string") {
        command = diskJob.command;
      }
    } catch {
      // No job.json on disk — use in-memory record
    }

    const spec: BundleJobSpec = {
      id: job.id,
      name: job.name,
      type: mapJobTypeToRuntime(job.type),
      command,
      appIds: job.appIds ?? [],
      dependsOn: (job.dependsOn ?? []).map((dep) => ({
        jobId: dep.jobId,
        onStatus: [dep.onStatus],
      })),
      env: {},
      outputTables: [],
      requirements: job.requirements ?? [],
      runtimeCalls: job.runtimeCalls ?? [],
    };

    if (job.folder) spec.folder = job.folder;
    if (job.appIds?.length) spec.appIds = job.appIds;
    if (job.provider) spec.provider = job.provider;
    if (job.model) spec.model = job.model;
    if (job.schedule) spec.schedule = job.schedule;
    if (job.retries) spec.retries = job.retries;
    if (job.deliver) spec.deliver = job.deliver;
    if (job.outputMode) spec.outputMode = job.outputMode;
    if (job.maxTurns) spec.maxTurns = job.maxTurns;
    if (job.memoryPolicy) spec.memoryPolicy = job.memoryPolicy;
    if (job.subAgentId) spec.subAgentId = job.subAgentId;
    if (job.recipe) spec.recipe = job.recipe;

    return spec;
  }

  /**
   * Scan app source files for job IDs referenced directly in code
   * (e.g. `const JOB_ID = "uuid"` or `fetch('/api/jobs/run', { body: { jobId: "uuid" } })`).
   * Returns job IDs found in code that match known jobs.
   */
  async scanAppSourceForJobIds(appDir: string): Promise<string[]> {
    const uuidPattern =
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
    const foundIds = new Set<string>();

    async function scanDir(dir: string): Promise<void> {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (
            entry.name === "node_modules" ||
            entry.name === ".versions" ||
            entry.name.startsWith(".")
          )
            continue;
          await scanDir(full);
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (!TEXT_EXTENSIONS.has(ext)) continue;
        const stat = await fs.stat(full).catch(() => null);
        if (!stat || stat.size > 512 * 1024) continue;
        let content: string;
        try {
          content = await fs.readFile(full, "utf8");
        } catch {
          continue;
        }
        const matches = content.match(uuidPattern);
        if (matches) {
          for (const m of matches) foundIds.add(m.toLowerCase());
        }
      }
    }
    await scanDir(appDir);

    // Filter to only UUIDs that match actual known jobs
    const validJobIds: string[] = [];
    for (const candidate of foundIds) {
      const job = await this.jobsService.getJob(candidate);
      if (job) validJobIds.push(candidate);
    }
    return validJobIds;
  }

  /**
   * Walk dependsOn + runtimeCalls recursively to discover all jobs
   * in the pipeline feeding into the seed job IDs.
   */
  async resolveFullJobPipeline(seedJobIds: string[]): Promise<string[]> {
    const visited = new Set<string>();
    const queue = [...seedJobIds];

    while (queue.length > 0) {
      const jobId = queue.pop()!;
      if (visited.has(jobId)) continue;
      visited.add(jobId);

      const job = await this.jobsService.getJob(jobId);
      if (!job) continue;

      for (const dep of job.dependsOn ?? []) {
        if (!visited.has(dep.jobId)) {
          queue.push(dep.jobId);
        }
      }
      for (const calleeId of job.runtimeCalls ?? []) {
        if (!visited.has(calleeId)) {
          queue.push(calleeId);
        }
      }
    }

    return [...visited];
  }

  async exportBundle(
    input: ExportBundleInput,
  ): Promise<{
    manifest: BundleManifest;
    scrubReport: ScrubReport;
    portabilityReport: PortabilityReport;
    detectedKeys: string[];
    detectedPlatform: CatalogPlatform[];
    resolvedJobIds: string[];
  }> {
    await this.initialize();
    const app = await this.appService.getApp(input.appId);
    const appPath = await this.appService.getAppPath(input.appId);
    if (!app || !appPath) {
      throw new Error(`App not found: ${input.appId}`);
    }

    const destinationPath = this.getBundlePath(input.bundleId);
    try {
      await fs.access(destinationPath);
      throw new Error(`Bundle already exists: ${input.bundleId}`);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "ENOENT") {
        throw error;
      }
    }

    const paprRoot = path.dirname(this.appService.getAppsRootPath());

    const {
      reconcileAppDataSourcesForPublish,
      detectCrossAppDependencies,
      writeCloudAppDependenciesFile,
      validatePublishBundleIntegrity,
    } = await import("./cloudAppResourceIntegrity.js");
    await reconcileAppDataSourcesForPublish(paprRoot, input.appId);
    const integrity = await validatePublishBundleIntegrity(paprRoot, input.appId);
    if (!integrity.ok) {
      throw new Error(
        `Export blocked — ${integrity.errors.slice(0, 3).join("; ")}`,
      );
    }
    await writeCloudAppDependenciesFile(
      paprRoot,
      input.appId,
      await detectCrossAppDependencies(paprRoot, input.appId),
    );

    await fs.mkdir(destinationPath, { recursive: true });
    const appRelPath = path.join("apps", app.id);
    const appDest = path.join(destinationPath, appRelPath);
    await fs.mkdir(path.dirname(appDest), { recursive: true });
    await fs.cp(appPath, appDest, { recursive: true });
    await sanitizeAppMetadata(appDest);

    // Clean data-sources.json: clear absolute dbPath (resolved from jobId at import)
    const dataSourcesFile = path.join(appDest, "data-sources.json");
    try {
      const dsRaw = await fs.readFile(dataSourcesFile, "utf8");
      const config = parseDataSourcesFile(dsRaw);
      if (config.sources.length > 0) {
        const cleaned = {
          ...config,
          sources: config.sources.map((ds) => ({
            ...ds,
            dbPath: "",
            // Preserve dbId for standalone registry DBs (resolved at import)
          })),
        };
        await fs.writeFile(
          dataSourcesFile,
          serializeDataSourcesFile(cleaned),
          "utf8",
        );
      }
    } catch {
      // No data-sources.json or parse error — fine, skip
    }

    const registryDatabases: Array<{
      dbId: string;
      bundlePath: string;
      label?: string;
      slug?: string;
      migrationsPath?: string;
      isolation?: "shared" | "per-user";
    }> = [];

    // Every registry database the app links (not just the primary) travels
    // with its migrations folder. The data file is copied too but scrubbed
    // below unless includeData — without the migrations, the importer had
    // nothing to build the schema from and never registered the database.
    try {
      const { initializeDatabaseRegistry } = await import(
        "./DatabaseRegistryService.js"
      );
      const registry = await initializeDatabaseRegistry();
      const config = await this.appService.getDataSourcesConfig(input.appId);
      const seen = new Set<string>();
      for (const source of config.sources) {
        if (!source.dbId || source.jobId || seen.has(source.dbId)) continue;
        seen.add(source.dbId);
        const record = registry.getById(source.dbId);
        const localPath = record?.localPath || source.dbPath;
        if (!localPath) continue;
        const bundleDir = path.join(destinationPath, "databases", source.dbId);
        await fs.mkdir(bundleDir, { recursive: true });
        if (existsSync(localPath)) {
          await fs.copyFile(localPath, path.join(bundleDir, "data.db"));
        }
        const migrationsSrc = path.join(path.dirname(localPath), "migrations");
        let migrationsPath: string | undefined;
        if (existsSync(migrationsSrc)) {
          // Only this database's migrations: files it never ran that predate
          // its latest are another database's history (misfiled copies).
          const { listAppliedMigrationIds } = await import("./cloudSync/cloudAppMeta.js");
          const { migrationCopyFilterFor } = await import("./jobs/migrationOwnership.js");
          const filter = await migrationCopyFilterFor(
            migrationsSrc,
            await listAppliedMigrationIds(localPath, source.dbId).catch(() => null),
          );
          await fs.cp(migrationsSrc, path.join(bundleDir, "migrations"), {
            recursive: true,
            filter,
          });
          migrationsPath = path.posix.join("databases", source.dbId, "migrations");
        }
        registryDatabases.push({
          dbId: source.dbId,
          bundlePath: path.posix.join("databases", source.dbId, "data.db"),
          label: record?.label ?? source.alias,
          slug: path.basename(path.dirname(localPath)),
          ...(migrationsPath ? { migrationsPath } : {}),
          ...(record?.isolation ? { isolation: record.isolation } : {}),
        });
      }
    } catch (dbBundleErr) {
      console.warn(
        `[BundleService] Could not bundle databases for app ${input.appId}:`,
        dbBundleErr,
      );
    }

    // Scan app source for job IDs referenced directly in code
    const codeReferencedJobIds = await this.scanAppSourceForJobIds(appPath);
    const allSeedJobIds = [
      ...new Set([...input.jobIds, ...codeReferencedJobIds]),
    ];

    // Resolve the full job pipeline — walk dependsOn + runtimeCalls
    const resolvedJobIds = await this.resolveFullJobPipeline(allSeedJobIds);

    const jobSpecs: BundleJobSpec[] = [];
    const jobRecords: Array<{
      command?: string;
      type: string;
      requirements?: string[];
      subAgentId?: string;
    }> = [];
    for (const jobId of resolvedJobIds) {
      const job = await this.jobsService.getJob(jobId);
      const jobPath = await this.jobsService.getJobPath(jobId);
      if (!job || !jobPath) {
        throw new Error(`Job not found: ${jobId}`);
      }
      const jobRelPath = path.join("jobs", job.id);
      const jobDest = path.join(destinationPath, jobRelPath);
      await fs.mkdir(path.dirname(jobDest), { recursive: true });
      await fs.cp(jobPath, jobDest, { recursive: true });

      // Sanitize job.json: strip runtime state that contains private data
      await sanitizeJobJson(path.join(jobDest, "job.json"));

      jobSpecs.push(await this.buildJobSpec(job, jobPath));
      jobRecords.push({
        command: job.command,
        type: job.type,
        requirements: job.requirements,
        subAgentId: job.subAgentId,
      });
    }

    const scrubReport = input.includeData
      ? { removedFiles: [], removedDirs: [], totalBytesRemoved: 0, leakedSecrets: [] }
      : await scrubPrivateData(destinationPath);

    const portabilityReport = await checkPortability(destinationPath);

    // Also check job commands in the manifest for hardcoded paths
    const cmdPatterns = buildPortabilityPatterns();
    for (const job of jobSpecs) {
      const cmd = job.command ?? "";
      if (!cmd) continue;
      for (const { pattern, label } of cmdPatterns) {
        pattern.lastIndex = 0;
        if (pattern.test(cmd)) {
          portabilityReport.warnings.push({
            file: "manifest.json",
            line: 0,
            issue: `job "${job.name}" command has ${label}`,
            snippet: cmd.length > 120 ? cmd.slice(0, 120) + "..." : cmd,
          });
          portabilityReport.portable = false;
          break;
        }
      }
    }

    // Auto-detect API keys required by the bundle
    const detectedKeys = await detectRequiredKeys(jobRecords, destinationPath);

    // Use explicit platform override or auto-detect from job types and source files
    let detectedPlatform: CatalogPlatform[];
    if (input.platform && input.platform.length > 0) {
      detectedPlatform = input.platform;
    } else {
      const jobsForPlatformCheck = jobRecords.map((j) => ({
        command: j.command ?? undefined,
        type: j.type,
      }));
      detectedPlatform = await detectPlatformsFromDirectory(
        jobsForPlatformCheck,
        destinationPath,
      );
    }

    const manifest: BundleManifest = parseBundleManifest({
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      bundleId: input.bundleId,
      name: input.name,
      version: input.version,
      createdAt: new Date().toISOString(),
      minPaprworkVersion: input.minPaprworkVersion ?? "2.0.0",
      description: input.description,
      ...(app.icon ? { icon: app.icon } : {}),
      requirements: input.requirements ?? detectedKeys,
      platform: detectedPlatform,
      app: {
        id: app.id,
        name: app.title,
        version: input.version,
        entryFile: "index.html",
        appPath: appRelPath,
        description: app.description,
      },
      jobs: jobSpecs,
      sqlite: input.sqlite ?? [],
      registryDatabases,
      deploymentProfiles: [
        {
          id: "local-default",
          name: "Local Default",
          runtimeTarget: "local",
          environment: {},
        },
      ],
      sync: {
        preferredRoot: "~/Papr",
        bundleSubpath: "bundles",
        cloudReady: true,
      },
    });

    await fs.writeFile(
      this.getManifestPath(input.bundleId),
      JSON.stringify(manifest, null, 2) + "\n",
      "utf8",
    );
    return {
      manifest,
      scrubReport,
      portabilityReport,
      detectedKeys,
      detectedPlatform,
      resolvedJobIds,
    };
  }

  /**
   * Apply ID remaps to all text files in a directory (replaces old UUIDs with new ones).
   * Used when importing with conflict resolution to update hardcoded job/app ID references.
   */
  private async applyIdRemapsToSourceFiles(
    dir: string,
    remaps: Map<string, string>,
  ): Promise<void> {
    const { applyIdRemapsToDirectory } = await import("../utils/applyIdRemaps.js");
    await applyIdRemapsToDirectory(dir, remaps);
  }

  private buildJobRecordFromSpec(
    jobSpec: BundleJobSpec,
    createdAt: string,
  ): JobRecord {
    const now = new Date().toISOString();
    const jobRecord: JobRecord = {
      id: jobSpec.id,
      name: jobSpec.name,
      type: mapRuntimeToJobType(jobSpec.type),
      status: "pending",
      appIds:
        jobSpec.appIds.length > 0 ? jobSpec.appIds : [STANDALONE_APP_ID],
      command: jobSpec.command,
      createdAt,
      updatedAt: now,
    };

    if (jobSpec.requirements && jobSpec.requirements.length > 0) {
      jobRecord.requirements = jobSpec.requirements;
    }
    if (jobSpec.folder) jobRecord.folder = jobSpec.folder;
    if (jobSpec.provider) jobRecord.provider = jobSpec.provider;
    if (jobSpec.model) jobRecord.model = jobSpec.model;
    if (jobSpec.subAgentId) jobRecord.subAgentId = jobSpec.subAgentId;
    if (jobSpec.outputMode) jobRecord.outputMode = jobSpec.outputMode;
    if (jobSpec.maxTurns) jobRecord.maxTurns = jobSpec.maxTurns;
    if (jobSpec.memoryPolicy) jobRecord.memoryPolicy = jobSpec.memoryPolicy;
    if (jobSpec.retries) jobRecord.retries = jobSpec.retries;
    if (jobSpec.deliver) jobRecord.deliver = jobSpec.deliver;
    if (jobSpec.recipe) jobRecord.recipe = jobSpec.recipe;
    if (jobSpec.runtimeCalls && jobSpec.runtimeCalls.length > 0) {
      jobRecord.runtimeCalls = jobSpec.runtimeCalls;
    }

    if (jobSpec.dependsOn && jobSpec.dependsOn.length > 0) {
      jobRecord.dependsOn = jobSpec.dependsOn.map((dep) => ({
        jobId: dep.jobId,
        onStatus: (dep.onStatus[0] ?? "completed") as "completed" | "failed",
        autoTrigger: undefined,
      }));
    }

    if (jobSpec.schedule && typeof jobSpec.schedule === "object") {
      jobRecord.schedule = jobSpec.schedule;
    } else if (typeof jobSpec.schedule === "string") {
      jobRecord.schedule = { enabled: true, cron: jobSpec.schedule };
    }

    return jobRecord;
  }

  /**
   * Run post-import dependency setup for a job directory.
   * Creates Python venvs + pip install, or runs npm install for Node jobs.
   * Returns a human-readable status string for the agent.
   */
  private async setupJobDependencies(
    jobId: string,
    jobType: string,
    jobName: string,
  ): Promise<{ ok: boolean; message: string }> {
    const jobDir = await this.jobsService.getJobPath(jobId);
    if (!jobDir) {
      return { ok: false, message: `Job directory not found for "${jobName}"` };
    }

    if (jobType === "python") {
      const venvDir = path.join(jobDir, ".venv");
      const requirementsFile = path.join(jobDir, "requirements.txt");

      if (!existsSync(venvDir)) {
        try {
          const pythonCmd =
            process.platform === "win32" ? "python" : "python3";
          await runSetupCommand(`${pythonCmd} -m venv .venv`, {
            diagnosticName: "python-venv",
            cwd: jobDir,
            timeout: 30_000,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            message: `Failed to create venv for "${jobName}": ${msg}`,
          };
        }
      }

      if (existsSync(requirementsFile)) {
        try {
          const isWin = process.platform === "win32";
          const pip = isWin
            ? path.join(venvDir, "Scripts", "pip.exe")
            : path.join(venvDir, "bin", "pip");
          await runSetupCommand(`"${pip}" install -r requirements.txt 2>&1`, {
            diagnosticName: "pip-install",
            cwd: jobDir,
            timeout: 120_000,
            encoding: "utf8",
          });
          const markerPath = path.join(venvDir, ".requirements-installed");
          const reqContent = readFileSync(requirementsFile, "utf8");
          writeFileSync(markerPath, reqContent, "utf8");
          return {
            ok: true,
            message: `Python venv created and requirements installed for "${jobName}"`,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            message: `Venv created but pip install failed for "${jobName}": ${msg}`,
          };
        }
      }

      return {
        ok: true,
        message: `Python venv created for "${jobName}" (no requirements.txt)`,
      };
    }

    if (jobType === "node") {
      const packageJson = path.join(jobDir, "package.json");
      const nodeModules = path.join(jobDir, "node_modules");

      if (existsSync(packageJson) && !existsSync(nodeModules)) {
        try {
          await runSetupCommand("npm install --production 2>&1", {
            diagnosticName: "npm-install",
            cwd: jobDir,
            timeout: 120_000,
            encoding: "utf8",
          });
          return {
            ok: true,
            message: `Node dependencies installed for "${jobName}"`,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            message: `npm install failed for "${jobName}": ${msg}`,
          };
        }
      }
    }

    return { ok: true, message: "" };
  }

  async importBundle(input: ImportBundleInput): Promise<BundleManifest & { setupResults?: Array<{ jobName: string; ok: boolean; message: string }> }> {
    await this.initialize();
    const sourceManifestPath = path.join(input.sourcePath, "manifest.json");
    const raw = await fs.readFile(sourceManifestPath, "utf8");
    const manifest = parseBundleManifest(JSON.parse(raw) as unknown);

    const destination = this.getBundlePath(manifest.bundleId);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.cp(input.sourcePath, destination, { recursive: true });

    const remaps = input.idRemaps;
    if (remaps && remaps.size > 0) {
      await this.applyIdRemapsToSourceFiles(destination, remaps);

      // Re-read manifest after remap (IDs in manifest.json were rewritten)
      const remappedRaw = await fs.readFile(
        path.join(destination, "manifest.json"),
        "utf8",
      );
      Object.assign(
        manifest,
        parseBundleManifest(JSON.parse(remappedRaw) as unknown),
      );
    }

    const appSource = path.join(destination, manifest.app.appPath);
    const appMetadata: MiniApp = {
      id: manifest.app.id,
      title: manifest.app.name,
      description: manifest.app.description ?? "",
      type: "app",
      createdAt: manifest.createdAt,
      updatedAt: new Date().toISOString(),
      favorite: false,
      ...(manifest.icon ? { icon: manifest.icon } : {}),
    };
    await this.appService.upsertApp(appMetadata, appSource);

    const databaseSetupResults: Array<{ jobName: string; ok: boolean; message: string }> = [];
    for (const dbSpec of manifest.registryDatabases ?? []) {
      const result = await this.importRegistryDatabase(destination, dbSpec);
      if (result) databaseSetupResults.push(result);
    }

    for (const jobSpec of manifest.jobs) {
      const sourceJobPath = path.join(destination, "jobs", jobSpec.id);
      const jobRecord = this.buildJobRecordFromSpec(
        jobSpec,
        manifest.createdAt,
      );
      await this.jobsService.upsertJob(jobRecord, sourceJobPath);
    }

    // Fix data-sources.json: resolve dbPath from the local job paths
    const importedDataSourcesFile = path.join(
      this.appService.getAppsRootPath(),
      manifest.app.id,
      "data-sources.json",
    );
    try {
      const dsRaw = await fs.readFile(importedDataSourcesFile, "utf8");
      const config = parseDataSourcesFile(dsRaw);
      if (config.sources.length > 0) {
        const fixedSources = await Promise.all(
          config.sources.map(async (ds) => {
            if (ds.dbId && !ds.jobId) {
              const { initializeDatabaseRegistry } = await import(
                "./DatabaseRegistryService.js"
              );
              const registry = await initializeDatabaseRegistry();
              const record = registry.getById(ds.dbId);
              if (record) {
                return { ...ds, dbPath: record.localPath };
              }
            }
            const jobId = ds.jobId;
            if (jobId) {
              const resolvedPath =
                await this.jobsService.getJobDatabasePath(jobId);
              if (resolvedPath) {
                const enriched = { ...ds, dbPath: resolvedPath };
                const { initializeDatabaseRegistry } = await import(
                  "./DatabaseRegistryService.js"
                );
                const registry = await initializeDatabaseRegistry();
                return registry.enrichSource(enriched);
              }
            }
            return ds;
          }),
        );
        await fs.writeFile(
          importedDataSourcesFile,
          serializeDataSourcesFile({
            primary: config.primary,
            sources: fixedSources,
          }),
          "utf8",
        );
      }
    } catch {
      // No data-sources.json — fine, skip
    }

    // Proactively install dependencies for Python/Node jobs
    const setupResults: Array<{
      jobName: string;
      ok: boolean;
      message: string;
    }> = [...databaseSetupResults];
    for (const jobSpec of manifest.jobs) {
      const jobType = mapRuntimeToJobType(jobSpec.type);
      if (jobType === "python" || jobType === "node") {
        const result = await this.setupJobDependencies(
          jobSpec.id,
          jobType,
          jobSpec.name,
        );
        if (result.message) {
          setupResults.push({
            jobName: jobSpec.name,
            ok: result.ok,
            message: result.message,
          });
        }
      }
    }

    return {
      ...manifest,
      setupResults: setupResults.length > 0 ? setupResults : undefined,
    };
  }

  /**
   * Register one bundled registry database and build its schema. The data
   * file is optional (scrubbed by default); migrations are what make the
   * database usable, so a bundle without data still gets a working, empty DB.
   */
  private async importRegistryDatabase(
    bundleRoot: string,
    dbSpec: BundleManifest["registryDatabases"][number],
  ): Promise<{ jobName: string; ok: boolean; message: string } | null> {
    const name = `database ${dbSpec.label ?? dbSpec.dbId}`;
    try {
      const { getPaprDataDir } = await import("../../core/utils/paprRoot.js");
      const { initializeDatabaseRegistry } = await import(
        "./DatabaseRegistryService.js"
      );
      const { dbTursoDatabaseName } = await import("./tursoDatabaseNaming.js");
      const registry = await initializeDatabaseRegistry();
      const existing = registry.getById(dbSpec.dbId);
      const slug = (dbSpec.slug || dbSpec.dbId).replace(/[^a-zA-Z0-9._-]/g, "-");
      let targetPath =
        existing?.localPath ??
        path.join(getPaprDataDir(), "databases", slug, "data.db");
      if (!existing && registry.getByPath(targetPath)) {
        targetPath = path.join(getPaprDataDir(), "databases", dbSpec.dbId, "data.db");
      }
      const targetDir = path.dirname(targetPath);
      await fs.mkdir(targetDir, { recursive: true });

      const migrationsSrc = path.join(
        bundleRoot,
        dbSpec.migrationsPath ?? path.posix.join(path.posix.dirname(dbSpec.bundlePath), "migrations"),
      );
      const hasMigrations = existsSync(migrationsSrc);
      if (hasMigrations) {
        await fs.cp(migrationsSrc, path.join(targetDir, "migrations"), {
          recursive: true,
          force: false,
          errorOnExist: false,
        });
      }

      const sourceDbPath = path.join(bundleRoot, dbSpec.bundlePath);
      if (existsSync(sourceDbPath) && !existsSync(targetPath)) {
        await fs.copyFile(sourceDbPath, targetPath);
      }

      if (!existing) {
        await registry.register({
          dbId: dbSpec.dbId,
          localPath: targetPath,
          label: dbSpec.label,
          tursoShortName: dbTursoDatabaseName(dbSpec.dbId),
          isolation: dbSpec.isolation ?? "shared",
        });
      }

      if (!hasMigrations) {
        return existsSync(targetPath)
          ? null
          : { jobName: name, ok: false, message: `Registered ${name}, but the bundle has no migrations to build its tables` };
      }
      const { applyDatabaseMigrations } = await import(
        "./jobs/databaseMigrations.js"
      );
      const applied = await applyDatabaseMigrations(targetDir, targetPath);
      return {
        jobName: name,
        ok: true,
        message: `Registered ${name} and applied ${applied.length} migration(s)`,
      };
    } catch (error) {
      return {
        jobName: name,
        ok: false,
        message: `Could not set up ${name}: ${(error as Error).message}`,
      };
    }
  }

  async fetchCommunityRegistry(): Promise<CommunityRegistry> {
    const response = await fetch(COMMUNITY_REGISTRY_URL);
    if (!response.ok) {
      throw new Error(
        `Failed to fetch community registry: HTTP ${response.status}`,
      );
    }
    const text = await response.text();
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (parseError) {
      const detail =
        parseError instanceof Error ? parseError.message : String(parseError);
      throw new Error(
        `Community registry is not valid JSON (${detail}). ` +
          `The file on main must be fixed in the repo: ${COMMUNITY_REGISTRY_FILE_ON_GITHUB} ` +
          `(common mistake: a new bundle was appended without closing the previous object’s "platform" array and \`}\`).`,
      );
    }
    const validated = parseValidRegistryEntries(raw);
    return validated;
  }

  async importCommunityBundle(
    input: ImportCommunityBundleInput,
  ): Promise<BundleManifest> {
    await this.initialize();

    const tempDir = path.join(
      os.tmpdir(),
      `papr-community-bundle-${Date.now()}`,
    );
    await fs.mkdir(tempDir, { recursive: true });

    const { exec } = await import("child_process");
    const { promisify } = await import("util");
    const execAsync = promisify(exec);

    try {
      await execAsync(
        `git clone --depth 1 ${COMMUNITY_REPO_URL} ${tempDir}`,
        { timeout: 120000 },
      );
    } catch (error) {
      throw new Error(
        `Failed to clone community repo: ${(error as Error).message}`,
      );
    }

    const bundlePath = path.join(tempDir, input.repoPath);
    try {
      await fs.access(path.join(bundlePath, "manifest.json"));
    } catch {
      throw new Error(
        `Bundle not found at path: ${input.repoPath}`,
      );
    }

    try {
      const manifest = await this.importBundle({ sourcePath: bundlePath });
      return manifest;
    } finally {
      fs.rm(tempDir, { recursive: true, force: true }).catch(() => {
        /* best-effort cleanup */
      });
    }
  }

  async listBundles(): Promise<BundleSummary[]> {
    await this.initialize();
    const entries = await fs.readdir(this.bundlesRootPath, {
      withFileTypes: true,
    });
    const summaries: BundleSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const bundlePath = path.join(this.bundlesRootPath, entry.name);
      const manifestPath = path.join(bundlePath, "manifest.json");
      try {
        const raw = await fs.readFile(manifestPath, "utf8");
        const manifest = parseBundleManifest(JSON.parse(raw) as unknown);
        summaries.push({
          bundleId: manifest.bundleId,
          name: manifest.name,
          version: manifest.version,
          path: bundlePath,
          createdAt: manifest.createdAt,
        });
      } catch {
        continue;
      }
    }
    return summaries.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }
}

export function getBundleService(): BundleService {
  if (!bundleServiceInstance) {
    bundleServiceInstance = new BundleService();
  }
  return bundleServiceInstance;
}

export async function initializeBundleService(): Promise<BundleService> {
  const service = getBundleService();
  await service.initialize();
  return service;
}
