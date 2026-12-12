import { AsyncLocalStorage } from "async_hooks";
/**
 * Bash Tool - Command execution with security and timeout
 *
 * Executes bash commands with:
 * - Timeout enforcement (default 60s)
 * - Working directory control
 * - Environment variable isolation
 * - Output streaming support
 * - Error handling
 */

import { spawn } from "child_process";
import * as os from "os";
import { z } from "zod";
import { createTool } from "@mastra/core/tools";
import type { ToolResult } from "../types/tools.js";
import {
  substituteCustomKeys,
  substituteCustomKeysWithPermission,
  sanitizeError,
  getApiKeysForSanitization,
} from "./security.js";
import { wrapUntrustedContent } from "./contentProvenance.js";
import {
  buildAppDbBashGuidance,
  formatAppDbGuidanceBlock,
} from "../utils/appDbGuidance.js";
import {
  buildSqlitePathWarnings,
  detectScratchDbWriteWhenRegistryExpected,
  formatSqlitePathWarningBlock,
} from "../utils/sqlitePathGuard.js";
import { getJobToolEnv } from "./context.js";
import { admitBashCommand, type BashGovernorHandle } from "../system/bashGovernor.js";

function mergeBashEnv(inputEnv?: Record<string, string>): Record<string, string> {
  return { ...getJobToolEnv(), ...(inputEnv ?? {}) };
}

const KEY_REF_PATTERN = /\$\{[A-Z_][A-Z0-9_]*\}/;
const ENV_SEPARATOR = "\u0000PAPR_ENV\u0000";

/** True when any `env` value references a custom key (e.g. "$" + "{KEY_NAME}"). */
function envHasKeyRef(env: Record<string, string>): boolean {
  return Object.values(env).some((v) => typeof v === "string" && KEY_REF_PATTERN.test(v));
}

function keyRefUsed(keyName: string, command: string, env: Record<string, string>): boolean {
  const ref = `\${${keyName}}`;
  return command.includes(ref) || Object.values(env).some((v) => typeof v === "string" && v.includes(ref));
}

/**
 * Key refs used to be substituted in `command` only, so `env: { S: "${KEY}" }`
 * reached the process as the literal 28-char string "${KEY}" — silently, with a
 * successful exit. Join command + env values so one permission-aware pass covers both.
 */
function joinForSubstitution(command: string, env: Record<string, string>): string {
  const names = Object.keys(env);
  return [command, ...names.map((n) => env[n] ?? "")].join(ENV_SEPARATOR);
}

/** Inverse of joinForSubstitution: writes substituted env values back in place, returns the command. */
function splitAfterSubstitution(combined: string, env: Record<string, string>): string {
  const names = Object.keys(env);
  const parts = combined.split(ENV_SEPARATOR);
  names.forEach((n, i) => {
    env[n] = parts[i + 1] ?? env[n];
  });
  return parts[0];
}

function substituteEnvKeyRefs(env: Record<string, string>, customKeys: Record<string, string>): void {
  for (const name of Object.keys(env)) {
    if (typeof env[name] === "string" && KEY_REF_PATTERN.test(env[name])) {
      env[name] = substituteCustomKeys(env[name], customKeys);
    }
  }
}

/**
 * Papr user identity for shell commands. A raw memory-server call with the
 * workspace PAPR_API_KEY must send user_id / external_user_id or it routes to the
 * key owner. PAPR_API_KEY itself is left alone: a command may deliberately use a
 * different key (another org/namespace) where these ids must not be forced.
 */
async function paprIdentityBashEnv(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  try {
    const { getPaprUserId } = await import("../../gateway/utils/paprUserId.js");
    const userId = getPaprUserId()?.trim();
    if (userId) {
      out.PAPR_USER_ID = userId;
      out.PAPR_EXTERNAL_USER_ID = userId;
    }
  } catch {
    // Best-effort; commands still run without it.
  }
  return out;
}

/**
 * Warn (never block) when a command calls the memory server with the desktop's own
 * PAPR_API_KEY but sends no user_id / external_user_id. A workspace key alone routes
 * to the key owner, not the signed-in member. A different key (another org or
 * namespace the user can access) is left alone — no ids are needed there.
 */
export async function paprIdentityReminder(command: string): Promise<string | undefined> {
  if (!/papr\.ai|PAPR_MEMORY|\/v1\/(memory|cloud|documents|feedback)/i.test(command)) return undefined;
  if (/user_id|external_user_id|end_user_id|PAPR_USER_ID|PAPR_EXTERNAL_USER_ID/i.test(command)) return undefined;
  let desktopKey: string | undefined;
  try {
    const { getPaprApiKey } = await import("../../gateway/utils/keyResolver.js");
    desktopKey = (await getPaprApiKey())?.trim();
  } catch {
    return undefined;
  }
  if (!desktopKey) return undefined;
  let usesDesktopKey = command.includes(desktopKey);
  if (!usesDesktopKey && /\$\{?PAPR_API_KEY\b/.test(command)) {
    const stored = (await getCustomKeys())?.PAPR_API_KEY?.trim();
    const envKey = process.env.PAPR_API_KEY?.trim();
    usesDesktopKey = stored === desktopKey || (!stored && envKey === desktopKey);
  }
  if (!usesDesktopKey) return undefined;
  return (
    "This command calls the Papr memory server with this workspace's PAPR_API_KEY but sends no " +
    "user_id / external_user_id, so it runs as the key owner, not the signed-in user. Add " +
    "external_user_id=$PAPR_EXTERNAL_USER_ID (and user_id=$PAPR_USER_ID) to the request, or prefer the " +
    "built-in memory tools. Ignore this if you deliberately target the key owner."
  );
}

async function attachIdentityReminder(
  command: string,
  run: Promise<ToolResult<BashOutput>>,
): Promise<ToolResult<BashOutput>> {
  const [result, reminder] = await Promise.all([run, paprIdentityReminder(command).catch(() => undefined)]);
  if (!reminder) return result;
  const r = result as { data?: BashOutput; _paprIdentityReminder?: string };
  if (r.data && typeof r.data === "object") r.data._paprIdentityReminder = reminder;
  else r._paprIdentityReminder = reminder;
  return result;
}

/** Values of job requiredKeys injected into env — redacted from bash output like any other key. */
function jobSecretValues(): string[] {
  const env = getJobToolEnv();
  return (env.PAPR_SECRET_ENV_NAMES ?? "")
    .split(",")
    .map((name) => env[name.trim()])
    .filter((v): v is string => typeof v === "string" && v.length >= 8);
}

function jobDbSchemaDdlBlockResult(
  command: string,
  env: Record<string, string>,
): ToolResult<BashOutput> | null {
  const mergedEnv = mergeBashEnv(env);

  const replicaBlock = detectReplicaRegistrySqliteBlock(command, {
    appDb:
      typeof mergedEnv.APP_DB === "string" ? mergedEnv.APP_DB : undefined,
    jobDb:
      typeof mergedEnv.JOB_DB === "string" ? mergedEnv.JOB_DB : undefined,
    env: mergedEnv,
  });
  if (replicaBlock) {
    return {
      success: false,
      error: replicaBlock.message,
      type: "validation_error",
      data: {
        stdout: "",
        stderr: replicaBlock.message,
        exitCode: 1,
        command,
        duration: 0,
        _schemaMigrationReminder: replicaBlock.message,
      },
    };
  }

  const scratchWriteBlock = detectScratchDbWriteWhenRegistryExpected(command, {
    appDb:
      typeof mergedEnv.APP_DB === "string" ? mergedEnv.APP_DB : undefined,
    jobDb:
      typeof mergedEnv.JOB_DB === "string" ? mergedEnv.JOB_DB : undefined,
    env: mergedEnv,
  });
  if (scratchWriteBlock) {
    return {
      success: false,
      error: scratchWriteBlock.message,
      type: "validation_error",
      data: {
        stdout: "",
        stderr: scratchWriteBlock.message,
        exitCode: 1,
        command,
        duration: 0,
        _schemaMigrationReminder: scratchWriteBlock.message,
      },
    };
  }

  const migrationWrite = bashMigrationWriteBlockReason(command);
  if (migrationWrite) {
    return {
      success: false,
      error: migrationWrite,
      type: "validation_error",
      data: { stdout: "", stderr: migrationWrite, exitCode: 1, command },
    } as never;
  }

  const block = detectJobDbSchemaDdlBlock(command, {
    appDb:
      typeof mergedEnv.APP_DB === "string" ? mergedEnv.APP_DB : undefined,
    jobDb:
      typeof mergedEnv.JOB_DB === "string" ? mergedEnv.JOB_DB : undefined,
    env: mergedEnv,
  });
  if (!block) {
    return null;
  }
  return {
    success: false,
    error: block.message,
    type: "validation_error",
    data: {
      stdout: "",
      stderr: block.message,
      exitCode: 1,
      command,
      duration: 0,
      migrationPath: block.migrationPath,
      suggestedSql: block.suggestedSql,
      _schemaMigrationReminder: block.message,
    },
  };
}
import {
  isJobsIndexBashWriteBlocked,
  JOBS_INDEX_BASH_BLOCK_MESSAGE,
} from "../utils/jobsIndexBashGuard.js";
import { detectJobDbSchemaDdlBlock } from "../utils/jobDbSchemaGuard.js";
import { bashMigrationWriteBlockReason } from "../utils/migrationFileGuard.js";
import { detectReplicaRegistrySqliteBlock } from "../utils/replicaBashSqliteGuard.js";
import {
  buildNamespaceGitTrapWarning,
  detectNamespaceGitTrapCommand,
} from "../utils/namespaceGitTrapGuard.js";
import { isPaprAppsOrJobsSearchPath } from "../utils/paprAgentPaths.js";
import { getAgentShellCommand } from "../utils/platform.js";
import { classifyChildProcessError, isSpawnResourceError } from "../utils/childProcessErrors.js";
import { notifySpawnResourceError } from "../utils/spawnResourceErrorHandler.js";
import { execShellCommand } from "../utils/shellExec.js";
import { SPAWN_STDIO_IGNORE_IN } from "../utils/spawnStdio.js";
import {
  detectPlatformBrowserBashTip,
  formatPlatformBrowserBashTip,
} from "../utils/platformBrowserBashGuard.js";

import { destroyChildProcessStreams } from "../utils/destroyChildProcessStreams.js";

/** Commands that fetch or produce external content - wrap stdout for prompt injection defense */
const CURL_WGET_REGEX = /\b(curl|wget)\b/i;
const PYTHON_REGEX = /\b(python3?)\b/i;

function shouldWrapBashOutput(command: string): "curl" | "python" | null {
  if (CURL_WGET_REGEX.test(command)) return "curl";
  if (PYTHON_REGEX.test(command)) return "python";
  return null;
}

// Cache for custom keys to avoid loading on every bash call
let customKeysCache: Record<string, string> | null = null;
let customKeysCacheTime = 0;
const CACHE_TTL = 60000; // 60 seconds

export function invalidateCustomKeysCache(): void {
  customKeysCache = null;
  customKeysCacheTime = 0;
}

async function getCustomKeys(): Promise<Record<string, string>> {
  const now = Date.now();
  
  // Return cached keys if still valid
  if (customKeysCache && (now - customKeysCacheTime) < CACHE_TTL) {
    return customKeysCache;
  }
  
  // Build fresh keys map
  const keys: Record<string, string> = {};
  
  try {
    const { getCustomKeysService } =
      await import("../../gateway/services/CustomKeysService.js");
    const service = getCustomKeysService();
    const storedKeys = await service.listKeys();

    // Fetch values for all stored keys
    for (const keyMeta of storedKeys) {
      const value = await service.getKeyByName(keyMeta.name);
      if (value) {
        keys[keyMeta.name] = value;
      }
    }
  } catch (error) {
    console.warn("[Bash Tool] Failed to load custom keys:", error);
  }
  
  // Update cache
  customKeysCache = keys;
  customKeysCacheTime = now;
  
  return keys;
}

// Input schema - command required, others optional with smart defaults
const BashInputSchema = z.object({
  command: z.string().describe("The bash command to execute"),
  cwd: z
    .string()
    .optional()
    .describe("Working directory (optional, defaults to current directory)"),
  timeout: z
    .number()
    .optional()
    .describe("Timeout in milliseconds (optional, defaults to 60000)"),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Environment variables (optional, defaults to system environment)",
    ),
});

export type BashInput = z.infer<typeof BashInputSchema>;

// Output type
export interface BashOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  command: string;
  duration: number;
  /** Present when schema DDL is blocked on a synced database. */
  migrationPath?: string;
  suggestedSql?: string;
  _schemaMigrationReminder?: string;
  /** Actionable recovery hint when spawn fails (EBADF, EMFILE, fd pressure). */
  _processHint?: string;
  /** Desktop PAPR_API_KEY used against the memory server without user ids. */
  _paprIdentityReminder?: string;
  /** The resource governor paused or stopped this command, or refused to start it, because memory was short. */
  _memoryGovernor?: string;
}

/**
 * Detects if command is a grep search in PAPR folders
 * Returns { pattern, path } if detected, null otherwise
 */
export function detectPaprGrepCommand(command: string): { pattern: string; path: string } | null {
  // Match: grep [options] "multi word pattern" path/to/PAPR/...   (quoted: keep the whole phrase)
  // Also match: grep [options] pattern path/to/PAPR/...            (unquoted: one word)
  const grepRegex = /\bgrep\s+(?:-[a-zA-Z]+\s+)*(?:"([^"]+)"|'([^']+)'|([^"'\s]+))\s+(.+)/i;
  const match = command.match(grepRegex);
  
  if (!match) return null;
  
  const pattern = match[1] ?? match[2] ?? match[3]!;
  const grepPath = match[4]!.trim();

  if (isPaprAppsOrJobsSearchPath(grepPath)) {
    return { pattern, path: grepPath };
  }

  return null;
}

/** grep inside the Papr Work folder's documents/, workspace/ or repos/<name>/ (absolute, ~/ or $PAPR_HOME paths). */
export function detectPaprContextGrepCommand(command: string): { pattern: string; path: string } | null {
  const m = command.match(/\bgrep\s+(?:-[a-zA-Z]+\s+)*(?:"([^"]+)"|'([^']+)'|([^"'\s]+))\s+(.+)/i);
  if (!m) return null;
  const grepPath = m[4]!.trim().replace(/\\/g, "/");
  const inPapr = /(?:\/orgs\/[^/]+\/namespaces\/[^/]+|\/Papr|\$\{?PAPR_HOME\}?)\/(?:documents|workspace|repos\/[^/\s"']+)(?:[/\s"']|$)/i;
  return inPapr.test(grepPath) ? { pattern: m[1] ?? m[2] ?? m[3]!, path: m[4]!.trim() } : null;
}

/**
 * grep of the chat export (Chats/*.txt under the Papr Work folder) or of chats.db: the agent is looking for something
 * said earlier, so it gets earlier-context hits (whole messages), never code pointers.
 */
export function detectPaprChatGrepCommand(command: string): { pattern: string; path: string } | null {
  const m = command.match(/\bgrep\s+(?:-[a-zA-Z]+\s+)*(?:"([^"]+)"|'([^']+)'|([^"'\s]+))\s+(.+)/i);
  if (!m) return null;
  const p = m[4]!.trim().replace(/\\/g, "/");
  const inPapr = /(?:\/orgs\/[^/]+\/namespaces\/[^/]+|\/Papr|\$\{?PAPR_HOME\}?)\/Chats(?:[/\s"']|$)/i;
  return inPapr.test(p) ? { pattern: m[1] ?? m[2] ?? m[3]!, path: m[4]!.trim() } : null;
}

/** What the on-device code search embeds for a grep: pattern words + the user's request (searchQuery.ts). */
async function deviceQuery(pattern: string): Promise<string> {
  try {
    const [{ codeSearchQuery }, { getUserMessageForTools }] = await Promise.all([
      import("./codeEmbed/searchQuery.js"),
      import("./context.js"),
    ]);
    return codeSearchQuery(pattern, getUserMessageForTools());
  } catch {
    return pattern;
  }
}

/** Earlier-context block for a chat/doc grep: the user's request is the question when there is one. "" on any miss. */
async function earlierContextBlock(pattern: string, kind: "chat" | "doc", titlePrefix?: string): Promise<string> {
  try {
    const [{ getContextSearchRuntime }, { contextBlock }, { getUserMessageForTools }, { patternWords }] = await Promise.all([
      import("./contextSearch/runtime.js"),
      import("./contextSearch/format.js"),
      import("./context.js"),
      import("./codeEmbed/searchQuery.js"),
    ]);
    const rt = await getContextSearchRuntime();
    if (!rt) return "";
    const req = getUserMessageForTools()?.trim();
    const q = [patternWords(pattern), req ? req.slice(0, 600) : ""].filter(Boolean).join("\n");
    const r = await rt.search(q, { k: 3, kind, ...(titlePrefix ? { titlePrefix } : {}) });
    return contextBlock(r);
  } catch {
    return "";
  }
}

/** grep/rg flags that take a value as the next token (so the value is not mistaken for the pattern). */
const GREP_VALUE_FLAGS = new Set(["-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "--type", "--type-not", "--glob", "--include", "--exclude", "--exclude-dir", "--max-count", "--regexp", "--file", "--context", "--after-context", "--before-context"]);

/**
 * Any other grep / rg / git grep (the user's own git repos): pattern + target path. Handles a leading `cd <dir> &&`
 * and `git -C <dir> grep`, so the path is resolved against the folder the search really runs in. Repo consent is
 * checked later.
 */
export function detectRepoGrepCommand(command: string): { pattern: string; path: string } | null {
  const cmd = command.trim();
  // Split on && ; | outside quotes ("a|b" is a regex, not a pipe).
  const quoted: string[] = [];
  const masked = cmd.replace(/"[^"]*"|'[^']*'/g, (q) => `\u0000${quoted.push(q) - 1}\u0000`);
  const unmask = (x: string) => x.replace(/\u0000(\d+)\u0000/g, (_, i) => quoted[Number(i)]!);
  const segs = masked.split(/\s*(?:&&|;)\s*/).map(unmask);
  let dir: string | undefined;
  for (const raw of segs) {
    const seg = raw.trim();
    const cd = seg.match(/^cd\s+("[^"]+"|'[^']+'|\S+)\s*$/);
    if (cd) {
      const d = cd[1]!.replace(/^(["'])(.*)\1$/, "$2");
      dir = dir && !/^[~/]/.test(d) ? `${dir.replace(/\/$/, "")}/${d}` : d;
      continue;
    }
    // Only the search itself: `cmd | grep x` (grep as a filter on another command's output) is not a code search.
    const head = unmask(seg.replace(/"[^"]*"|'[^']*'/g, (q) => `\u0000${quoted.push(q) - 1}\u0000`).split(/\s*\|\s*/)[0]!);
    const git = head.match(/^git\s+(?:-C\s+("[^"]+"|'[^']+'|\S+)\s+)?grep\s+(.*)$/);
    const plain = git ? null : head.match(/^(?:grep|rg)\s+(.*)$/);
    if (!git && !plain) continue;
    if (git?.[1]) {
      const d = git[1].replace(/^(["'])(.*)\1$/, "$2");
      dir = dir && !/^[~/]/.test(d) ? `${dir.replace(/\/$/, "")}/${d}` : d;
    }
    const toks = (git ? git[2]! : plain![1]!).match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const args: string[] = [];
    let afterDashDash: string[] | null = null;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]!;
      if (t === "--") { afterDashDash = toks.slice(i + 1); break; }
      if (t.startsWith("-")) {
        if (t === "-e" || t === "--regexp") { if (toks[i + 1]) args.unshift(toks[++i]!); continue; }
        if (GREP_VALUE_FLAGS.has(t)) i++;
        continue;
      }
      args.push(t);
    }
    if (!args.length) continue;
    const unq = (x: string) => x.replace(/^(["'])(.*)\1$/, "$2");
    // git grep: words after the pattern are revisions unless after `--`; grep/rg: they are paths.
    const rest = git ? (afterDashDash ?? []) : [...args.slice(1), ...(afterDashDash ?? [])];
    let target = rest.length ? unq(rest[0]!) : ".";
    if (dir && !/^[~/]/.test(target)) target = target === "." ? dir : `${dir.replace(/\/$/, "")}/${target}`;
    return { pattern: unq(args[0]!), path: target };
  }
  return null;
}

/** One line asking the agent to confirm, once per repo, before the user's own code is indexed on this Mac. */
export function repoConsentLine(root: string): string {
  return (
    `=== On-device code search: not set up for ${root} ===\n` +
    `Ask the user once: "Index ${root} on this Mac for faster, smarter code search? Tracked files only; vectors stay on this device." ` +
    `Then call code_index_repo({ path: "${root}", allow: true|false }). Until then grep runs as usual.\n`
  );
}

const PAPR_PROJECT_ID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Extract mini-app or job UUID from a Papr grep path, if present. */
export function extractProjectIdFromPaprPath(grepPath: string): string | undefined {
  const match = grepPath.match(PAPR_PROJECT_ID_REGEX);
  return match?.[0];
}

/**
 * Build the semantic query for automatic hybrid grep + code memory search.
 * Synthesized server-side from grep pattern and path — agent just passes grep.
 */
export function buildHybridMemorySearchQuery(
  pattern: string,
  grepPath: string,
): string {
  const scope =
    isPaprAppsOrJobsSearchPath(grepPath) &&
    /(?:Jobs|jobs)\//i.test(grepPath.replace(/\\/g, "/"))
      ? "jobs"
      : isPaprAppsOrJobsSearchPath(grepPath)
        ? "mini-apps"
        : "projects";
  const projectId = extractProjectIdFromPaprPath(grepPath);
  const projectClause = projectId ? ` Focus on project ${projectId}.` : "";

  return (
    `Find Papr ${scope} code related to "${pattern}".${projectClause} ` +
    "Include modules, handlers, and components that implement or reference this topic."
  );
}

/**
 * Search PAPR Memory for code matching the hybrid query (semantic, not literal grep pattern).
 */
export interface MemoryCodeSearch {
  block: string | null;
  hits: Array<{ path: string; score: number }>;
}

export interface DeviceGrepHits {
  tier: string;
  backend: string;
  hits: Array<{ path: string; score: number; lineStart: number; lineEnd: number; jev?: number }>;
  /** Hits are in Jev order (repo greps): the block says so and shows Jev's probability. */
  reranked?: boolean;
}

/** Device hits first (their cosine order), then memory hits not already present, scored just below the last device hit. */
export function mergeDeviceHits(
  device: DeviceGrepHits["hits"],
  memory: MemoryCodeSearch["hits"],
): Array<MemoryCodeSearch["hits"][number] & { lineStart?: number; lineEnd?: number }> {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const have = (p: string) => device.some((d) => norm(p) === d.path || norm(p).endsWith(`/${d.path}`));
  const floor = Math.min(...device.map((d) => d.score));
  const rest = memory.filter((m) => m.path && !have(m.path)).map((m, i) => ({ path: m.path, score: floor - 0.001 * (i + 1) }));
  return [...device.map((d) => ({ path: d.path, score: d.score, lineStart: d.lineStart, lineEnd: d.lineEnd })), ...rest];
}

export function deviceHitsBlock(dev: DeviceGrepHits): string {
  const where = dev.tier === "cloud" ? "Papr Cloud" : dev.backend === "CoreMLEmbedder" ? "Neural Engine" : "on device";
  const how = dev.reranked ? `papr-embed-code + Jev, ${where}` : `papr-embed-code, ${where}`;
  let out = `=== Semantic code search (${how}) ===\n`;
  for (const h of dev.hits.slice(0, 8))
    out += `${h.path}:${h.lineStart}-${h.lineEnd}  (${typeof h.jev === "number" ? `Jev ${h.jev.toFixed(2)}, ` : ""}${h.score.toFixed(3)})\n`;
  return out;
}

async function searchPaprMemoryForCode(
  query: string,
  grepPath: string,
): Promise<MemoryCodeSearch> {
  const none: MemoryCodeSearch = { block: null, hits: [] };
  try {
    // Check if PAPR_API_KEY is available
    const { getApiKey } = await import("../../gateway/utils/keyResolver.js");
    const paprKey = await getApiKey('PAPR_API_KEY');
    
    if (!paprKey) {
      return none; // No PAPR key: code pointers still run without memory
    }
    
    // Import Papr client
    const { default: Papr } = await import('@papr/memory');
    const { buildSearchPolicy } = await import(
      "../../gateway/utils/paprMemoryPolicy.js"
    );
    const { PAPR_DEFAULT_HEADERS } = await import("./paprSurface.js");
    const { agenticGraphEnabled } = await import("./searchDefaults.js");
    const memoryBaseURL = process.env.PAPR_MEMORY_SERVER_URL?.replace(/\/$/, "") || undefined;
    const client = new Papr({
      xAPIKey: paprKey,
      defaultHeaders: PAPR_DEFAULT_HEADERS,
      ...(memoryBaseURL ? { baseURL: memoryBaseURL } : {}),
    });

    const projectId = extractProjectIdFromPaprPath(grepPath);
    const customMetadata: Record<string, string> = {
      source: "code_indexer",
    };
    if (projectId) {
      customMetadata.project_id = projectId;
    }

    // Same user/ACL scope as search_agent_memory and the CodeIndexer writes —
    // without it the search runs against a different (empty) scope.
    const { paprMemorySearchScopeSpread } = await import(
      "../../gateway/utils/memoryScopeResolver.js"
    );
    const scopeSpread = await paprMemorySearchScopeSpread();

    const { getAssistantMessageIdForTools, getCurrentChatId } = await import("./context.js");
    const toolCallId = bashToolCallId.getStore();
    const assistantMessageId = getAssistantMessageIdForTools();
    const chatId = getCurrentChatId();
    const { data: response, response: httpResponse } = await client.memory.search({
      query,
      ...scopeSpread,
      max_memories: 10,
      max_nodes: 10,
      enable_agentic_graph: agenticGraphEnabled(),
      response_format: "toon",
      policy: buildSearchPolicy({ defaultDomain: "code" }),
      metadata: {
        role: "assistant",
        category: "learning",
        customMetadata,
        // QueryLog join keys (not search filters).
        useCase: "code_grep",
        ...(assistantMessageId ? { clientMessageId: assistantMessageId } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(chatId ? { sessionId: chatId } : {}),
      } as Record<string, unknown>,
    }).withResponse();
    {
      const searchId = httpResponse.headers.get("X-Search-Id");
      const { recordSearchOnToolCall } = await import("../../gateway/services/storage/trainingSync.js");
      recordSearchOnToolCall(toolCallId, searchId, "code_grep");
    }
    
    // Format results - response.data.memories
    if (!response?.data?.memories || response.data.memories.length === 0) {
      return none;
    }
    
    // papr-code-search v2 ranks these hits (with the code graph and link sources) after grep finishes.
    const hits = response.data.memories.map((m) => {
      const md = m.customMetadata as Record<string, string> | undefined;
      return { path: md?.file_path ?? "", score: typeof m.score === "number" ? m.score : 0 };
    });

    let output = '=== Memory Search Results (Semantic) ===\n';
    output += `Found ${response.data.memories.length} relevant code files:\n\n`;
    
    for (const memory of response.data.memories) {
      const metadata = memory.customMetadata as Record<string, string> | undefined;
      const filePath = metadata?.file_path || 'unknown';
      const projectId = metadata?.project_id || 'unknown';
      const language = metadata?.language || 'unknown';
      
      output += `📄 ${filePath}\n`;
      output += `   Project: ${projectId}\n`;
      output += `   Language: ${language}\n`;
      output += `   Match: ${memory.content.substring(0, 200)}...\n\n`;
    }
    
    return { block: output, hits };
    
  } catch (error) {
    // Papr returns HTTP 404 "No relevant items found" for zero hits — that's an empty result, not a failure.
    const err = error as { status?: number; message?: string };
    if (err?.status === 404 && /no relevant items/i.test(err.message ?? "")) {
      return none;
    }
    console.warn('[Bash Tool] Memory search failed:', err?.message ?? error);
    return none; // Fail gracefully
  }
}

/**
 * Detect if a command is backgrounded (ends with &, nohup, or uses disown)
 */
function isBackgroundedCommand(command: string): boolean {
  const trimmed = command.trim();
  // Check for trailing &, nohup, or disown patterns
  return /&\s*$/.test(trimmed) || /\bnohup\b/.test(trimmed) || /\bdisown\b/.test(trimmed);
}

/** Who started a command, for the governor's messages: chat id, delegated job id, or null. */
async function currentOwner(): Promise<string | null> {
  try {
    const { getCurrentChatId, getCurrentDelegationJobId } = await import("./context.js");
    const job = getCurrentDelegationJobId();
    return job ? `job:${job}` : getCurrentChatId();
  } catch {
    return null;
  }
}

function governorRefusal(message: string, originalCommand: string, apiKeys: string[], startTime: number): ToolResult<BashOutput> {
  return {
    success: false,
    error: message,
    type: "memory_governor",
    data: {
      stdout: "",
      stderr: message,
      exitCode: -1,
      command: sanitizeError(originalCommand, apiKeys),
      duration: Date.now() - startTime,
      _memoryGovernor: message,
    },
  };
}

/**
 * Execute a backgrounded command using spawn with proper detachment
 */
async function executeBackgroundedCommand(
  command: string,
  cwd: string,
  env: Record<string, string>,
  apiKeys: string[],
  originalCommand: string,
  startTime: number,
  gov?: BashGovernorHandle,
): Promise<ToolResult<BashOutput>> {
  return new Promise((resolve) => {
    const sh = getAgentShellCommand(command);

    // Spawn detached with stdio ignored to prevent hanging on orphaned pipes
    const proc = spawn(sh.shell, sh.args, {
      cwd: cwd || process.cwd(),
      env: sh.env(Object.keys(env).length > 0 ? { ...process.env, ...env } : process.env),
      detached: true,
      stdio: "ignore", // Critical: don't inherit stdio pipes
    });
    // The governor keeps measuring a backgrounded model load after this call returns (the Nov 19 panic was four
    // backgrounded model processes); its lease is held until the process exits.
    gov?.onSpawn(proc.pid);
    proc.on("exit", () => { gov?.done(); });

    let settled = false;
    const finish = (result: ToolResult<BashOutput>): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    proc.on("error", (err) => {
      gov?.done();
      notifySpawnResourceError(err, "bash background spawn");
      const classified = classifyChildProcessError(err);
      finish({
        success: false,
        error: classified?.message ?? (err as Error).message,
        type: classified?.type ?? "spawn_error",
        data: {
          stdout: "",
          stderr: classified?.message ?? (err as Error).message,
          exitCode: -1,
          command: sanitizeError(originalCommand, apiKeys),
          duration: Date.now() - startTime,
          ...(classified?.agentHint ? { _processHint: classified.agentHint } : {}),
        },
      });
    });

    const reportStarted = (): void => {
      proc.unref();
      const pid = proc.pid;
      if (pid === undefined) {
        finish({
          success: false,
          error: "Background process failed to start (no PID assigned)",
          type: "spawn_error",
          data: {
            stdout: "",
            stderr: "Background process failed to start (no PID assigned)",
            exitCode: -1,
            command: sanitizeError(originalCommand, apiKeys),
            duration: Date.now() - startTime,
          },
        });
        return;
      }

      finish({
        success: true,
        data: {
          stdout:
            `Background process started (PID: ${pid})\n` +
            "Note: Use Job system for monitoring long-running processes.",
          stderr: "",
          exitCode: 0,
          command: sanitizeError(originalCommand, apiKeys),
          duration: Date.now() - startTime,
        },
      });
    };

    // spawn may succeed synchronously (pid set) or emit 'spawn' async
    if (proc.pid !== undefined) {
      reportStarted();
    } else {
      proc.on("spawn", reportStarted);
    }
  });
}



const WRITE_KEYWORDS_RE = /(>|>>|tee\b|sed\s+-i|cat\s+>|patch\b|git\s+(commit|reset|checkout|merge|rebase|cherry-pick|apply|am|stash\s+pop|revert)|cp\b|mv\b|rm\b|mkdir\b|touch\b|npm\s+(install|i|ci|update)|yarn\s+(add|install|upgrade)|pnpm\s+(add|install|update)|pip\s+install|poetry\s+(add|install|update)|cargo\s+(add|install|update)|brew\s+(install|upgrade)|make\b)/i;

/**
 * Probe whether `cwd` is inside a git work tree, and if so capture a quick
 * fingerprint of dirty state. Cheap (~5-15ms when in a repo, ~1-2ms when not).
 */
async function gitFingerprint(cwd: string | undefined): Promise<string | null> {
  try {
    const opts = { cwd: cwd || process.cwd(), timeout: 1500 };

    try {
      await execShellCommand("git rev-parse --is-inside-work-tree", opts);
    } catch {
      return null;
    }
    const { stdout } = await execShellCommand(
      "git status --porcelain --untracked-files=normal",
      opts,
    );
    return stdout;
  } catch {
    return null;
  }
}

/**
 * After a bash command finishes, if the git fingerprint changed, emit a
 * marker the UI parses to render an expandable file-changed card.
 *
 * Only runs when:
 *   1. Command looks like it could write files (heuristic regex).
 *   2. cwd is inside a git work tree.
 *   3. Fingerprint changed between before/after.
 */
async function captureGitChangesIfChanged(
  command: string,
  cwd: string | undefined,
  beforeFingerprint: string | null,
): Promise<string> {
  if (beforeFingerprint === null) return ""; // not in a git repo
  if (!WRITE_KEYWORDS_RE.test(command)) return ""; // read-only command
  try {
    const after = await gitFingerprint(cwd);
    if (after === null || after === beforeFingerprint) return "";

    const opts = { cwd: cwd || process.cwd(), timeout: 2500 };

    const { stdout: stat } = await execShellCommand("git diff HEAD --stat", opts).catch(() => ({
      stdout: "",
      stderr: "",
    }));
    let combinedStat = stat.trim();

    try {
      const { stdout: untracked } = await execShellCommand(
        "git ls-files --others --exclude-standard",
        opts,
      );
      const untrackedFiles = untracked
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      if (untrackedFiles.length > 0) {
        const lines = untrackedFiles.map((f) => ` ${f} | new file`);
        combinedStat = (combinedStat ? combinedStat + "\n" : "") + lines.join("\n");
      }
    } catch {
      // ignore
    }
    if (!combinedStat) return "";

    const { stdout: namesOut } = await execShellCommand(
      "git diff HEAD --name-only",
      opts,
    ).catch(() => ({ stdout: "", stderr: "" }));
    const files = namesOut.split("\n").map((s) => s.trim()).filter(Boolean);

    const payload = JSON.stringify({ stat: combinedStat, files });
    return `\n__GIT_CHANGES__:${payload}:__END__`;
  } catch {
    return "";
  }
}
/**
 * Execute bash command with timeout and safety
 */
export const __testing = { joinForSubstitution, splitAfterSubstitution, envHasKeyRef, keyRefUsed, substituteEnvKeyRefs };

export async function executeBashCommand(
  input: BashInput,
  executeCtx?: unknown,
): Promise<ToolResult<BashOutput>> {
  const { toolCallIdFromExecuteContext } = await import("./context.js");
  return bashToolCallId.run(toolCallIdFromExecuteContext(executeCtx), () =>
    attachIdentityReminder(input.command ?? "", executeBashCommandInner(input)),
  );
}

/** Tool call id of the running bash call, so code searches it triggers can tag it. */
const bashToolCallId = new AsyncLocalStorage<string | undefined>();

async function executeBashCommandInner(
  input: BashInput,
): Promise<ToolResult<BashOutput>> {
  const startTime = Date.now();

  // Apply defaults for optional parameters
  let { command } = input;
  const cwd = input.cwd || "";
  const timeout = input.timeout || 60000;
  const env = { ...(await paprIdentityBashEnv()), ...mergeBashEnv(input.env) };

  // Capture git fingerprint BEFORE command runs (cheap; no-op outside repos)
  // Only when the command might write — saves the probe for read-only ops.
  let __gitBefore: string | null = null;
  if (WRITE_KEYWORDS_RE.test(command)) {
    __gitBefore = await gitFingerprint(cwd);
  }

  try {
    // Security: Basic validation
    if (!command || command.trim().length === 0) {
      return {
        success: false,
        error: "Command cannot be empty",
        type: "validation_error",
      };
    }

    if (isJobsIndexBashWriteBlocked(command)) {
      return {
        success: false,
        error: JOBS_INDEX_BASH_BLOCK_MESSAGE,
        type: "validation_error",
      };
    }

    const schemaDdlBlock = jobDbSchemaDdlBlockResult(command, env);
    if (schemaDdlBlock) {
      return schemaDdlBlock;
    }
    
    // Check if this is a grep command in PAPR folders
    const grepInfo = detectPaprGrepCommand(command);
    // grep in documents/, workspace/ or repos/<name>/: on-device semantic hits only (no app/job pointers or memory).
    const contextGrep = grepInfo ? null : detectPaprContextGrepCommand(command);
    let memoryPromise: Promise<MemoryCodeSearch> | null = null;
    let devicePromise: Promise<DeviceGrepHits> | null = null;
    
    if (grepInfo) {
      // Cloud memory search alongside grep is off by default (slow, rarely added a file; see searchDefaults.ts).
      const { grepCloudMemoryEnabled } = await import("./searchDefaults.js");
      if (grepCloudMemoryEnabled()) {
        const memoryQuery = buildHybridMemorySearchQuery(
          grepInfo.pattern,
          grepInfo.path,
        );
        memoryPromise = searchPaprMemoryForCode(memoryQuery, grepInfo.path);
        console.log(
          `[Bash Tool] Detected grep in Papr folder, running parallel memory search: "${memoryQuery.substring(0, 120)}${memoryQuery.length > 120 ? "..." : ""}"`,
        );
      }
      // On-device papr-embed-code (Neural Engine / ONNX) runs alongside; never blocks grep (2 s budget, [] when not ready).
      // Query = the pattern as words + the user's request (Code Bench: 29 -> 41 of 50 misses in the semantic top 10).
      devicePromise = deviceQuery(grepInfo.pattern).then((q) =>
        import("./codeEmbed/runtime.js").then((m) => m.deviceHitsForGrep(grepInfo.path, q)),
      );
    }

    // documents/ greps and greps of the chat export: earlier-context search (keyword + papr-embed + Jev, whole
    // messages / sections). workspace/ and repos/ keep the code index hits.
    const chatGrep = grepInfo || contextGrep ? null : detectPaprChatGrepCommand(command);
    const docGrep = contextGrep && /\/documents(?:[/\s"']|$)/.test(contextGrep.path.replace(/\\/g, "/")) ? contextGrep : null;
    let contextPromise: Promise<string> | null = null;
    if (docGrep || chatGrep) {
      const g = (docGrep ?? chatGrep)!;
      contextPromise = earlierContextBlock(g.pattern, docGrep ? "doc" : "chat");
    }
    if (contextGrep && !docGrep) {
      devicePromise = deviceQuery(contextGrep.pattern).then((q) =>
        import("./codeEmbed/runtime.js").then((m) => m.deviceHitsForGrep(contextGrep.path, q)),
      );
    }

    // The user's own git repos (~/Developer/…): on-device hits once they allowed the repo; asked once otherwise.
    const repoGrep = grepInfo || contextGrep || chatGrep ? null : detectRepoGrepCommand(command);
    // A plain folder the user allowed (notes vault, ~/Documents/contracts): keyword + papr-embed + Jev over its documents.
    if (repoGrep && !contextPromise) {
      const [{ folderForGrep }, roots] = await Promise.all([import("./contextSearch/folders.js"), import("../utils/paprRoot.js")]);
      const folder = folderForGrep(process.env.PAPR_CODE_EMBED_DATA_DIR || roots.getPaprDataDir(), repoGrep.path, cwd ? cwd.replace(/^~(?=\/|$)/, os.homedir()) : undefined);
      if (folder) contextPromise = earlierContextBlock(repoGrep.pattern, "doc", `${folder.split(/[\\/]/).filter(Boolean).pop()}/`);
    }
    let repoAsk: string | undefined;
    if (repoGrep) {
      devicePromise = import("./codeEmbed/repoGrep.js").then(async (m) => {
        const { getUserMessageForTools } = await import("./context.js");
        const r = await m.repoHitsForGrep(repoGrep.path, await deviceQuery(repoGrep.pattern), 2_000, cwd ? cwd.replace(/^~(?=\/|$)/, os.homedir()) : undefined, {
          command, pattern: repoGrep.pattern, userRequest: getUserMessageForTools(),
        });
        repoAsk = r.askRepo;
        return r;
      });
    }

    // Get API keys for sanitization and substitution
    const apiKeys = [...getApiKeysForSanitization(), ...jobSecretValues()];

    // Quick check: does the command even use custom keys?
    const hasKeyPattern = KEY_REF_PATTERN.test(command) || envHasKeyRef(env);
    
    // Build custom keys map only if needed
    const customKeys: Record<string, string> = {};

    if (hasKeyPattern) {
      // 1. Add keys from environment
      for (const key of apiKeys) {
        const keyName = Object.keys(process.env).find(
          (k) => process.env[k] === key,
        );
        if (keyName) {
          customKeys[keyName] = key;
        }
      }

      // 2. Add keys from CustomKeysStorage (cached)
      const storedKeys = await getCustomKeys();
      for (const [keyName, value] of Object.entries(storedKeys)) {
        customKeys[keyName] = value;
        // Add to apiKeys array for sanitization
        if (!apiKeys.includes(value)) {
          apiKeys.push(value);
        }
      }
    }

    // Check if command uses any keys - if so, request permission
    const usesKeys = Object.keys(customKeys).some((keyName) =>
      keyRefUsed(keyName, command, env),
    );

    if (usesKeys) {
      try {
        // Use permission-aware substitution
        // The global permission requester is set by Gateway
        const { requestKeyPermission } =
          await import("../../gateway/permissions/PermissionRequester.js");

        // Permission is checked once per key, whether it is referenced in the
        // command or in an env value (the `env` parameter).
        const combined = await substituteCustomKeysWithPermission(
          joinForSubstitution(command, env),
          customKeys,
          { toolName: "bash", command: input.command },
          async (keyName, context) => {
            return await requestKeyPermission({
              keyName,
              description: `Allow ${keyName} to be used in bash command?`,
              isEnvKey: process.env[keyName] !== undefined,
              toolContext: context,
            });
          },
        );
        command = splitAfterSubstitution(combined, env);
      } catch (error) {
        // Permission denied or error requesting permission
        return {
          success: false,
          error: `Permission error: ${error instanceof Error ? error.message : String(error)}`,
          type: "permission_error",
        };
      }
    } else {
      // No keys used, simple substitution
      command = substituteCustomKeys(command, customKeys);
      substituteEnvKeyRefs(env, customKeys);
    }

    // Resource governor: memory-heavy commands (model loads, local LLMs, docker) wait for room or are refused with a
    // reason instead of starting on a machine that is already short of memory.
    const admission = await admitBashCommand(command, await currentOwner());
    if (!admission.ok) return governorRefusal(admission.message, input.command, apiKeys, startTime);
    const gov = admission.handle;

    // Check if this is a backgrounded command
    if (isBackgroundedCommand(command)) {
      console.log('[Bash Tool] Detected backgrounded command, using detached spawn');
      return await executeBackgroundedCommand(
        command,
        cwd,
        env,
        apiKeys,
        input.command,
        startTime,
        gov,
      );
    }

    // Execute with timeout and improved buffer (stdin ignored — prevents EBADF)
    const mergedExecEnv: NodeJS.ProcessEnv =
      Object.keys(env).length > 0
        ? { ...process.env, ...(env as Record<string, string>) }
        : process.env;

    let stdout: string | undefined;
    let stderr: string | undefined;
    // grep exits 1 when nothing matches. For a hybrid grep that is exactly when the semantic results matter, so
    // treat it as an empty result (exitCode 1, success) instead of throwing them away in the error path.
    let grepNoMatch = false;
    let governorNote: string | undefined;
    try {
      try {
        ({ stdout, stderr } = await execShellCommand(command, {
          cwd: cwd || process.cwd(),
          timeout,
          maxBuffer: 100 * 1024 * 1024,
          env: mergedExecEnv,
          agentShell: true,
          onSpawn: gov.onSpawn,
        }));
      } finally {
        governorNote = gov.done();
      }
    } catch (err) {
      if (governorNote) throw Object.assign(err as object, { governorNote });
      const e = err as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean };
      if (grepInfo && e?.code === 1 && !e.killed && !(e.stderr ?? "").trim()) {
        grepNoMatch = true;
        stdout = e.stdout ?? "";
        stderr = "";
      } else {
        throw err;
      }
    }
    
    // Validate output exists (catch undefined/null from process failures)
    if (stdout === undefined && stderr === undefined) {
      console.warn('[Bash Tool] ⚠️ Command returned undefined output - possible process crash');
      return {
        success: false,
        error: 'Command returned no output (possible timeout or process failure)',
        type: 'execution_error',
        data: {
          stdout: '',
          stderr: 'No output captured from process',
          exitCode: -1,
          command: sanitizeError(command, apiKeys),
          duration: Date.now() - startTime,
        },
      };
    }
    
    // If we started a memory search, wait for it now
    let memoryResults: string | null = null;
    let memoryHits: Array<MemoryCodeSearch["hits"][number] & { lineStart?: number; lineEnd?: number }> = [];
    if (grepInfo && memoryPromise) {
      try {
        ({ block: memoryResults, hits: memoryHits } = await memoryPromise);
        if (memoryResults) {
          console.log(`[Bash Tool] Memory search returned ${memoryResults.split('\n').length} lines`);
        }
      } catch (error) {
        console.warn('[Bash Tool] Memory search error:', error);
        // Continue without memory results
      }
    }

    if (contextPromise) {
      const block = await contextPromise.catch(() => "");
      if (block) memoryResults = memoryResults ? `${block}\n${memoryResults}` : block;
    }

    // On-device hits lead: same model the ranking was tuned on (papr-embed-code), current local files, no network.
    if ((grepInfo || contextGrep || repoGrep) && devicePromise) {
      const dev = await devicePromise.catch(() => null);
      if (dev && dev.hits.length) {
        // Ranking (pointers, Jev) sees every hit; the visible block only shows hits that add something (#1161).
        memoryHits = mergeDeviceHits(dev.hits, memoryHits);
        const { isSingleFileGrep, shownHits } = await import("./codeEmbed/hitFilter.js");
        const target = (grepInfo ?? contextGrep ?? repoGrep)!.path;
        const workDir = cwd ? cwd.replace(/^~(?=\/|$)/, os.homedir()) : undefined;
        const { isExactLookupHit } = await import("./codeEmbed/hitFilter.js");
        // A repo grep that found the exact name/string it asked for: the semantic block only adds noise.
        const exact = !!repoGrep && isExactLookupHit(repoGrep.pattern, stdout || "");
        const shown = isSingleFileGrep(target, workDir) || exact ? [] : shownHits(dev.hits, { grepStdout: stdout || "" });
        if (shown.length) {
          const block = deviceHitsBlock({ ...dev, hits: shown });
          memoryResults = memoryResults ? `${block}\n${memoryResults}` : block;
        }
      } else if (repoAsk) {
        const line = repoConsentLine(repoAsk);
        memoryResults = memoryResults ? `${line}\n${memoryResults}` : line;
      }
    }

    const duration = Date.now() - startTime;

    // Sanitize output before returning (no truncation - prepareStep keeps last full)
    let sanitizedStdout = sanitizeError(stdout || "", apiKeys);
    const sanitizedStderr = sanitizeError(stderr || "", apiKeys);
    
    // papr-code-search v2: ≤5 ranked pointers (papr-embed + code graph + bm25 + command/load/table/entity links).
    // Runs even when memory returned nothing; "" on any failure.
    if (grepInfo) {
      const { codePointersForGrep } = await import("./codeSearchV2.js");
      // Lexical/link sources use the grep pattern, not the boilerplate memory query ("Find Papr mini-apps code…").
      const { getUserMessageForTools } = await import("./context.js");
      const pointers = await codePointersForGrep(grepInfo.path, command, grepInfo.pattern, grepInfo.pattern, memoryHits, stdout || "", getUserMessageForTools());
      if (pointers) memoryResults = memoryResults ? `${pointers}\n${memoryResults}` : pointers;
    }

    // Combine memory results with grep results if available
    if (memoryResults && sanitizedStdout) {
      sanitizedStdout = `${memoryResults}\n\n=== Grep Results (Exact Match) ===\n${sanitizedStdout}`;
    } else if (memoryResults) {
      sanitizedStdout = `${memoryResults}\n\n=== Grep Results ===\nNo exact matches found.\n`;
    }

    // Wrap stdout from curl/wget/python - external content may contain prompt injections
    const wrapSource = shouldWrapBashOutput(input.command);
    if (wrapSource && sanitizedStdout) {
      sanitizedStdout = wrapUntrustedContent(wrapSource, "", sanitizedStdout);
    }

    // App file edits are picked up by AppService filesystem watchers (debounced rebuild + reload). (UI renders as expandable file-changed card).
    // Only fires when (1) cwd is a git repo, (2) command looked write-y,
    // (3) status fingerprint changed between before/after.
    try {
      const gitMarker = await captureGitChangesIfChanged(
        command,
        cwd,
        __gitBefore,
      );
      if (gitMarker) sanitizedStdout += gitMarker;
    } catch {
      // best-effort only
    }

    const mergedEnv: NodeJS.ProcessEnv =
      Object.keys(env).length > 0
        ? { ...process.env, ...(env as Record<string, string>) }
        : process.env;

    const sqliteWarnings = buildSqlitePathWarnings(command, {
      appDb:
        typeof mergedEnv.APP_DB === "string" ? mergedEnv.APP_DB : undefined,
      jobDb:
        typeof mergedEnv.JOB_DB === "string" ? mergedEnv.JOB_DB : undefined,
      env: mergedEnv,
    });
    if (sqliteWarnings.length > 0) {
      sanitizedStdout += formatSqlitePathWarningBlock(sqliteWarnings);
    }

    // papr-code-harness v1.2: note when the agent repeats the same command with the same output
    try {
      const { checkLoop } = await import("./loopBreaker.js");
      const { getCurrentChatId, getCurrentDelegationJobId } = await import("./context.js");
      const sid = getCurrentDelegationJobId() ?? getCurrentChatId() ?? "";
      sanitizedStdout += checkLoop(sid, input.command, `${stdout ?? ""}\u0000${stderr ?? ""}`);
    } catch {
      // best-effort only
    }

    const appDbGuidance = buildAppDbBashGuidance(command);
    if (appDbGuidance) {
      sanitizedStdout += formatAppDbGuidanceBlock(appDbGuidance);
    }

    const oversizedWarning = await (async () => {
      const { formatOversizedAppFileWarningBlock } = await import(
        "../utils/oversizedAppFileWarnings.js"
      );
      return formatOversizedAppFileWarningBlock(input.command, cwd || process.cwd());
    })();
    if (oversizedWarning) {
      sanitizedStdout += oversizedWarning;
    }

    if (detectNamespaceGitTrapCommand(command)) {
      sanitizedStdout = buildNamespaceGitTrapWarning() + sanitizedStdout;
    }

    const platformBashTip = detectPlatformBrowserBashTip(command);
    if (platformBashTip) {
      sanitizedStdout += formatPlatformBrowserBashTip(platformBashTip);
    }

    void import("../../gateway/services/toolCapture/ToolCaptureService.js")
      .then(({ scheduleBashCapture }) =>
        scheduleBashCapture({
          originalCommand: input.command,
          stdout: sanitizedStdout,
        }),
      )
      .catch((error) => {
        console.warn(
          "[Bash Tool] Tool capture scheduling failed:",
          error instanceof Error ? error.message : String(error),
        );
      });

    return {
      success: true,
      data: {
        stdout: sanitizedStdout,
        stderr: sanitizedStderr,
        exitCode: grepNoMatch ? 1 : 0,
        command: sanitizeError(command, apiKeys), // Sanitize command too
        duration,
        ...(sqliteWarnings.length > 0
          ? { _sqlitePathWarnings: sqliteWarnings }
          : {}),
        ...(oversizedWarning ? { _largeFileReminder: oversizedWarning.trim() } : {}),
        ...(governorNote ? { _memoryGovernor: governorNote } : {}),
      },
    };
  } catch (error: unknown) {
    const duration = Date.now() - startTime;
    const apiKeys = [...getApiKeysForSanitization(), ...jobSecretValues()];
    const governorNoteErr = (error as { governorNote?: string } | null)?.governorNote;

    if (isSpawnResourceError(error)) {
      notifySpawnResourceError(error, "bash tool spawn");
    }

    const classified = classifyChildProcessError(error, timeout);
    if (classified) {
      const execError = error as {
        stdout?: string;
        stderr?: string;
      };
      const sanitizedError = sanitizeError(classified.message, apiKeys);
      let errStdout = sanitizeError(execError.stdout || "", apiKeys);
      const wrapSource = shouldWrapBashOutput(input.command);
      if (wrapSource && errStdout) {
        errStdout = wrapUntrustedContent(wrapSource, "", errStdout);
      }
      return {
        success: false,
        error: sanitizedError,
        type: classified.type,
        data: {
          stdout: errStdout,
          stderr: sanitizeError(execError.stderr || "", apiKeys),
          exitCode: classified.exitCode,
          command: sanitizeError(input.command, apiKeys),
          duration,
          ...(classified.agentHint
            ? { _processHint: classified.agentHint }
            : {}),
          ...(governorNoteErr ? { _memoryGovernor: governorNoteErr } : {}),
        },
      };
    }

    // Unknown error
    const message = error instanceof Error ? error.message : String(error);
    const sanitizedMessage = sanitizeError(message, apiKeys);
    return {
      success: false,
      error: governorNoteErr ? `${governorNoteErr} (${sanitizedMessage})` : `Bash execution failed: ${sanitizedMessage}`,
      type: governorNoteErr ? "memory_governor" : "unknown_error",
    };
  }
}

/**
 * Execute bash command with streaming output
 * Useful for long-running commands
 */
export async function executeBashCommandStreaming(
  input: BashInput,
  onData: (type: "stdout" | "stderr", data: string) => void,
): Promise<ToolResult<BashOutput>> {
  return attachIdentityReminder(input.command ?? "", executeBashCommandStreamingInner(input, onData));
}

async function executeBashCommandStreamingInner(
  input: BashInput,
  onData: (type: "stdout" | "stderr", data: string) => void,
): Promise<ToolResult<BashOutput>> {
  const startTime = Date.now();

  // Apply defaults for optional parameters
  let command = input.command;
  const cwd = input.cwd || "";
  const timeout = input.timeout || 60000;
  const env = { ...(await paprIdentityBashEnv()), ...mergeBashEnv(input.env) };

  if (!command || command.trim().length === 0) {
    return {
      success: false,
      error: "Command cannot be empty",
      type: "validation_error",
    };
  }

  if (isJobsIndexBashWriteBlocked(command)) {
    return {
      success: false,
      error: JOBS_INDEX_BASH_BLOCK_MESSAGE,
      type: "validation_error",
    };
  }

  const schemaDdlBlock = jobDbSchemaDdlBlockResult(command, env);
  if (schemaDdlBlock) {
    return schemaDdlBlock;
  }

  // Get API keys for sanitization and substitution
  const apiKeys = [...getApiKeysForSanitization(), ...jobSecretValues()];

  // Quick check: does the command even use custom keys?
  const hasKeyPattern = KEY_REF_PATTERN.test(command) || envHasKeyRef(env);

  // Build custom keys map only if needed
  const customKeys: Record<string, string> = {};

  if (hasKeyPattern) {
    // 1. Add keys from environment
    for (const key of apiKeys) {
      const keyName = Object.keys(process.env).find(
        (k) => process.env[k] === key,
      );
      if (keyName) {
        customKeys[keyName] = key;
      }
    }

    // 2. Add keys from CustomKeysStorage (cached)
    const storedKeys = await getCustomKeys();
    for (const [keyName, value] of Object.entries(storedKeys)) {
      customKeys[keyName] = value;
      // Add to apiKeys array for sanitization
      if (!apiKeys.includes(value)) {
        apiKeys.push(value);
      }
    }
  }

  // Check if command uses any keys - if so, request permission
  const usesKeys = Object.keys(customKeys).some((keyName) =>
    keyRefUsed(keyName, command, env),
  );

  if (usesKeys) {
    try {
      // Use permission-aware substitution
      const { requestKeyPermission } =
        await import("../../gateway/permissions/PermissionRequester.js");

      // Permission is checked once per key, whether it is referenced in the
      // command or in an env value (the `env` parameter).
      const combined = await substituteCustomKeysWithPermission(
        joinForSubstitution(command, env),
        customKeys,
        { toolName: "bash", command: input.command },
        async (keyName, context) => {
          return await requestKeyPermission({
            keyName,
            description: `Allow ${keyName} to be used in bash command?`,
            isEnvKey: process.env[keyName] !== undefined,
            toolContext: context,
          });
        },
      );
      command = splitAfterSubstitution(combined, env);
    } catch (error) {
      // Permission denied - return error immediately
      return {
        success: false,
        error: `Permission error: ${error instanceof Error ? error.message : String(error)}`,
        type: "permission_error",
      };
    }
  } else {
    // No keys used, simple substitution
    command = substituteCustomKeys(command, customKeys);
    substituteEnvKeyRefs(env, customKeys);
  }

  const admission = await admitBashCommand(command, await currentOwner());
  if (!admission.ok) return governorRefusal(admission.message, input.command, apiKeys, startTime);
  const gov = admission.handle;

  return new Promise((resolve) => {
    let stdoutData = "";
    let stderrData = "";
    let killTimer: NodeJS.Timeout | null = null;

    const sh = getAgentShellCommand(command);
    const proc = spawn(sh.shell, sh.args, {
      cwd: cwd || process.cwd(),
      env: sh.env(env ? { ...process.env, ...(env as Record<string, string>) } : process.env),
      timeout,
      stdio: SPAWN_STDIO_IGNORE_IN,
    });
    gov.onSpawn(proc.pid);

    // Stream stdout (sanitize before sending)
    proc.stdout.on("data", (data: Buffer) => {
      const text = data.toString();
      stdoutData += text;
      const sanitized = sanitizeError(text, apiKeys);
      onData("stdout", sanitized);
    });

    // Stream stderr (sanitize before sending)
    proc.stderr.on("data", (data: Buffer) => {
      const text = data.toString();
      stderrData += text;
      const sanitized = sanitizeError(text, apiKeys);
      onData("stderr", sanitized);
    });

    // Handle exit
    proc.on("close", (code: number | null) => {
      if (killTimer) clearTimeout(killTimer);
      destroyChildProcessStreams(proc);
      const governorNote = gov.done();

      const duration = Date.now() - startTime;
      const exitCode = code ?? -1;

      // Sanitize final output (no truncation - prepareStep keeps last full)
      let sanitizedStdout = sanitizeError(stdoutData, apiKeys);
      const sanitizedStderr = sanitizeError(stderrData, apiKeys);
      const sanitizedCommand = sanitizeError(input.command, apiKeys);

      // Wrap stdout from curl/wget/python - external content may contain prompt injections
      const wrapSource = shouldWrapBashOutput(input.command);
      if (wrapSource && sanitizedStdout) {
        sanitizedStdout = wrapUntrustedContent(wrapSource, "", sanitizedStdout);
      }

      if (exitCode === 0) {
        // App file edits: AppService tree watcher handles debounced rebuild + reload.

        void import("../../gateway/services/toolCapture/ToolCaptureService.js")
          .then(({ scheduleBashCapture }) =>
            scheduleBashCapture({
              originalCommand: input.command,
              stdout: sanitizedStdout,
            }),
          )
          .catch((error) => {
            console.warn(
              "[Bash Tool] Tool capture scheduling failed:",
              error instanceof Error ? error.message : String(error),
            );
          });

        resolve({
          success: true,
          data: {
            stdout: sanitizedStdout,
            stderr: sanitizedStderr,
            exitCode,
            command: sanitizedCommand,
            duration,
            ...(governorNote ? { _memoryGovernor: governorNote } : {}),
          },
        });
      } else {
        resolve({
          success: false,
          error: sanitizeError(
            `Command failed with exit code ${exitCode}`,
            apiKeys,
          ),
          type: "execution_error",
          data: {
            stdout: sanitizedStdout,
            stderr: sanitizedStderr,
            exitCode,
            command: sanitizedCommand,
            duration,
            ...(governorNote ? { _memoryGovernor: governorNote } : {}),
          },
        });
      }
    });

    // Handle errors
    proc.on("error", (error: Error) => {
      if (killTimer) clearTimeout(killTimer);
      destroyChildProcessStreams(proc);
      gov.done();

      const duration = Date.now() - startTime;
      let sanitizedStdout = sanitizeError(stdoutData, apiKeys);
      const sanitizedStderr = sanitizeError(stderrData, apiKeys);
      const sanitizedCommand = sanitizeError(input.command, apiKeys);
      const classified = classifyChildProcessError(error, timeout);
      const failure = classified ?? {
        type: "spawn_error" as const,
        message: `Could not start command — ${error.message}`,
        exitCode: -1,
      };
      const sanitizedError = sanitizeError(failure.message, apiKeys);

      const wrapSource = shouldWrapBashOutput(input.command);
      if (wrapSource && sanitizedStdout) {
        sanitizedStdout = wrapUntrustedContent(wrapSource, "", sanitizedStdout);
      }

      resolve({
        success: false,
        error: sanitizedError,
        type: failure.type,
        data: {
          stdout: sanitizedStdout,
          stderr: sanitizedStderr,
          exitCode: failure.exitCode,
          command: sanitizedCommand,
          duration,
          ...(failure.agentHint ? { _processHint: failure.agentHint } : {}),
        },
      });
    });

    // Handle timeout - use SIGKILL to ensure process dies
    killTimer = setTimeout(() => {
      if (!proc.killed) {
        console.warn('[Bash Tool Streaming] Timeout exceeded, sending SIGKILL');
        proc.kill("SIGKILL");
      }
    }, timeout);
  });
}

/**
 * Tool definition for Mastra
 */
export const bashTool = createTool({
  id: "bash",
  description: `Execute bash commands on the system.

WHEN TO USE BASH TOOL:
✓ Short commands that complete in <60 seconds
✓ Commands with output <100MB
✓ One-off operations: file operations, git commands, package installs, quick scripts, API probes (curl), sqlite peeks on job scratch DBs
✗ NEVER sqlite3/sqlite3.connect on a registry DB (data/databases/*/data.db) — even SELECT truncates the WAL and wedges cloud sync; blocked. Use query_cloud_turso / papr_db_sync_status, or sqlite3 "file:$PATH?mode=ro"
✓ Commands where you need to see the full output immediately
✓ Exploring data shape BEFORE committing to create_job — bash first, job only when reusable/scheduled/app-wired

WHEN TO USE JOB SYSTEM INSTEAD (create_job — not bash):
✓ User or mini-app will rerun this by name (button, schedule, pipeline)
✓ Linked to mini-app (appIds) and writes to $APP_DB
✓ Long-running processes (servers, training jobs, CI/CD pipelines)
✗ Commands that need monitoring or checkpointing
✗ Commands producing >100MB output or running >60 seconds
✗ Workflows requiring multiple coordinated long-running steps

BACKGROUNDED COMMANDS (ending with &, nohup, disown):
- Auto-detected and returned immediately with PID
- NO output captured (stdio fully detached)
- NO monitoring available after return
- Use ONLY for fire-and-forget tasks
- For monitored background work → use Job system

⚠️ PARALLEL EXECUTION WARNING:
When you make multiple bash calls in one response, they execute IN PARALLEL.
This can cause race conditions and jammed execution:
- DON'T: Make 5+ bash calls at once (causes confusion, delays, race conditions)
- DON'T: Use 'cd' to change directories (doesn't persist across parallel calls)
- DON'T: Have multiple calls modify the same file
- DO: Use 'cwd' parameter instead of 'cd' commands
- DO: Limit to 2-3 bash calls per response when possible
- DO: Use '&&' within a single bash command for sequential operations

Examples:
✅ GOOD: bash({ command: "npm install", cwd: "~/project" })
❌ BAD: bash({ command: "cd ~/project" }) then bash({ command: "npm install" })
✅ GOOD: bash({ command: "mkdir dir && cd dir && touch file.txt" })
❌ BAD: bash("mkdir dir"), bash("cd dir"), bash("touch file.txt") - parallel = broken

LIMITS:
- Timeout: 60 seconds (foreground commands only)
- Output buffer: 100MB
- Process killed with SIGKILL on timeout

Examples:
- Quick check: {"command": "git status"}
- Install deps: {"command": "npm install", "cwd": "/path/to/project"}
- Background task: {"command": "nohup python train.py > train.log 2>&1 &"} → returns immediately with PID, no output
- Long training (WRONG): {"command": "python train.py"} → will timeout at 60s, use Job instead
- Large output (WRONG): {"command": "grep -r pattern /"} → may exceed 100MB, use streaming or Job instead`,
  inputSchema: BashInputSchema,
  execute: executeBashCommand,
});
