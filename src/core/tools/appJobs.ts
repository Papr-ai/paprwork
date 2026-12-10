import { gatewayBackgroundBudget } from "../../gateway/services/gatewayBackgroundBudget.js";
import { inferJobProvider } from "../utils/ollamaModelFit.js";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { isPlatformInjectedEnvKey } from "../utils/platformInjectedEnvKeys.js";
import { RequirementItemSchema } from "../types/bundles.js";
import {
  JobRequiredKeysSchema,
  declareJobKeysOnApps,
  jobRequiredKeyNames,
} from "./appKeysJobDeclarations.js";
import { applyExactStringReplacement } from "../utils/exactStringReplace.js";
import { withFileEditLock } from "../utils/fileEditLock.js";
import { buildPostEditSnippet } from "../utils/postEditSnippet.js";
import { coerceAppIdsValue } from "../utils/coerceAppIds.js";
import {
  buildJobScriptPathReminder,
  formatJobScriptPathBlockMessage,
  assessJobScriptPath,
  hasBlockingJobScriptPathIssues,
} from "../utils/jobScriptPathValidation.js";
import {
  scanSourceForSchemaDdlAntiPattern,
} from "../utils/jobDbSchemaGuard.js";
import {
  assertProductArchitectGate,
  CREATE_APP_IMPLEMENTATION_REMINDER,
  PRODUCT_ARCHITECT_REMINDER,
} from "../utils/productArchitectGate.js";
import {
  buildAppDbJobReminder,
  buildAppDbRunJobFailureReminder,
  buildHardcodedRegistryDbIdReminder,
} from "../utils/appDbGuidance.js";
import { getPaprWorkspacePathsForAgent } from "../utils/paprAgentPaths.js";
import { validateMiniAppIcon } from "../utils/miniAppIconValidation.js";
import { getPaprBundlesDir } from "../utils/paprRoot.js";
import { DESIGN_DIRECTIVE_SHORT } from "../constants/designDirective.js";
import { asToonOrRows } from "../utils/toonRows.js";
import { platformIdsFromRequirements } from "../../gateway/utils/platformCdpBridge.js";
import { getApiKeysForSanitization, sanitizeError } from "./security.js";
import {
  buildCappedRuntimeErrorList,
  buildCappedValidationIssueList,
} from "../utils/capValidationIssues.js";

/** Models often send `fileName`; our schemas use `filename`. Normalize before parse to avoid wasted tool calls. */
function coerceFilenameAliasInToolArgs(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const o = raw as Record<string, unknown>;
  if (o.filename === undefined && typeof o.fileName === "string") {
    return { ...o, filename: o.fileName };
  }
  return raw;
}

function normalizeAppFileEntry(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const file = { ...(raw as Record<string, unknown>) };
  if (file.filename === undefined && typeof file.fileName === "string") {
    file.filename = file.fileName;
  }
  if (file.filename === undefined && typeof file.path === "string") {
    file.filename = file.path;
  }
  if (file.filename === undefined && typeof file.name === "string") {
    file.filename = file.name;
  }
  if (file.content === undefined && typeof file.source === "string") {
    file.content = file.source;
  }
  return file;
}

function tryParseJsonString(value: string): unknown {
  const trimmed = value.trim();
  if (
    !trimmed.startsWith("[") &&
    !trimmed.startsWith("{") &&
    !trimmed.startsWith('"')
  ) {
    return value;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

/** Models often send `name`/`appFiles` or JSON-string `files` — normalize before Zod parse. */
function coerceCreateAppAliases(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const o = { ...(raw as Record<string, unknown>) };

  if (o.title === undefined && typeof o.name === "string") {
    o.title = o.name;
  }

  if (o.files === undefined && o.appFiles !== undefined) {
    o.files = o.appFiles;
  }

  if (typeof o.files === "string") {
    const parsed = tryParseJsonString(o.files);
    if (parsed !== o.files) {
      o.files = parsed;
    }
  }

  if (Array.isArray(o.files)) {
    o.files = o.files.map((item) => {
      if (typeof item === "string") {
        const parsed = tryParseJsonString(item);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? normalizeAppFileEntry(parsed)
          : item;
      }
      return normalizeAppFileEntry(item);
    });
  }

  return o;
}

/** Models sometimes send appIds as a JSON string instead of an array — coerce before Zod parse. */
function coerceCreateJobAliases(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const o = { ...(raw as Record<string, unknown>) };
  if (o.type === undefined && typeof o.jobType === "string") {
    o.type = o.jobType;
  }
  delete o.jobType;
  delete o.workingDirectory;

  if (o.appIds !== undefined) {
    const coerced = coerceAppIdsValue(o.appIds);
    if (coerced !== undefined) {
      o.appIds = coerced;
    }
  }

  return o;
}

function toolSchemaWithFilenameAlias<T extends z.ZodType>(schema: T) {
  return z.preprocess(coerceFilenameAliasInToolArgs, schema);
}

function toolSchemaWithCreateJobAliases<T extends z.ZodType>(schema: T) {
  return z.preprocess(coerceCreateJobAliases, schema);
}

const NO_EMOJI_UI_REMINDER =
  "⚠️ NO EMOJIS in mini-app UI — validate_app errors on emoji in .html/.ts/.tsx/.css/.js. " +
  "Use SVG icons and plain text labels only. Tab icons: inline SVG or PNG data URI (never emoji).";

const APP_VERIFY_AFTER_EDIT_REMINDER =
  "REQUIRED after every app file edit (before more edits): " +
  "validate_app({ appId }) — includes esbuild + auto runtime preview + iframe console errors. " +
  "If validate_app passes, optionally webview_snapshot for visual checks. " +
  "When cloud sync is enabled, follow _cloudSyncReminder in the validate_app result (push_cloud_sync). " +
  "Do not edit other files until validate_app passes.";

async function buildCloudSyncAfterValidationReminder(
  appId: string,
): Promise<string | undefined> {
  const { isCloudSyncEnabled } = await import(
    "../../gateway/utils/cloudSyncEnabled.js"
  );
  if (!isCloudSyncEnabled()) {
    return undefined;
  }
  return (
    "Cloud sync is ON — validation passed: call push_cloud_sync({ appId: \"" +
    appId +
    "\" }) to back up app code + linked DBs to the web (same as Publish changes in the app tab). " +
    "Then get_cloud_sync_status({ appId }) to confirm sync state (user can also tap Check status). " +
    "Skip if the user asked for local-only work or you already pushed this app in this turn."
  );
}

const APP_SOURCE_EDIT_REMINDER =
  "Edit mini-app source via read_app_file + write_file (create/overwrite) or edit_file / edit_app_file_lines (patches). " +
  "Do NOT use bash rm/touch on app paths — workspace apps live under the active org namespace (see appPath in tool results), not ~/Papr/apps/{id}. " +
  "base.css is auto-injected Liquid Glass (system file, no line limit). Put custom CSS in style.css. " +
  "Prototype UI with mock data first; wire DBs with create_database → attach_database → create_job({ writeDbIds }). " +
  "For large binaries (video, PDFs >10MB), use App Files — read src/resources/agent-docs/APP_FILES_GUIDE.md (NOT git sync).";

/** @deprecated Use APP_SOURCE_EDIT_REMINDER — kept for tool result field name compatibility. */
const APP_FILES_PATH_REMINDER = APP_SOURCE_EDIT_REMINDER;

const APP_BUILD_FAILED_REMINDER =
  "BUILD FAILED. Fix all errors above before editing any other files. " +
  "Re-run validate_app after each fix until it passes.";

const JOB_EVENTS_REMINDER =
  "⚠️ LIVE UPDATES (REQUIRED for job-backed apps):\n" +
  "import { subscribeJobEvents } from '/__papr__/papr-job-events.ts';\n" +
  "subscribeJobEvents({ jobIds: [JOB_ID], onDbChanged: () => loadData(), onStatusChanged: (e) => updateBadge(e) });\n" +
  "loadData(); // initial query on page load\n" +
  "Job writes PAPR_DB_* / APP_DB → onDbChanged refreshes UI. NEVER poll. Do NOT copy papr-job-events.ts into the app — /__papr__/ is external at build time.\n" +
  "Turso sync follows attach_database (data-sources.json). Cloud web reads Turso via same /api/db/query.";

const CHAT_OPEN_REMINDER =
  "⚠️ ASK-AGENT BUTTONS (desktop): window.paprAPI.invoke('chat.open', { message: '…' }) opens main chat — " +
  "sandbox does NOT block this. Never say mini-apps cannot open chat. " +
  "App code cannot call delegate_task; use chat.open for conversational flows or /api/jobs/run for background AI.";

const BASH_FIRST_REMINDER =
  "⚠️ ONE-OFF WORK: This looks like a quick one-time task with no schedule, no app wiring, and no pipeline. " +
  "Prefer bash({ command: '…' }) for probes and single runs — only keep this job if the user will rerun it, " +
  "needs a schedule, or a mini-app button depends on it.";

const LINKEDIN_CDP_REMINDER =
  "⚠️ LINKEDIN CDP JOB: Attach to Papr-managed Chrome (Playwright connect_over_cdp on :9222). " +
  "Python: from papr_platform_browser import connect_platform_browser → browser, page = await connect_platform_browser(pw, 'linkedin.com'). " +
  "Never browser.new_page(). User must connect LinkedIn in Settings first.";

const NON_LINKEDIN_CDP_WARNING =
  "⚠️ NON-LINKEDIN CDP: reddit-api/x-api/instagram-api attach Papr Chrome on desktop — avoid for scrapers. " +
  "Prefer ${REDDIT_*}/${TWITTER_*}/${INSTAGRAM_*} cookie keys in command + headless Playwright or requests (works in cloud). " +
  "Only keep *-api if you explicitly need a live desktop tab.";

function buildPlatformCdpReminder(
  jobType: string,
  requirements?: string[],
): string | undefined {
  if (jobType !== "python" && jobType !== "node") {
    return undefined;
  }
  const platformIds = platformIdsFromRequirements(requirements);
  if (platformIds.length === 0) {
    return undefined;
  }
  if (platformIds.includes("linkedin")) {
    return LINKEDIN_CDP_REMINDER;
  }
  return NON_LINKEDIN_CDP_WARNING;
}

type AppValidationIssue = {
  file: string;
  line?: number;
  severity: "error" | "warning";
  message: string;
  rule?: string;
};

async function runPostEditAppValidation(
  appId: string,
): Promise<{
  valid: boolean;
  buildBlocked: boolean;
  errorMessage?: string;
  issues: AppValidationIssue[];
  filesChecked: number;
}> {
  const { getAppService } = await import("../../gateway/services/AppService.js");
  const appService = getAppService();
  const validation = await appService.validateApp(appId);

  const issues: AppValidationIssue[] = validation.issues.map((issue) => ({
    file: issue.file,
    line: issue.line,
    severity: issue.severity,
    message: issue.message,
    rule: issue.rule,
  }));

  if (validation.valid) {
    return {
      valid: true,
      buildBlocked: false,
      issues,
      filesChecked: validation.filesChecked,
    };
  }

  // Undeclared keys block like any other error: whoever edits an app declares
  // its keys (declare_app_keys) before moving on. Publish itself never blocks.
  const errorCount = issues.filter((issue) => issue.severity === "error").length;
  const warningCount = issues.filter((issue) => issue.severity === "warning").length;
  const issueList = buildCappedValidationIssueList(issues);

  return {
    valid: false,
    buildBlocked: errorCount > 0,
    errorMessage: [
      `⛔ BUILD FAILED — ${errorCount} error(s), ${warningCount} warning(s). Fix ALL errors before more edits.`,
      "",
      issueList,
      "",
      "ACTION REQUIRED: Fix every ❌ error now. Common fixes: rename .ts → .tsx for JSX, close mismatched braces, split CODE files over 100 lines (move long report text to content/*.md instead), undeclared keys → declare_app_keys.",
    ].join("\n"),
    issues,
    filesChecked: validation.filesChecked,
  };
}

function buildAppEditToolResult(input: {
  appId?: string;
  data: Record<string, unknown>;
  postValidation: Awaited<ReturnType<typeof runPostEditAppValidation>>;
  editedFilename?: string;
  postEditContent?: string;
  postEditFocusLine?: number;
  postEditFocusText?: string;
  largeFileReminder?: string;
}): {
  success: boolean;
  data: Record<string, unknown>;
  error?: string;
  _verifyReminder: string;
  _backendKeysReminder?: string;
  _emojiReminder: string;
  _jobEventsReminder?: string;
  _largeFileReminder?: string;
} {
  const { data, postValidation, editedFilename, postEditContent } = input;
  const backendKeysReminder =
    editedFilename?.startsWith("backend/") ? BACKEND_VAULT_KEYS_REMINDER : undefined;
  const jobEventsReminder = postValidation.issues.some(
    (issue) =>
      issue.rule === "no-db-polling" || issue.rule === "prefer-job-events",
  )
    ? JOB_EVENTS_REMINDER
    : undefined;

  const postEditFields =
    postEditContent !== undefined
      ? buildPostEditSnippet(postEditContent, {
          focusLine: input.postEditFocusLine,
          focusText: input.postEditFocusText,
        })
      : undefined;

  const enrichedData = postEditFields
    ? {
        ...(input.appId ? { appId: input.appId } : {}),
        ...data,
        postEditSnippet: postEditFields.postEditSnippet,
        totalLines: postEditFields.totalLines,
        snippetTruncated: postEditFields.snippetTruncated,
      }
    : input.appId
      ? { appId: input.appId, ...data }
      : data;

  if (postValidation.buildBlocked) {
    return {
      success: false,
      error: postValidation.errorMessage,
      data: {
        ...enrichedData,
        buildBlocked: true,
        validation: {
          valid: false,
          filesChecked: postValidation.filesChecked,
          issues: postValidation.issues,
        },
      },
      _verifyReminder: APP_BUILD_FAILED_REMINDER,
      _emojiReminder: NO_EMOJI_UI_REMINDER,
      ...(backendKeysReminder ? { _backendKeysReminder: backendKeysReminder } : {}),
      ...(jobEventsReminder ? { _jobEventsReminder: jobEventsReminder } : {}),
      ...(input.largeFileReminder ? { _largeFileReminder: input.largeFileReminder } : {}),
    };
  }

  return {
    success: true,
    data: {
      ...enrichedData,
      buildCheck: {
        valid: postValidation.valid,
        filesChecked: postValidation.filesChecked,
        message: postValidation.valid
          ? `✓ Build check passed (${postValidation.filesChecked} files)`
          : `✓ Edit saved with ${postValidation.issues.filter((i) => i.severity === "warning").length} warning(s) — fix before shipping`,
        issues:
          postValidation.issues.length > 0 ? postValidation.issues : undefined,
      },
    },
    _verifyReminder: APP_VERIFY_AFTER_EDIT_REMINDER,
    _emojiReminder: NO_EMOJI_UI_REMINDER,
    ...(backendKeysReminder ? { _backendKeysReminder: backendKeysReminder } : {}),
    ...(jobEventsReminder ? { _jobEventsReminder: jobEventsReminder } : {}),
    ...(input.largeFileReminder ? { _largeFileReminder: input.largeFileReminder } : {}),
  };
}

const BACKEND_VAULT_KEYS_REMINDER =
  "Backend vault keys: when handlers read os.environ / process.env, key names are auto-synced " +
  "into backend/manifest.json action \"keys\". Declare each with declare_app_keys (what it is for, owner vs user, required) — " +
  "validate_app reports undeclared keys as an error. " +
  "The gateway injects Settings → Integration Keys as environment variables. " +
  "Do NOT grep keychain, query custom-keys.json, call get_key, or invent /api/keys endpoints. " +
  "Linked DBs: attach_database first; gateway injects PAPR_DB_{KEY}* for every linked source. " +
  "Set \"sourceId\": \"alias\" on the action (or params.sourceId from frontend) for the active DB — " +
  "APP_DB / PAPR_DB_URL = active source; Python papr_db.connect(\"alias\") or connect() for active. " +
  "Frontend call: fetch('/api/app/backend/:action', { body: JSON.stringify({ appId, params: { sourceId: 'billing', ... } }) }). " +
  "Publishable browser-safe keys (Maps embed, etc.): POST /api/credentials/client-keys — not the manifest keys array.";

const JOB_VERIFY_AFTER_EDIT_REMINDER =
  "REQUIRED after every job file edit (before more edits): " +
  "run_job({ jobId }) → read_job_logs({ jobId }). " +
  "For Python scripts: bash({ command: 'python3 -m py_compile <file>' }) for quick syntax check.";

const SCRIPT_JOB_TYPES = new Set([
  "python",
  "node",
  "bash",
  "shell",
  "swift",
]);

const LLM_SDK_PACKAGES = new Set([
  "anthropic",
  "openai",
  "google-generativeai",
  "google-genai",
  "litellm",
  "langchain",
  "langchain-openai",
  "langchain-anthropic",
  "langchain-google-genai",
  "instructor",
  "ollama",
]);

const AGENT_JOB_LLM_REMINDER =
  "⚠️ LLM IN SCRIPT JOB: This job appears to call OpenAI/Anthropic/Gemini directly. " +
  "Prefer type: \"subagent\" — built-in sign-in/API routing, caching, tools, delivery, recipes, no SDK code. " +
  "Use a sub-agent profile runtime to replace the system prompt or turn memory/wiki/tools off for neutral or cheap calls. " +
  "Keep a script ONLY when the model call is a step inside script code that is already running (row loop, pandas/scraping pipeline), " +
  "and then call models via `from papr_llm import complete` (runs on the gateway's model credentials, fallbacks and caching; no model key needed in requiredKeys), not raw SDKs. " +
  "Example: create_job({ type: \"agent\", command: \"Analyze leads and save top 5 to registry DB\", writeDbIds: [dbId], provider: \"anthropic\" }) " +
  "Read: read_skill({ skillId: \"preloaded-agent-job-output-guide\" })";

function isScriptJobType(type: string): boolean {
  return SCRIPT_JOB_TYPES.has(type);
}

function requirementLooksLikeLlmSdk(requirement: string): boolean {
  const normalized = requirement.toLowerCase().trim();
  if (LLM_SDK_PACKAGES.has(normalized)) {
    return true;
  }
  return (
    normalized.startsWith("langchain") ||
    normalized.startsWith("openai-") ||
    normalized === "@anthropic-ai/sdk"
  );
}

function detectLlmSignalsInJobConfig(
  type: string,
  command: string | undefined,
  requirements: string[] | undefined,
): boolean {
  if (!isScriptJobType(type)) {
    return false;
  }

  if ((requirements ?? []).some(requirementLooksLikeLlmSdk)) {
    return true;
  }

  const cmd = command ?? "";
  if (/\$\{(?:OPENAI|ANTHROPIC|GOOGLE)_API_KEY\}/.test(cmd)) {
    return true;
  }

  const lowerCmd = cmd.toLowerCase();
  return (
    lowerCmd.includes("api.openai.com") ||
    lowerCmd.includes("api.anthropic.com") ||
    lowerCmd.includes("generativelanguage.googleapis.com")
  );
}

const appFileSchema = toolSchemaWithFilenameAlias(
  z.object({
    filename: z.string().min(1),
    content: z.string(),
  }),
);

const createAppSchema = z.preprocess(
  coerceCreateAppAliases,
  z.object({
  title: z.string().min(1),
  headline: z
    .string()
    .max(80)
    .optional()
    .describe(
      "One line (≤80 chars) saying what the app does for the user, outcome first — e.g. \"Write docs together, live\". " +
        "Shown on the sign-in page, link previews and Community. Always set it; keep the longer detail in description.",
    ),
  description: z.string().optional(),
  tags: z
    .array(z.string().min(2).max(24))
    .min(1)
    .max(8)
    .describe(
      "**REQUIRED:** 1–8 topic tags for Community/Team catalog discovery (e.g. dashboard, gtm, sales, analytics). " +
        "Lowercase words describing what the app is about — NOT API services, integrations, or key names.",
    ),
  icon: z
    .string()
    .superRefine((val, ctx) => {
      const result = validateMiniAppIcon(val);
      if (!result.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: result.message,
        });
      }
    })
    .describe(
      "**REQUIRED:** Mini-app icon (tabs, apps grid, favorites). " +
        "**Brand standard (preferred):** One 3D liquid-glass water droplet on pure white, one subject inside, Apple-keynote aesthetic — see `docs/design/papr-mini-app-droplet.png`. " +
        "Master prompt: `Create a minimalist premium icon on a pure white background. Show one perfect transparent water droplet sphere, centered, with soft glass-like edges, subtle reflections, delicate refraction, and a polished Apple-keynote aesthetic. Inside the droplet, place [SUBJECT]. No text, no extra objects, no multiple droplets, no clutter. Lots of whitespace.` " +
        "Append: pure white background; one droplet only; one subject only; centered; no text; minimal soft shadow only. " +
        "Output 512×512 PNG as `data:image/png;base64,...`. " +
        "Fallback: compact SVG with stroke=currentColor and fill=none only (transparent background — UI adds the glass orb; filled white circles are rejected). " +
        "Never use emoji icons. Anti-patterns: flat blue gradient orbs, white circle backgrounds, busy scenes, gray backgrounds, multiple bubbles.",
    ),
  files: z.array(appFileSchema).optional(),
  html: z.string().optional(),
  css: z.string().optional(),
  javascript: z.string().optional(),
  }),
);

const dependencySchema = z.object({
  jobId: z.string().min(1),
  onStatus: z.enum(["completed", "failed"]).default("completed"),
  autoTrigger: z
    .boolean()
    .optional()
    .describe(
      "REQUIRED for automatic pipeline chaining: set true so this job starts by itself when the parent job reaches onStatus (e.g. completed). " +
        "If omitted or false, dependsOn only enforces order when something else starts this job (manual run_job, schedule, or running a downstream job that pulls the chain). " +
        "Every link in a fire-and-forget chain (A finishes → run B → B finishes → run C) needs autoTrigger: true on B's dependency on A and on C's dependency on B. " +
        "update_job: if you replace dependsOn without autoTrigger, auto-start is removed.",
    ),
});

const retrySchema = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(1),
  backoffMs: z.number().int().min(0).max(120000).default(1000),
});

const deliverySchema = z.object({
  channel: z.literal("chat"),
  targetId: z.string().min(1),
});

const scheduleSchema = z.object({
  enabled: z.boolean().default(true),
  cron: z.string().min(1).optional(),
  intervalMs: z.number().int().min(1000).optional(),
  atTime: z.string().min(1).optional(),
  catchUpMissed: z.boolean().optional(),
}).describe(
  "Schedule for automatic runs. Agent jobs every 15–30 min require user approval before running (token-heavy).",
);

const recipeConfigSchema = z.object({
  enabled: z.boolean().default(true),
  autoEvaluate: z.boolean().optional().default(true).describe(
    "Automatically evaluate each run against the recipe on completion"
  ),
  passThreshold: z.number().min(0).max(1).optional().default(0.7).describe(
    "Minimum score (0-1) for a run to pass evaluation"
  ),
  evaluatorProvider: z.enum(["openai", "anthropic", "google", "ollama"]).optional(),
  evaluatorModel: z.string().optional(),
});

const jobRuntimeTypeSchema = z.enum([
  "shell",
  "bash",
  "node",
  "python",
  "swift",
  "agent",
  "subagent",
]);

// passthrough(): Groq validates tool args against JSON Schema (additionalProperties: false by default).
// We coerce common wrong keys in preprocess, then accept extras at the API layer without listing them in properties.
const jobDescriptionSchema = z
  .string()
  .max(300)
  .describe(
    "One line, outcome first: what the job does and what it produces (e.g. 'Researches a company and writes a 1-page brief to the briefs table'). " +
      "Shown to Claude/ChatGPT via MCP and to other agents choosing which job to run. Always set it.",
  );
const jobInputsSchema = z
  .array(
    z.object({
      name: z.string().min(1).max(64).describe("Env var name the job reads, e.g. COMPANY"),
      description: z.string().max(300).optional().describe("One plain sentence: what to pass"),
      required: z.boolean().optional().describe("false when the job runs fine without it (default true)"),
      example: z.string().max(200).optional().describe("Example value, e.g. 'acme.com'"),
    }),
  )
  .max(20)
  .describe(
    "Run inputs callers pass as params (mini-app runJob params, run_job params, MCP papr_run_job params). Each arrives as an env var: " +
      "python os.environ.get('COMPANY'), node process.env.COMPANY, agent prompts ${COMPANY}. Declare every one the job reads — " +
      "without this list, external agents can't know what to pass. Not for secrets (use requiredKeys). Omit or [] when the job takes no inputs.",
  );

const createJobSchemaCore = z
  .object({
  name: z.string().min(1),
  description: jobDescriptionSchema.optional(),
  inputs: jobInputsSchema.optional(),
  type: jobRuntimeTypeSchema.describe(
    "REQUIRED. Job runtime: shell, bash, node, python, swift, agent, or subagent. Use this field name exactly — not jobType.",
  ),
  appIds: z
    .array(z.string().min(1))
    .min(1)
    .describe(
      "REQUIRED. Mini-app UUID(s) this job belongs to (from list_apps). " +
        "Pass multiple IDs when one job serves several apps. " +
        "Use ['__standalone__'] only for jobs not tied to any mini-app.",
    ),
  writeDbIds: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Registry dbIds this job writes to (from create_database). " +
        "Required when the job persists data mini-apps read. Omit for scratch-only jobs ($JOB_DB). " +
        "Example: writeDbIds: ['db-a1b2c3d4']",
    ),
  folder: z
    .string()
    .optional()
    .describe(
      "Folder label to group related jobs (e.g. 'ingestion', 'processing', 'reporting'). " +
        "Use list_job_folders first to see existing groups. Same name = same folder.",
    ),
  command: z.string().optional(),
  requiredKeys: JobRequiredKeysSchema.optional().describe(
    "Settings keys to inject into the job as environment variables (never pass secrets as CLI args). " +
      "Bare names work for local runs: ['VERCEL_API_KEY']. When the job is linked to an app, declare each key instead so " +
      "publish knows what it is: [{ name: 'OPENAI_API_KEY', purpose: 'Writes your drafts', provider: 'owner' | 'user', required: true }] " +
      "(owner = app publisher supplies it; user = each visitor connects their own). ${NAME} job parameters that are not secrets go in declare_app_keys notKeys.",
  ),
  requirements: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Python/Node packages to install before running. Creates a venv automatically. Example: ['anthropic', 'requests', 'sqlite-utils']. " +
        "Platform automation: **LinkedIn ONLY** — include linkedin-api + playwright; script uses papr_platform_browser.connect_platform_browser() (CDP to Papr Chrome :9222). " +
        "**X, Reddit, Instagram, etc.** — use ${TWITTER_*}/${REDDIT_*}/${INSTAGRAM_*} cookie keys in command + headless Playwright or requests; do NOT add reddit-api/x-api/instagram-api (no CDP). " +
        "Custom sites: platform:site-id + playwright only when CDP to a live desktop tab is explicitly needed.",
    ),
  dependsOn: z
    .array(dependencySchema)
    .optional()
    .describe(
      "Upstream jobs. Use autoTrigger: true on each entry when this job should start automatically when the parent reaches onStatus (required for A→B→C chains).",
    ),
  runtimeCalls: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Job IDs this job calls at runtime via HTTP (POST /api/jobs/run). " +
        "Used for visualization only (shows dashed arrows in graph). " +
        "Example: ['agent_summarizer', 'data_validator']",
    ),
  retries: retrySchema.optional(),
  deliver: deliverySchema.optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
  schedule: scheduleSchema.optional(),
  subAgentId: z.string().min(1).optional(),
  delegatedBy: z.string().min(1).optional(),
  delegationTask: z.string().min(1).optional(),
  delegationContext: z.string().optional(),
  outputMode: z.enum(["natural", "structured"]).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  maxTurns: z.number().int().min(1).max(100).optional(),
  memoryPolicy: z
    .enum(["none", "summary", "full"])
    .optional()
    .describe(
      "Text log writeback to Papr Memory. Default: none. Job SQLite data (data.db) syncs to memory automatically on successful completion regardless of this setting.",
    ),
  reportChatId: z.string().min(1).optional(),
  provider: z
    .enum(["openai", "anthropic", "google", "ollama"])
    .optional()
    .describe(
      "Provider for agent/subagent jobs. Overrides default. Example: 'openai', 'anthropic', 'ollama'",
    ),
  executionCapability: z
    .enum(["local-only", "local-preferred", "cloud-preferred"])
    .optional()
    .describe(
      "Cloud placement. Omit: app-linked → local-preferred, standalone → local-only, desktop-only code → local-only automatically; subagent jobs use the profile's value.",
    ),
  model: z
    .enum([
      // Anthropic
      "claude-haiku-4-5",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "claude-opus-4-6",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      // OpenAI
      "gpt-5-6-luna",
      "gpt-5-6-terra",
      "gpt-5-6-sol-low",
      "gpt-5-6-sol",
      "gpt-5-6-sol-high",
      "gpt-6-astra",
      "gpt-5.4-mini",
      "gpt-5.5-low",
      "gpt-5.5",
      "gpt-5.5-high",
      "gpt-5.3-codex",
      // Google
      "gemini-2.5-flash-lite",
      "gemini-2.5-flash",
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
      "gemini-3-flash-preview",
      "gemini-3.5-flash",
      "gemini-3.6-flash",
      "gemini-3.7-flash",
      "gemini-3.8-flash",
      "gemini-4-carbon",
      "gemini-4-neon",
      "gemini-4-argon",
      "gemini-4-hydrogen",
      "gemini-3.1-pro-preview",
      // Ollama - Qwen
      "qwen3.5:0.8b",
      "qwen3.5:2b",
      "qwen3.5:4b-q4_k_m",
      "qwen3.5:latest",
      "qwen3.5:9b-q4_k_m",
      "qwen3.5:27b",
      // Ollama - Recursive Flint
      "flint:latest",
      "flint:40b",
      // Ollama - Thinking Machines Inkling 2 Mini (looped)
      "inkling-2-mini:latest",
      "inkling-2-mini:26b-a5b",
      // Ollama - Gemma 4
      "gemma4:e2b",
      "gemma4:e4b",
      "gemma4:12b",
      "gemma4:26b",
      // Ollama - Gemma 3 (legacy)
      "gemma3:270m",
      "gemma3:1b",
      "gemma3:4b-it-q4_k_m",
      "gemma3:4b-it-qat",
      "gemma3:latest",
      "gemma3:12b-it-q4_k_m",
      "gemma3:27b",
    ])
    .optional()
    .describe(
      "Model ID for agent/subagent jobs. Must match exact model ID. Recommended: 'claude-sonnet-5-5', 'gpt-5-6-sol', 'gemini-3.8-flash', 'qwen3.5:latest'",
    ),
  recipe: recipeConfigSchema.optional().describe(
    "Execution recipe configuration. When enabled, an agent evaluates each run against the recipe's quality rubric. " +
    "Use write_recipe to set the actual recipe content (markdown with intent, criteria, rubric, anti-patterns, edge cases)."
  ),
})
  .passthrough();

const createJobSchema = toolSchemaWithCreateJobAliases(createJobSchemaCore);

const runJobSchema = z.object({
  jobId: z.string().min(1),
  logBytes: z.number().int().min(200).max(200000).optional(),
  runtime: z
    .enum(["local", "cloud"])
    .optional()
    .describe(
      "Where to execute: local (default) = desktop gateway; cloud = Papr Cloud runtime (syncs git first, then POST /v1/cloud/runtime/job-run). Use cloud to test jobs while the Mac is awake.",
    ),
  params: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Run parameters, passed to the job as env vars (same as a mini-app's runJob params), e.g. { PROJECT_ID: 'p1', MODE: 'sample' }. Works for local and cloud runs.",
    ),
});

const linkAppDataSourceSchema = z
  .object({
    appId: z.string().min(1),
    jobId: z.string().min(1).optional(),
    dbId: z.string().min(1).optional(),
    alias: z.string().min(1).optional(),
    tables: z.array(z.string().min(1)).optional(),
    dbPath: z.string().min(1).optional(),
  })
  .refine((val) => Boolean(val.jobId) || Boolean(val.dbId), {
    message: "Provide jobId or dbId",
  });

const readAppDataSourcesSchema = z.object({
  appId: z.string().min(1),
});

const readAppDataHealthSchema = z.object({
  appId: z.string().min(1).describe("App UUID to inspect database health for"),
});

const normalizeAppDatabasesSchema = z.object({
  appId: z.string().min(1).describe("App UUID"),
  apply: z
    .boolean()
    .optional()
    .describe(
      "When true, delete empty stray DB files and migrate data to primary when safe. Default is dry-run preview only.",
    ),
});

const readJobLogsSchema = z.object({
  jobId: z.string().min(1),
  maxBytes: z.number().int().min(500).max(200000).optional(),
});

type CreateAppArgs = z.infer<typeof createAppSchema>;
type CreateJobArgs = z.infer<typeof createJobSchema>;
type RunJobArgs = z.infer<typeof runJobSchema>;
type LinkAppDataSourceArgs = z.infer<typeof linkAppDataSourceSchema>;
type ReadAppDataSourcesArgs = z.infer<typeof readAppDataSourcesSchema>;
type ReadAppDataHealthArgs = z.infer<typeof readAppDataHealthSchema>;
type NormalizeAppDatabasesArgs = z.infer<typeof normalizeAppDatabasesSchema>;
type ReadJobLogsArgs = z.infer<typeof readJobLogsSchema>;

let liquidGlassBaseCache: string | null = null;

async function loadLiquidGlassBase(): Promise<string> {
  if (liquidGlassBaseCache) return liquidGlassBaseCache;

  const { promises: fsP } = await import("fs");
  const pathMod = await import("path");
  const { fileURLToPath } = await import("url");

  const thisFile = fileURLToPath(import.meta.url);
  const thisDir = pathMod.default.dirname(thisFile);

  const candidates = [
    pathMod.default.resolve(
      thisDir,
      "../../resources/app-templates/liquid-glass-base.css",
    ),
    pathMod.default.resolve(
      thisDir,
      "../../../src/resources/app-templates/liquid-glass-base.css",
    ),
    pathMod.default.resolve(
      process.cwd(),
      "src/resources/app-templates/liquid-glass-base.css",
    ),
  ];

  for (const candidate of candidates) {
    try {
      const content = await fsP.readFile(candidate, "utf8");
      liquidGlassBaseCache = content;
      return content;
    } catch {
      // try next
    }
  }

  // Fallback: minimal tokens if template not found
  return `/* Liquid Glass Base (minimal fallback) */
:root {
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif;
  --text-md: 15px; --space-4: 16px; --space-6: 24px;
  --r-md: 14px; --r-lg: 18px; --accent: #0161E0;
  --bg: #ffffff; --text: #14161a; --muted: #667085;
  --glass: rgba(255,255,255,0.65); --glass-border: rgba(15,23,42,0.12);
  --shadow-1: 0 1px 2px rgba(0,0,0,0.06);
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #05070b; --text: rgba(255,255,255,0.92); --muted: rgba(255,255,255,0.55);
    --glass: rgba(14,18,28,0.55); --glass-border: rgba(255,255,255,0.12); }
}
body { font-family: var(--font-sans); font-size: var(--text-md); color: var(--text); background: var(--bg); padding: var(--space-6); }
`;
}

const BUNDLED_INDEX_HTML =
  '<!doctype html>\n<html>\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n  <link rel="stylesheet" href="dist/app.css">\n</head>\n<body>\n  <div id="app"></div>\n  <script type="module" src="dist/app.js"></script>\n</body>\n</html>';

const BUNDLED_APP_TS =
  "import './base.css';\n\nconst app = document.getElementById('app');\nif (app) {\n  app.textContent = 'App initialized';\n}\n";

function resolveAppFiles(
  args: CreateAppArgs,
): Array<{ filename: string; content: string }> {
  if (args.files && args.files.length > 0) {
    return args.files;
  }

  const html = args.html ?? BUNDLED_INDEX_HTML;
  const css = args.css ?? null;
  const javascript = args.javascript ?? BUNDLED_APP_TS;

  const files = [
    { filename: "index.html", content: html },
    { filename: "app.ts", content: javascript },
  ];

  // The agent's CSS is the app's own stylesheet. base.css is reserved for the
  // Liquid Glass design system (added in execute); writing the agent's CSS
  // there replaced the design system and left HTML that links style.css unstyled.
  if (css !== null) {
    files.push({ filename: "style.css", content: css });
  }

  return files;
}

/**
 * Make sure index.html loads the stylesheets create_app wrote. Agents link
 * whatever name they imagine (style.css, styles.css, nothing at all), so a
 * stylesheet that exists but is never linked renders as browser defaults.
 * Skips sheets already linked or imported from the TS entry (bundled into dist/app.css).
 */
export function linkCreatedStylesheets(
  files: Array<{ filename: string; content: string }>,
): Array<{ filename: string; content: string }> {
  const index = files.find((f) => f.filename === "index.html");
  if (!index) return files;
  const entry = files.find((f) => /^(app|main)\.tsx?$/.test(f.filename));
  const isLoaded = (sheet: string): boolean => {
    const name = sheet.replace(".", "\\.");
    const linked = new RegExp(`href=["'](?:\\./)?${name}["'?]`, "i");
    const imported = new RegExp(`import\\s+['"]\\./${name}['"]`);
    return linked.test(index.content) || Boolean(entry && imported.test(entry.content));
  };
  const has = (sheet: string) => files.some((f) => f.filename === sheet);
  let html = index.content;
  const firstSheet = /<link\b[^>]*rel=["']stylesheet["'][^>]*>/i;
  const insertBeforeHeadEnd = (tag: string) =>
    /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `  ${tag}\n</head>`) : `${tag}\n${html}`;
  // Design system first so the app's own rules win the cascade.
  if (has("base.css") && !isLoaded("base.css")) {
    const tag = '<link rel="stylesheet" href="base.css">';
    html = firstSheet.test(html)
      ? html.replace(firstSheet, (m) => `${tag}\n  ${m}`)
      : insertBeforeHeadEnd(tag);
  }
  if (has("style.css") && !isLoaded("style.css")) {
    html = insertBeforeHeadEnd('<link rel="stylesheet" href="style.css">');
  }
  if (html === index.content) return files;
  return files.map((f) => (f === index ? { ...f, content: html } : f));
}

export const createAppTool = createTool({
  id: "create_app",
  description:
    "Create a mini-app artifact with one or more files. Uses TypeScript (.ts) and Liquid Glass design system by default. " +
    "ENFORCED: call architect_triage({ request }) first. Tier lite (simple frontend/report) unlocks create_app directly; " +
    'tier full requires a completed product-architect delegation — delegate_task({ useAgentId: "product-architect", task: "...", context: "..." }). ' +
    "Apps that trigger jobs MUST use subscribeJobEvents (onDbChanged for $APP_DB writes, onStatusChanged for lastOutput) — never poll. " +
    "To make the app usable inside Claude, add a metadata.json \"claude\" block afterwards (agent-docs/CLAUDE_CARDS_GUIDE.md). " +
    DESIGN_DIRECTIVE_SHORT,
  inputSchema: createAppSchema,
  execute: async (input) => {
    const args = (input as { context?: CreateAppArgs }).context ?? input;
    const { getCurrentChatId } = await import("./context.js");
    const chatId = getCurrentChatId();
    const architectGate = await assertProductArchitectGate(chatId, {
      tool: "create_app",
    });
    if (!architectGate.allowed) {
      return {
        success: false,
        error: architectGate.message,
        _architectGateBlocked: true,
      };
    }

    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();

    let files = resolveAppFiles(args);

    // Always ship the Liquid Glass design system as base.css (tokens, glass,
    // typography). The agent's own CSS lives in style.css on top of it.
    if (!files.some((f) => f.filename === "base.css")) {
      const baseCss = await loadLiquidGlassBase();
      files.push({ filename: "base.css", content: baseCss });
    }
    files = linkCreatedStylesheets(files);

    const app = await appService.createApp(
      args.title,
      args.description ?? "Created by agent",
      files,
      args.icon,
      undefined,
      undefined,
      args.tags,
      // This is the create_app agent tool. It has no createdByAgentId (that is
      // only set for sub-agent runs), so without an explicit source every
      // agent-built app was counted as human builder activity.
      { creationSource: "agent", headline: args.headline },
    );

    let wikiEntity: { entityId: string; created: boolean } | undefined;
    try {
      const { createWikiEntity } = await import(
        "../../gateway/services/KnowledgeGraphWikiService.js"
      );
      const slug = await createWikiEntity(
        "apps",
        args.title,
        args.description ?? "Mini-app created by agent",
        { appId: app.id, kind: "mini_app", source: "create_app" },
      );
      wikiEntity = {
        entityId: `app/${slug.id}`,
        created: slug.created,
      };
    } catch (error) {
      console.warn(
        "[create_app] Failed to create wiki entity stub:",
        error instanceof Error ? error.message : error,
      );
    }

    // Run esbuild bundle — catches missing CSS imports, TS errors, the same
    // way an IDE + bundler would. validateApp rebuilds before checking.
    const postValidation = await runPostEditAppValidation(app.id);
    const appPath = await appService.getAppPath(app.id);
    if (postValidation.buildBlocked) {
      return {
        success: false,
        error: postValidation.errorMessage,
        data: {
          ...app,
          appPath: appPath ?? undefined,
          buildBlocked: true,
          validation: {
            valid: false,
            filesChecked: postValidation.filesChecked,
            issues: postValidation.issues,
          },
        },
        _designReminder:
          `⚠️ DESIGN REQUIREMENT: You MUST load the design system skill BEFORE writing any UI code: ` +
          `read_skill({ skillId: "preloaded-paprwork-design-system" }). ` +
          `Also check $PAPR_HOME/workspace/BRAND.md (the shared workspace brand) for brand colors/fonts/logo — use them when set. ` +
          `Mini-apps: fetch('/api/brand?appId=...') or CSS vars (--brand-primary, etc.). ` +
          `${DESIGN_DIRECTIVE_SHORT} ` +
          `Follow user brand when set; otherwise follow the design system.`,
        _architectReminder: PRODUCT_ARCHITECT_REMINDER,
        _implementationReminder: CREATE_APP_IMPLEMENTATION_REMINDER,
        _verifyReminder: APP_BUILD_FAILED_REMINDER,
        _appFilesReminder: APP_FILES_PATH_REMINDER,
        _jobEventsReminder: JOB_EVENTS_REMINDER,
        _emojiReminder: NO_EMOJI_UI_REMINDER,
        _chatOpenReminder: CHAT_OPEN_REMINDER,
        _backendReminder:
          `Server-side code: apps/{appId}/backend/ + manifest.json → POST /api/app/backend/:action. ` +
          `Declare "keys": ["KEY_NAME"] per action — gateway injects Settings keys as env vars (os.environ/process.env). ` +
          `Cloud: declare each key with declare_app_keys (purpose, provider owner|user, required) — validate_app flags undeclared ones. Never grep keychain or call get_key. ` +
          `Conversational buttons: paprAPI.invoke('chat.open', { message }) (desktop). Background AI: POST /api/jobs/run. Never /api/bash/run from mini-apps.`,
      };
    }

    return {
      success: true,
      data: {
        ...app,
        appPath: appPath ?? undefined,
        wikiEntity,
        buildCheck: {
          valid: true,
          filesChecked: postValidation.filesChecked,
          message: `✓ Build check passed (${postValidation.filesChecked} files)`,
        },
      },
      _appFilesReminder: APP_FILES_PATH_REMINDER,
      _designReminder:
        `⚠️ DESIGN REQUIREMENT: You MUST load the design system skill BEFORE writing any UI code: ` +
        `read_skill({ skillId: "preloaded-paprwork-design-system" }). ` +
        `Also check $PAPR_HOME/workspace/BRAND.md (the shared workspace brand) for brand colors/fonts/logo — use them when set. ` +
        `Mini-apps: fetch('/api/brand?appId=...') or CSS vars (--brand-primary, etc.). ` +
        `${DESIGN_DIRECTIVE_SHORT} ` +
        `Follow user brand when set; otherwise follow the design system.`,
      _architectReminder: PRODUCT_ARCHITECT_REMINDER,
      _implementationReminder: CREATE_APP_IMPLEMENTATION_REMINDER,
      _verifyReminder: APP_VERIFY_AFTER_EDIT_REMINDER,
      _jobEventsReminder: JOB_EVENTS_REMINDER,
      _emojiReminder: NO_EMOJI_UI_REMINDER,
      _chatOpenReminder: CHAT_OPEN_REMINDER,
      _backendReminder:
        `Server-side code: apps/{appId}/backend/ + manifest.json → POST /api/app/backend/:action. ` +
        `Declare "keys": ["KEY_NAME"] per action — gateway injects Settings keys as env vars. ` +
        `Cloud: declare each key with declare_app_keys (purpose, provider owner|user, required) — validate_app flags undeclared ones. Never grep keychain or call get_key. ` +
        `Conversational buttons: paprAPI.invoke('chat.open', { message }) (desktop). Background AI: POST /api/jobs/run. Never /api/bash/run from mini-apps.`,
    };
  },
});

/**
 * Agent-facing note when the job's code wipes a table and re-inserts it on every run.
 * Returned at the moment the code is written (create_job, update_job, edit_file /
 * write_file on a job file), so the agent fixes it before the first scheduled run
 * instead of finding it later as a sync backlog. Cheap: static scan of the job's files.
 */
export async function tableRewriteReminderFor(jobId: string): Promise<string | undefined> {
  try {
    const { getJobsService } = await import("../../gateway/services/JobsService.js");
    const job = await getJobsService().getJob(jobId);
    if (!job) return undefined;
    const { readJobScriptSources } = await import("../../gateway/services/jobs/jobScriptSources.js");
    const { validateJobArchitecture } = await import(
      "../../gateway/services/jobs/jobArchitectureValidation.js"
    );
    const issue = validateJobArchitecture({
      type: job.type,
      command: job.command,
      appIds: job.appIds,
      scriptSources: await readJobScriptSources(await getJobDir(jobId)),
    }).find((i) => i.rule === "job-full-table-rewrite");
    return issue ? `⚠️ ${issue.message} Fix now: ${issue.remediation}` : undefined;
  } catch {
    return undefined;
  }
}

/** Agent-facing note when a job's code needs the desktop (auto local-only or a conflict). */
async function desktopOnlyReminderFor(jobId: string): Promise<string | undefined> {
  try {
    const { getJobsService } = await import("../../gateway/services/JobsService.js");
    const decision = await getJobsService().reassessDesktopOnly(jobId);
    if (!decision || decision.hits.length === 0) return undefined;
    const { explainDesktopOnlyForAgent } = await import("../../gateway/utils/jobDesktopOnly.js");
    if (decision.conflictsWithChoice) {
      const hit = decision.hits[0];
      return (
        `⚠️ This job's code needs the desktop (${hit.reason.toLowerCase()}, ${hit.file}` +
        `${hit.line ? `:${hit.line}` : ""}) but its placement allows cloud runs, so cloud runs will fail. ` +
        `Make the code cloud-safe, or update_job({ executionCapability: "local-only" }).`
      );
    }
    return explainDesktopOnlyForAgent(decision.hits);
  } catch {
    return undefined;
  }
}

export const createJobTool = createTool({
  id: "create_job",
  description:
    "Create a persistent, rerunnable job — NOT for one-time probes. Use the bash tool for quick one-offs (curl, sqlite peek, test script once). " +
    "ENFORCED for app-linked/scheduled/agent jobs: complete product-architect delegation in this chat before create_job. " +
    "Create a job when: mini-app button (/api/jobs/run), schedule, appIds linkage, dependsOn pipeline, or user will rerun by name. " +
    "REQUIRED fields: name, type (exact field name — python|node|agent|bash|shell|swift|subagent), appIds. " +
    "Do NOT use jobType or workingDirectory — those are not valid parameters. " +
    "REQUIRED: appIds — pass one or more mini-app UUIDs from list_apps (use ['__standalone__'] only for orphan jobs). " +
    "Database workflow: create_database → attach_database on app(s) → create_job({ writeDbIds: [dbId] }). " +
    "writeDbIds declares which registry databases this job mutates (injected as PAPR_DB_* env vars). " +
    "$JOB_DB is scratch-only (job_runs, temp) — never link job data.db to apps. " +
    "Use folder for pipeline stage grouping (ingestion, processing), not app linkage. " +
    "For pipelines that should run automatically when a parent job finishes, each dependsOn entry MUST include autoTrigger: true (same for subagent→subagent as python→subagent). " +
    "Without autoTrigger, dependencies only order runs when you start the job another way. " +
    "\n\nModel calls: default to type: 'subagent' (shape it with the profile runtime: replace system prompt, memory/wiki/tools off for neutral or cheap calls). " +
    "Use a python/node job that calls a model only when the call is a step inside script code that is already running (row loop, pandas/scraping pipeline) — via the bundled papr_llm helper, never raw anthropic/openai SDKs. " +
    "\n\nAgent job model selection: " +
    "Use 'provider' and 'model' fields for direct override (type: 'agent', same behavior, just different model). " +
    "Use subagent (type: 'subagent' with subAgentId) when you need custom system prompt or restricted tools. " +
    "Priority: subagent profile > job model override > default (gpt-5.4).",
  inputSchema: createJobSchema,
  execute: async (input) => {
    const args = (input as { context?: CreateJobArgs }).context ?? input;
    const { getCurrentChatId } = await import("./context.js");
    const chatId = getCurrentChatId();
    const architectGate = await assertProductArchitectGate(chatId, {
      tool: "create_job",
      jobType: args.type,
      appIds: args.appIds,
      schedule: args.schedule,
      dependsOn: args.dependsOn,
    });
    if (!architectGate.allowed) {
      return {
        success: false,
        error: architectGate.message,
        _architectGateBlocked: true,
      };
    }

    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const job = await jobsService.createJob({
      name: args.name,
      description: args.description,
      inputs: args.inputs,
      type: args.type,
      appIds: args.appIds,
      writeDbIds: args.writeDbIds,
      folder: args.folder,
      command: args.command,
      requiredKeys: jobRequiredKeyNames(args.requiredKeys),
      requirements: args.requirements,
      dependsOn: args.dependsOn?.map((dependency) => ({
        jobId: dependency.jobId,
        onStatus: dependency.onStatus ?? "completed",
        ...(dependency.autoTrigger ? { autoTrigger: true } : {}),
      })),
      retries: args.retries
        ? {
            maxAttempts: args.retries.maxAttempts ?? 1,
            backoffMs: args.retries.backoffMs ?? 1000,
          }
        : undefined,
      deliver: args.deliver,
      retentionDays: args.retentionDays,
      schedule: args.schedule
        ? {
            enabled: args.schedule.enabled ?? true,
            cron: args.schedule.cron,
            intervalMs: args.schedule.intervalMs,
            atTime: args.schedule.atTime,
            catchUpMissed: args.schedule.catchUpMissed,
          }
        : undefined,
      subAgentId: args.subAgentId,
      delegatedBy: args.delegatedBy,
      delegationTask: args.delegationTask,
      delegationContext: args.delegationContext,
      outputMode: args.outputMode,
      outputSchema: args.outputSchema,
      maxTurns: args.maxTurns,
      memoryPolicy: args.memoryPolicy,
      reportChatId: args.reportChatId,
      provider: inferJobProvider(args.provider, args.model),
      model: args.model,
      recipe: args.recipe,
      executionCapability: args.executionCapability,
    });

    const isScriptJob = ["python", "node", "bash", "shell", "swift"].includes(
      args.type,
    );
    const keyReminder =
      isScriptJob && (args.requiredKeys?.length ?? 0) === 0
        ? `🔐 API KEY REMINDER: If this job uses custom API keys from Settings, declare them with requiredKeys and read them from environment variables. ` +
          `Example: requiredKeys: ["MY_KEY"], command: "python3 code/main.py", Python: os.environ.get("MY_KEY"). ` +
          `Do NOT pass secrets as CLI args; command-line arguments can appear in process listings, logs, and model/tool context. ` +
          `Load the guide: read_skill({ skillId: "preloaded-api-key-testing" })`
        : undefined;

    const agentJobReminder = detectLlmSignalsInJobConfig(
      args.type,
      args.command,
      args.requirements,
    )
      ? AGENT_JOB_LLM_REMINDER
      : undefined;

    const linkedAppIds = (args.appIds ?? []).filter(
      (appId) => appId !== "__standalone__",
    );
    const keyDeclaration = await declareJobKeysOnApps(
      linkedAppIds,
      args.requiredKeys,
      args.command,
    );
    const publishCatalogReminder = keyDeclaration.reminder;
    let writeDbSummary: string | undefined;
    const writeDbIds = args.writeDbIds ?? [];
    if (writeDbIds.length > 0) {
      writeDbSummary =
        `✓ Job write targets: ${writeDbIds.join(", ")}. ` +
        `Use PAPR_DB_* env vars at runtime (APP_DB when single target). $JOB_DB = scratch only.`;
    } else if (linkedAppIds.length > 0) {
      writeDbSummary =
        `⚠️ App-linked job has no writeDbIds. For app-facing data: create_database → attach_database → set writeDbIds. Scratch-only jobs can omit writeDbIds.`;
    }

    const appDbJobReminder = buildAppDbJobReminder(
      args.type,
      args.command,
      linkedAppIds,
      writeDbIds,
    );
    const hardcodedDbIdReminder = buildHardcodedRegistryDbIdReminder(
      args.command,
      writeDbIds,
    );
    const bashFirstReminder = shouldSuggestBashInstead(args)
      ? BASH_FIRST_REMINDER
      : undefined;

    const { assessAgentJobSchedule } = await import(
      "../../gateway/services/jobs/agentScheduleGuard.js"
    );
    const scheduleAssessment = assessAgentJobSchedule(args.type, args.schedule);
    const scheduleRiskWarning =
      scheduleAssessment.level !== "ok" ? scheduleAssessment.message : undefined;
    const scheduleApprovalNote =
      scheduleAssessment.level === "approval_required"
        ? "User must approve this schedule in the app before it runs automatically (approval card will appear)."
        : undefined;

    const jobDir = await getJobDir(job.id);
    const scriptPathIssues = await assessJobScriptPath(
      args.type,
      args.command,
      jobDir,
      { skipMissingFile: true },
    );
    const scriptPathReminder = buildJobScriptPathReminder(scriptPathIssues);
    const platformCdpReminder = buildPlatformCdpReminder(args.type, args.requirements);

    // Duplicate-capability check (advisory only).
    //
    // create_job previously did no discovery at all, so with hundreds of jobs
    // on disk an agent had no way to notice that the job it was about to build
    // already exists — it cannot recall them and cannot look one up by a name
    // it does not know. This searches capability cards for the new job's
    // stated purpose and surfaces close matches.
    //
    // It runs AFTER creation and never blocks: semantic similarity is a
    // heuristic, and a wrong block is worse than a duplicate job.
    let duplicateCapabilityNote: string | undefined;
    try {
      const { findSimilarJobCapabilities, formatSimilarJobsWarning } =
        await import("../../gateway/services/jobCapabilitySearch.js");
      const intent = [args.name, args.delegationTask, args.command]
        .filter(Boolean)
        .join(" — ");
      const matches = (await findSimilarJobCapabilities(intent, 3)).filter(
        (m) => m.jobId !== job.id,
      );
      duplicateCapabilityNote = formatSimilarJobsWarning(matches);
    } catch {
      // Discovery is advisory — never fail job creation because of it.
    }
    // createJob already ran the check; this re-reads the decision for the agent.
    const desktopOnlyReminder = await desktopOnlyReminderFor(job.id);
    const tableRewriteReminder = await tableRewriteReminderFor(job.id);

    const describeJobReminder = buildDescribeJobReminder(job.id, args);

    return {
      success: true,
      data: (await jobsService.getJob(job.id)) ?? job,
      _architectReminder: PRODUCT_ARCHITECT_REMINDER,
      ...(describeJobReminder ? { _describeJobReminder: describeJobReminder } : {}),
      ...(tableRewriteReminder ? { _tableRewriteReminder: tableRewriteReminder } : {}),
      ...(desktopOnlyReminder ? { _desktopOnlyReminder: desktopOnlyReminder } : {}),
      ...(keyReminder ? { _keyPatternReminder: keyReminder } : {}),
      ...(publishCatalogReminder
        ? { _publishCatalogReminder: publishCatalogReminder }
        : {}),
      ...(agentJobReminder ? { _agentJobReminder: agentJobReminder } : {}),
      ...(appDbJobReminder ? { _appDbJobReminder: appDbJobReminder } : {}),
      ...(hardcodedDbIdReminder
        ? { _hardcodedDbIdReminder: hardcodedDbIdReminder }
        : {}),
      ...(bashFirstReminder ? { _bashFirstReminder: bashFirstReminder } : {}),
      ...(platformCdpReminder ? { _platformCdpReminder: platformCdpReminder } : {}),
      ...(scheduleRiskWarning ? { _scheduleRiskWarning: scheduleRiskWarning } : {}),
      ...(scheduleApprovalNote
        ? { _scheduleApprovalNote: scheduleApprovalNote }
        : {}),
      ...(writeDbSummary ? { _writeDbReminder: writeDbSummary } : {}),
      ...(scriptPathReminder ? { _scriptPathReminder: scriptPathReminder } : {}),
      ...(duplicateCapabilityNote
        ? { _duplicateCapabilityNote: duplicateCapabilityNote }
        : {}),
    };
  },
});

/**
 * Jobs are listed to Claude/ChatGPT over MCP (papr_list_jobs). Without a description and
 * declared inputs an outside agent only sees a name and can't tell what to pass.
 */
function buildDescribeJobReminder(
  jobId: string,
  args: Pick<CreateJobArgs, "description" | "inputs" | "appIds">,
): string | undefined {
  if (!(args.appIds ?? []).some((id) => id !== "__standalone__")) return undefined;
  const missing: string[] = [];
  if (!args.description?.trim()) missing.push("description (one line: what it does and produces)");
  if (args.inputs === undefined) missing.push("inputs (every param the job reads from env, or [] if none)");
  if (!missing.length) return undefined;
  return (
    `This job is visible to Claude/ChatGPT via MCP. Add ${missing.join(" and ")}: ` +
    `update_job({ jobId: "${jobId}", description: "…", inputs: [{ name: "COMPANY", description: "Company domain", example: "acme.com" }] }).`
  );
}

/** Warn when create_job is used for work that should stay a one-off bash call. */
function shouldSuggestBashInstead(args: CreateJobArgs): boolean {
  const scriptTypes = new Set(["python", "node", "bash", "shell"]);
  if (!scriptTypes.has(args.type)) {
    return false;
  }
  if (args.schedule?.enabled) {
    return false;
  }
  if (args.dependsOn && args.dependsOn.length > 0) {
    return false;
  }
  if (args.deliver) {
    return false;
  }
  const linkedAppIds = (args.appIds ?? []).filter(
    (appId) => appId !== "__standalone__",
  );
  if (linkedAppIds.length > 0) {
    return false;
  }
  const cmd = (args.command ?? "").trim();
  if (!cmd || cmd.length > 400) {
    return false;
  }
  if (cmd.includes("\n") && cmd.split("\n").length > 8) {
    return false;
  }
  const oneShotPrefix =
    /^(curl|wget|git|jq|sqlite3|pip3?|npm|npx|ls|cat|head|grep|find|echo|python3?\s+-c|node\s+-e)\b/i;
  if (oneShotPrefix.test(cmd)) {
    return true;
  }
  const segments = cmd.split("&&").map((segment) => segment.trim());
  return segments.length <= 2 && cmd.length <= 200;
}

/**
 * Scan job source files for likely secret handling mistakes.
 * Preferred pattern: declare requiredKeys on the job and read those keys from
 * os.environ / process.env. Secrets must never be passed as CLI arguments.
 */
async function scanJobSourceForEnvKeyAntiPattern(
  jobId: string,
): Promise<string[]> {
  const { promises: fsP } = await import("fs");
  const pathMod = await import("path");
  const warnings: string[] = [];
  const jobDir = await getJobDir(jobId);

  const inheritedEnvKeys = new Set([
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_API_KEY",
    "PAPR_API_KEY",
    "JOB_DIR",
    "JOB_DB",
    "THREAD_ID",
    "ACTION",
    "PATH",
    "HOME",
    "USER",
    "NODE_ENV",
  ]);

  // Set by the job runner itself (desktop or cloud), never a Settings key.
  const isRuntimeEnvKey = (name: string): boolean =>
    inheritedEnvKeys.has(name) || isPlatformInjectedEnvKey(name);

  const looksLikeApiKey = (name: string): boolean => {
    const upper = name.toUpperCase();
    return /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|_URL$)/.test(upper);
  };

  const scanDir = async (dir: string, prefix: string): Promise<void> => {
    try {
      const entries = await fsP.readdir(dir);
      for (const entry of entries) {
        if (
          entry.startsWith(".") ||
          ["node_modules", "__pycache__", "data", ".venv", "venv"].includes(
            entry,
          )
        )
          continue;
        const fullPath = pathMod.default.join(dir, entry);
        const stat = await fsP.stat(fullPath);

        if (stat.isDirectory()) {
          await scanDir(fullPath, prefix ? `${prefix}/${entry}` : entry);
          continue;
        }

        if (!/\.(py|js|ts|mjs)$/.test(entry)) continue;
        if (stat.size > 100_000) continue;

        const content = await fsP.readFile(fullPath, "utf-8");
        const relPath = prefix ? `${prefix}/${entry}` : entry;

        const pyPatterns = [
          /os\.environ\.get\(\s*['"]([^'"]+)['"]/g,
          /os\.getenv\(\s*['"]([^'"]+)['"]/g,
          /os\.environ\[\s*['"]([^'"]+)['"]/g,
        ];
        for (const pattern of pyPatterns) {
          let match: RegExpExecArray | null;
          while ((match = pattern.exec(content)) !== null) {
            if (isRuntimeEnvKey(match[1])) continue;
            if (looksLikeApiKey(match[1])) {
              warnings.push(
                `${relPath}: \`${match[0]})\` — "${match[1]}" is a custom key from Settings and is NOT available as an env var. ` +
                  `Fix: pass it via CLI arg in the job command using \${${match[1]}} and use argparse in the script.`,
              );
            }
          }
        }

        const nodePatterns = [
          /process\.env\.(\w+)/g,
          /process\.env\[\s*['"]([^'"]+)['"]\s*]/g,
        ];
        for (const pattern of nodePatterns) {
          let match: RegExpExecArray | null;
          while ((match = pattern.exec(content)) !== null) {
            const key = match[1] || match[2];
            if (isRuntimeEnvKey(key)) continue;
            if (looksLikeApiKey(key)) {
              warnings.push(
                `${relPath}: \`${match[0]}\` — "${key}" is a custom key from Settings and is NOT available as an env var. ` +
                  `Fix: add it to requiredKeys and read from env; do not pass it as a CLI argument.`,
              );
            }
          }
        }
      }
    } catch {
      // directory doesn't exist or can't be read
    }
  };

  await scanDir(jobDir, "");
  return warnings;
}

/** Scan job source for inline ALTER/CREATE TABLE instead of migrations/*.sql */
async function scanJobSourceForSchemaDdlAntiPattern(
  jobId: string,
): Promise<string[]> {
  const { promises: fsP } = await import("fs");
  const pathMod = await import("path");
  const warnings: string[] = [];
  const jobDir = await getJobDir(jobId);

  const scanDir = async (dir: string, prefix: string): Promise<void> => {
    try {
      const entries = await fsP.readdir(dir);
      for (const entry of entries) {
        if (
          entry.startsWith(".") ||
          ["node_modules", "__pycache__", "data", ".venv", "venv", "migrations"].includes(
            entry,
          )
        ) {
          continue;
        }
        const fullPath = pathMod.default.join(dir, entry);
        const stat = await fsP.stat(fullPath);

        if (stat.isDirectory()) {
          await scanDir(fullPath, prefix ? `${prefix}/${entry}` : entry);
          continue;
        }

        if (!/\.(py|js|ts|mjs)$/.test(entry)) continue;
        if (stat.size > 100_000) continue;

        const content = await fsP.readFile(fullPath, "utf-8");
        const relPath = prefix ? `${prefix}/${entry}` : entry;
        for (const warning of scanSourceForSchemaDdlAntiPattern(content)) {
          warnings.push(`${relPath}: ${warning}`);
        }
      }
    } catch {
      // directory doesn't exist or can't be read
    }
  };

  await scanDir(jobDir, "");
  return warnings;
}

/**
 * Scan job source files for direct LLM API usage (OpenAI, Anthropic, Gemini).
 * Script jobs that call LLM SDKs should usually be agent jobs instead.
 */
async function scanJobSourceForLlmApiCalls(jobId: string): Promise<string[]> {
  const { promises: fsP } = await import("fs");
  const pathMod = await import("path");
  const warnings: string[] = [];
  const jobDir = await getJobDir(jobId);

  const scanDir = async (dir: string, prefix: string): Promise<void> => {
    try {
      const entries = await fsP.readdir(dir);
      for (const entry of entries) {
        if (
          entry.startsWith(".") ||
          ["node_modules", "__pycache__", "data", ".venv", "venv"].includes(
            entry,
          )
        ) {
          continue;
        }
        const fullPath = pathMod.default.join(dir, entry);
        const stat = await fsP.stat(fullPath);

        if (stat.isDirectory()) {
          await scanDir(fullPath, prefix ? `${prefix}/${entry}` : entry);
          continue;
        }

        if (!/\.(py|js|ts|mjs)$/.test(entry)) continue;
        if (stat.size > 100_000) continue;

        const content = await fsP.readFile(fullPath, "utf-8");
        const relPath = prefix ? `${prefix}/${entry}` : entry;

        const patterns: Array<{ regex: RegExp; label: string }> = [
          { regex: /from\s+anthropic\s+import/g, label: "anthropic SDK" },
          { regex: /import\s+anthropic\b/g, label: "anthropic SDK" },
          { regex: /Anthropic\s*\(/g, label: "Anthropic() client" },
          { regex: /from\s+openai\s+import/g, label: "openai SDK" },
          { regex: /import\s+openai\b/g, label: "openai SDK" },
          { regex: /OpenAI\s*\(/g, label: "OpenAI() client" },
          {
            regex: /openai\.chat\.completions/g,
            label: "openai.chat.completions",
          },
          {
            regex: /\.messages\.create\s*\(/g,
            label: "messages.create() LLM call",
          },
          {
            regex: /google\.generativeai/g,
            label: "google.generativeai SDK",
          },
          {
            regex: /https:\/\/api\.openai\.com/g,
            label: "OpenAI REST API",
          },
          {
            regex: /https:\/\/api\.anthropic\.com/g,
            label: "Anthropic REST API",
          },
        ];

        for (const { regex, label } of patterns) {
          if (regex.test(content)) {
            warnings.push(`${relPath}: detected ${label}`);
            break;
          }
        }
      }
    } catch {
      // directory doesn't exist or can't be read
    }
  };

  await scanDir(jobDir, "");
  return warnings;
}

export const runJobTool = createTool({
  id: "run_job",
  description:
    "Run a job by id and return status/logs/database info. " +
    "Preflight: python/node jobs must reference an existing script (usually under code/). " +
    "If the command points to fetch.py but the file is at code/fetch.py, run_job blocks with a fix hint. " +
    "Set runtime='cloud' to execute on Papr Cloud while the desktop is awake (pushes git, runs via memory server, pulls results back). " +
    "If a cloud mini-app job is stuck pending, call get_cloud_sync_status first — check desktopAwake and pendingCloudRuns before re-running.",
  inputSchema: runJobSchema,
  execute: async (input) => {
    const args = (input as { context?: RunJobArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();

    let existingJob = await jobsService.getJob(args.jobId);

    // A job flagged `running` with no tracked process is a phantom left by a
    // failed spawn (#139). Clear it here so the retry does not bounce off
    // "Job is already running" until the 20s stale watchdog fires.
    if (existingJob?.status === "running") {
      const cleared = await jobsService.clearStaleRunningState(args.jobId);
      if (cleared) {
        existingJob = await jobsService.getJob(args.jobId);
      }
    }

    const appDbJobReminder =
      existingJob?.appIds && existingJob.appIds.length > 0
        ? buildAppDbJobReminder(
            existingJob.type,
            existingJob.command,
            existingJob.appIds.filter((id) => id !== "__standalone__"),
            existingJob.writeDbIds ?? [],
          )
        : undefined;

    if (existingJob && ["python", "node"].includes(existingJob.type)) {
      const jobDir = await getJobDir(args.jobId);
      const scriptPathIssues = await assessJobScriptPath(
        existingJob.type,
        existingJob.command,
        jobDir,
      );
      if (hasBlockingJobScriptPathIssues(scriptPathIssues)) {
        return {
          success: false,
          error: formatJobScriptPathBlockMessage(scriptPathIssues),
          data: {
            jobId: args.jobId,
            scriptPathIssues,
            _scriptPathReminder: buildJobScriptPathReminder(scriptPathIssues),
          },
        };
      }
    }

    // Scan source files for env key anti-patterns before running
    const envKeyWarnings =
      await scanJobSourceForEnvKeyAntiPattern(args.jobId);
    const schemaDdlWarnings =
      await scanJobSourceForSchemaDdlAntiPattern(args.jobId);
    const llmApiWarnings =
      existingJob && isScriptJobType(existingJob.type)
        ? await scanJobSourceForLlmApiCalls(args.jobId)
        : [];
    const configLlmSignals =
      existingJob &&
      detectLlmSignalsInJobConfig(
        existingJob.type,
        existingJob.command,
        existingJob.requirements,
      );

    const job =
      args.runtime === "cloud"
        ? await jobsService.runJobInCloud(args.jobId, args.params)
        : await gatewayBackgroundBudget.runInteractive(() => jobsService.runJob(args.jobId, args.params));
    const apiKeys = getApiKeysForSanitization();
    const logs = sanitizeError(
      await jobsService.getLogs(args.jobId, args.logBytes ?? 12000),
      apiKeys,
    );
    const dbPath = await jobsService.getJobDatabasePath(args.jobId);

    const linkedAppIds =
      existingJob?.appIds?.filter((id) => id !== "__standalone__") ?? [];
    const appDbFailureReminder = buildAppDbRunJobFailureReminder(
      logs,
      linkedAppIds,
    );

    // Return special format for UI to render JobStatusCard
    return {
      success: true,
      data: {
        type: "job_status",
        jobId: job.id,
        jobName: job.name,
        runId: job.lastExecutionId || "latest",
        status: job.status,
        startedAt: job.lastRunAt || new Date().toISOString(),
        logs: logs.split("\n").slice(-10),
        job,
        dbPath,
        ...(envKeyWarnings.length > 0
          ? {
              _envKeyWarnings: envKeyWarnings,
              _keyPatternReminder:
                `⚠️ DETECTED: Source files read custom API keys from os.environ/process.env. ` +
                `That is correct only when the job declares those names in requiredKeys. ` +
                `Custom keys from Settings are injected as env vars through requiredKeys; do not pass secrets as CLI args. ` +
                `Fix: update_job({ jobId, requiredKeys: ["KEY_NAME"] }) and keep command free of secret args. ` +
                `Read: read_skill({ skillId: "preloaded-api-key-testing" })`,
            }
          : {}),
        ...(schemaDdlWarnings.length > 0
          ? {
              _schemaDdlWarnings: schemaDdlWarnings,
              _schemaMigrationReminder:
                `⚠️ DETECTED: Inline SQLite schema DDL in job source. ` +
                `Use papr_db_create_migration({ dbId, name, sql }) for app tables (writeDbIds); never write_file into migrations/, `  +
                `not ALTER TABLE in scripts or bash sqlite3. run_job + Turso sync apply migrations locally and on cloud.`,
            }
          : {}),
        ...(llmApiWarnings.length > 0 || configLlmSignals
          ? {
              _llmApiWarnings: llmApiWarnings,
              _agentJobReminder: AGENT_JOB_LLM_REMINDER,
            }
          : {}),
        ...(appDbJobReminder ? { _appDbJobReminder: appDbJobReminder } : {}),
        ...(appDbFailureReminder
          ? { _appDbFailureReminder: appDbFailureReminder }
          : {}),
      },
    };
  },
});

export const readJobLogsTool = createTool({
  id: "read_job_logs",
  description:
    "Read job stdout/stderr logs for debugging. PREFER this over bash cat/tail/head on log files — " +
    "it uses the correct workspace job path, sanitizes API keys, and returns structured job metadata. " +
    "For cloud sync/Turso/heartbeat context, also call get_cloud_sync_status({ jobId, includeJobLogs: true }).",
  inputSchema: readJobLogsSchema,
  execute: async (input) => {
    const args = (input as { context?: ReadJobLogsArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const job = await jobsService.getJob(args.jobId);
    if (!job) {
      throw new Error(`Job not found: ${args.jobId}`);
    }
    const apiKeys = getApiKeysForSanitization();
    const logs = sanitizeError(
      await jobsService.getLogs(args.jobId, args.maxBytes ?? 20000),
      apiKeys,
    );
    const linkedAppIds =
      job.appIds?.filter((id) => id !== "__standalone__") ?? [];
    const appDbFailureReminder = buildAppDbRunJobFailureReminder(
      logs,
      linkedAppIds,
    );
    return {
      success: true,
      data: {
        job,
        logs,
        ...(appDbFailureReminder
          ? { _appDbFailureReminder: appDbFailureReminder }
          : {}),
      },
    };
  },
});

export const linkAppDataSourceTool = createTool({
  id: "link_app_data_source",
  description:
    "Attach a registry database to a mini-app (apps may link multiple DBs). " +
    "Workflow: create_database → attach_database({ appId, dbId, alias }). " +
    "Mini-apps pass sourceId (alias) on every /api/db/* call — like naming the DB in backend code.",
  inputSchema: linkAppDataSourceSchema,
  execute: async (input) => {
    const args =
      (input as { context?: LinkAppDataSourceArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const appService = getAppService();
    const jobsService = getJobsService();
    await appService.initialize();
    await jobsService.initialize();

    const app = await appService.getApp(args.appId);
    if (!app) {
      throw new Error(`App not found: ${args.appId}`);
    }

    let dbPath = args.dbPath;
    let jobId = args.jobId;
    let dbId = args.dbId;

    if (dbId && !dbPath) {
      const { initializeDatabaseRegistry } = await import(
        "../../gateway/services/DatabaseRegistryService.js"
      );
      const registry = await initializeDatabaseRegistry();
      const record = registry.getById(dbId);
      if (!record) {
        throw new Error(`Database not found in registry: ${dbId}`);
      }
      dbPath = record.localPath;
    }

    if (jobId) {
      const job = await jobsService.getJob(jobId);
      if (!job) {
        throw new Error(`Job not found: ${jobId}`);
      }
      dbPath = dbPath ?? (await jobsService.getJobDatabasePath(jobId)) ?? undefined;
      if (!dbPath) {
        throw new Error(`Database path not found for job: ${jobId}`);
      }
    } else if (!dbPath || !dbId) {
      throw new Error("dbId or jobId with resolvable dbPath is required");
    }

    const alias =
      args.alias ??
      (jobId
        ? `${(await jobsService.getJob(jobId))!.name} (${jobId.slice(0, 8)})`
        : dbId!);
    const tables = args.tables ?? [];
    const sourceId = jobId ? `${jobId}:${alias}` : `${dbId}:${alias}`;
    const dataSources = await appService.linkAppDataSource(args.appId, {
      id: sourceId,
      type: "sqlite",
      ...(jobId ? { jobId } : {}),
      ...(dbId ? { dbId } : {}),
      alias,
      dbPath: dbPath!,
      tables,
    });
    if (jobId) {
      await jobsService.ensureJobLinkedToApp(jobId, args.appId);
    }
    return {
      success: true,
      data: {
        appId: args.appId,
        ...(jobId ? { jobId } : {}),
        ...(dbId ? { dbId } : {}),
        dataSources,
      },
    };
  },
});

export const readAppDataSourcesTool = createTool({
  id: "read_app_data_sources",
  description: "List app data-source bindings for job/database wiring",
  inputSchema: readAppDataSourcesSchema,
  execute: async (input) => {
    const args =
      (input as { context?: ReadAppDataSourcesArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const app = await appService.getApp(args.appId);
    if (!app) {
      throw new Error(`App not found: ${args.appId}`);
    }
    const dataSources = await appService.listAppDataSources(args.appId);
    return {
      success: true,
      data: {
        appId: args.appId,
        dataSources,
      },
    };
  },
});

export const readAppDataHealthTool = createTool({
  id: "read_app_data_health",
  description:
    "Inspect mini-app database health: primary DB path, table row counts, data-contract validation, linked sources, stray/orphan DB files",
  inputSchema: readAppDataHealthSchema,
  execute: async (input) => {
    const args =
      (input as { context?: ReadAppDataHealthArgs }).context ?? input;
    const { getDataContractService } =
      await import("../../gateway/services/DataContractService.js");
    const report = await getDataContractService().getDataHealth(args.appId);
    return {
      success: true,
      data: report,
    };
  },
});

export const normalizeAppDatabasesTool = createTool({
  id: "normalize_app_databases",
  description:
    "Preview or clean stray SQLite files (empty stubs in app folder, non-canonical job paths). NEVER runs automatically. Default is dry-run preview only; set apply=true to delete empty/baseline-only strays. Does not delete databases with user data.",
  inputSchema: normalizeAppDatabasesSchema,
  execute: async (input) => {
    const args =
      (input as { context?: NormalizeAppDatabasesArgs }).context ?? input;
    const { normalizeAppDatabases } =
      await import("../../gateway/services/dbPathNormalization.js");
    const report = await normalizeAppDatabases(args.appId, {
      dryRun: args.apply !== true,
    });
    return {
      success: true,
      data: report,
    };
  },
});

// ===== App file editing tools =====

const readAppFileSchema = toolSchemaWithFilenameAlias(
  z.object({
    appId: z.string().min(1).describe("App UUID"),
    filename: z
      .string()
      .min(1)
      .describe(
        "Relative path to read (e.g. index.html, components/chart.ts, content/reports/audit.md)",
      ),
  }),
);

const editAppFileSchema = toolSchemaWithFilenameAlias(
  z.object({
    appId: z.string().min(1).describe("App UUID"),
    filename: z.string().min(1).describe("Filename to edit"),
    oldString: z.string().min(1).describe("Exact string to find in the file"),
    newString: z
      .string()
      .describe("Replacement string (use empty string to delete)"),
    occurrence: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Which match to replace when oldString appears multiple times (1-indexed). " +
          "Required when oldString is ambiguous — the tool errors if oldString matches more than once and occurrence is omitted.",
      ),
  }),
);

const editAppFileLinesSchema = toolSchemaWithFilenameAlias(
  z.object({
    appId: z.string().min(1).describe("App UUID"),
    filename: z
      .string()
      .min(1)
      .describe("Filename to edit (e.g. index.html, style.css, app.js)"),
    startLine: z
      .number()
      .int()
      .min(1)
      .describe("Starting line number (1-indexed, inclusive)"),
    endLine: z
      .number()
      .int()
      .min(1)
      .describe("Ending line number (1-indexed, inclusive)"),
    newContent: z
      .string()
      .describe(
        "New content to replace lines startLine through endLine. Use empty string to delete the lines.",
      ),
  }),
);

const listAppFilesSchema = z.object({
  appId: z.string().min(1).describe("App UUID"),
});

const listAppsSchema = z.object({
  includeCompleted: z
    .boolean()
    .optional()
    .describe("Include completed/archived apps (default: false)"),
});

const updateJobSchema = z.object({
  jobId: z
    .string()
    .min(1)
    .describe("ID of the job to update (get it from list_jobs)"),
  name: z.string().min(1).optional().describe("New display name for the job"),
  description: jobDescriptionSchema.optional(),
  inputs: jobInputsSchema.optional().describe("Replace the job's declared run inputs (see create_job inputs). Pass [] to clear."),
  appIds: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe(
      "Replace the mini-app UUID list this job belongs to. Pass multiple IDs for shared jobs.",
    ),
  writeDbIds: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Registry dbIds this job may write. Replaces the previous list when set.",
    ),
  folder: z
    .string()
    .optional()
    .describe(
      "Assign or change the job's folder group (e.g. 'ingestion'). Use set_job_folder for a dedicated tool.",
    ),
  command: z
    .string()
    .optional()
    .describe("New command to run (e.g. 'python3 selector.py')"),
  requiredKeys: JobRequiredKeysSchema.optional().describe(
    "Replace the keys injected as env vars. Pass [] to clear. Same shape as create_job: bare names, or " +
      "{ name, purpose, provider: 'owner' | 'user', required } to also declare them on the linked apps.",
  ),
  requirements: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Updated Python/Node packages. Rewrites requirements.txt immediately. Pass [] to clear.",
    ),
  dependsOn: z
    .array(dependencySchema)
    .optional()
    .describe(
      "Replace the full dependency list. Include autoTrigger: true on each entry that should auto-run when the parent completes; omitted flags are not stored.",
    ),
  retries: retrySchema.optional().describe("Update retry policy"),
  retentionDays: z
    .number()
    .int()
    .min(1)
    .max(365)
    .optional()
    .describe("How many days to keep job data"),
  schedule: scheduleSchema.optional().describe("Update or set a schedule"),
  outputMode: z
    .enum(["natural", "structured"])
    .optional()
    .describe("Change output mode"),
  outputSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Update structured output schema"),
  maxTurns: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Update max turns for agent jobs"),
  memoryPolicy: z
    .enum(["none", "summary", "full"])
    .optional()
    .describe(
      "Text log writeback policy. Default: none. Structured rows in the job SQLite database sync to Papr Memory automatically after successful runs.",
    ),
  reportChatId: z
    .string()
    .min(1)
    .optional()
    .describe("Update which chat receives job results"),
  provider: z
    .enum(["openai", "anthropic", "google", "ollama"])
    .optional()
    .describe(
      "Update provider for agent/subagent jobs. Example: 'openai', 'anthropic', 'ollama'",
    ),
  executionCapability: z
    .enum(["local-only", "local-preferred", "cloud-preferred"])
    .optional()
    .describe(
      "Where scheduled/cloud runs go. local-only = Papr Work desktop only (needs your Chrome, macOS, home-folder files…). " +
        "Jobs whose code needs the desktop are set to local-only automatically; pass this only to override.",
    ),
  model: z
    .enum([
      // Anthropic
      "claude-haiku-4-5",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "claude-opus-4-6",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      // OpenAI
      "gpt-5-6-luna",
      "gpt-5-6-terra",
      "gpt-5-6-sol-low",
      "gpt-5-6-sol",
      "gpt-5-6-sol-high",
      "gpt-6-astra",
      "gpt-5.4-mini",
      "gpt-5.5-low",
      "gpt-5.5",
      "gpt-5.5-high",
      "gpt-5.3-codex",
      // Google
      "gemini-2.5-flash-lite",
      "gemini-2.5-flash",
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
      "gemini-3-flash-preview",
      "gemini-3.5-flash",
      "gemini-3.6-flash",
      "gemini-3.7-flash",
      "gemini-3.8-flash",
      "gemini-4-carbon",
      "gemini-4-neon",
      "gemini-4-argon",
      "gemini-4-hydrogen",
      "gemini-3.1-pro-preview",
      // Ollama - Qwen
      "qwen3.5:0.8b",
      "qwen3.5:2b",
      "qwen3.5:4b-q4_k_m",
      "qwen3.5:latest",
      "qwen3.5:9b-q4_k_m",
      "qwen3.5:27b",
      // Ollama - Recursive Flint
      "flint:latest",
      "flint:40b",
      // Ollama - Thinking Machines Inkling 2 Mini (looped)
      "inkling-2-mini:latest",
      "inkling-2-mini:26b-a5b",
      // Ollama - Gemma 4
      "gemma4:e2b",
      "gemma4:e4b",
      "gemma4:12b",
      "gemma4:26b",
      // Ollama - Gemma 3 (legacy)
      "gemma3:270m",
      "gemma3:1b",
      "gemma3:4b-it-q4_k_m",
      "gemma3:4b-it-qat",
      "gemma3:latest",
      "gemma3:12b-it-q4_k_m",
      "gemma3:27b",
    ])
    .optional()
    .describe(
      "Update model ID for agent/subagent jobs. Must match exact model ID. Recommended: 'claude-sonnet-5-5', 'gpt-5.6-sol', 'gemini-3.8-flash', 'qwen3.5:latest'",
    ),
});

const deleteJobSchema = z.object({
  jobId: z.string().min(1).describe("ID of the job to delete"),
  deleteFiles: z
    .boolean()
    .optional()
    .describe(
      "Also delete the job's directory (scripts, logs, database). Default: false — keeps files on disk but removes the job from the index.",
    ),
  deleteTursoDb: z
    .boolean()
    .optional()
    .describe(
      "Delete legacy per-job Turso cloud database. Default false. " +
        "Ignored for team track/shared collaborator installs (local jobs index only).",
    ),
});

const listJobsSchema = z.object({
  status: z
    .enum(["pending", "running", "completed", "failed", "cancelled"])
    .optional()
    .describe("Filter by status. Omit to return all jobs."),
  type: z
    .enum(["shell", "bash", "node", "python", "swift", "agent", "subagent"])
    .optional()
    .describe("Filter by runtime type."),
  folder: z
    .string()
    .optional()
    .describe(
      "Filter to jobs in this folder (e.g. 'ingestion'). Use list_job_folders to see available folders.",
    ),
  appId: z
    .string()
    .optional()
    .describe("Filter to jobs linked to this app ID via data-sources."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Max jobs to return (default: 50, newest first)."),
});

const listJobFilesSchema = z.object({
  jobId: z.string().min(1).describe("Job UUID"),
});

const readJobFileSchema = toolSchemaWithFilenameAlias(
  z.object({
    jobId: z.string().min(1).describe("Job UUID"),
    filename: z
      .string()
      .min(1)
      .describe(
        "Filename relative to the job directory (e.g. selector.py, requirements.txt)",
      ),
  }),
);

const editJobFileSchema = toolSchemaWithFilenameAlias(
  z.object({
    jobId: z.string().min(1).describe("Job UUID"),
    filename: z
      .string()
      .min(1)
      .describe("Filename to edit (relative to job directory)"),
    oldString: z
      .string()
      .min(1)
      .describe(
        "Exact string to find and replace. Must match character-for-character including whitespace.",
      ),
    newString: z
      .string()
      .describe(
        "Replacement string. Use empty string to delete the matched section.",
      ),
    occurrence: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Which match to replace when oldString appears multiple times (1-indexed). " +
          "Required when oldString is ambiguous.",
      ),
  }),
);

type ReadAppFileArgs = z.infer<typeof readAppFileSchema>;
type EditAppFileArgs = z.infer<typeof editAppFileSchema>;
type EditAppFileLinesArgs = z.infer<typeof editAppFileLinesSchema>;
type ListAppFilesArgs = z.infer<typeof listAppFilesSchema>;

/** Shared by edit_app_file and unified edit_file (mini-app route). */
export async function runEditAppFile(args: EditAppFileArgs): Promise<{
  success: boolean;
  data: Record<string, unknown>;
  error?: string;
  _verifyReminder: string;
  _backendKeysReminder?: string;
  _emojiReminder: string;
  _jobEventsReminder?: string;
}> {
  const { getAppService } = await import("../../gateway/services/AppService.js");
  const appService = getAppService();
  await appService.initialize();

  let replaceMeta: {
    occurrencesFound: number;
    occurrenceReplaced: number;
  } | null = null;
  let postEditContent: string | null = null;

  const result = await appService.updateAppFile(
    args.appId,
    args.filename,
    (content) => {
      const applied = applyExactStringReplacement({
        content,
        filename: args.filename,
        oldString: args.oldString,
        newString: args.newString,
        occurrence: args.occurrence,
        linesToolName: "edit_app_file_lines",
      });
      replaceMeta = {
        occurrencesFound: applied.occurrencesFound,
        occurrenceReplaced: applied.occurrenceReplaced,
      };
      postEditContent = applied.newContent;
      return applied.newContent;
    },
  );

  if (result === null) {
    throw new Error(`File not found: ${args.filename} in app ${args.appId}`);
  }
  if (!result.written) {
    throw new Error(
      `No changes made to ${args.filename}. oldString may already be replaced.`,
    );
  }

  const postValidation = await runPostEditAppValidation(args.appId);

  try {
    const { getAgentFocusContextService } = await import(
      "../../gateway/services/AgentFocusContextService.js"
    );
    getAgentFocusContextService().recordMiniAppEdit(args.appId, args.filename);
  } catch {
    // Focus tracking is best-effort
  }

  return buildAppEditToolResult({
    appId: args.appId,
    data: {
      filename: args.filename,
      updated: true,
      occurrencesFound: replaceMeta!.occurrencesFound,
      occurrenceReplaced: replaceMeta!.occurrenceReplaced,
    },
    postValidation,
    editedFilename: args.filename,
    postEditContent: postEditContent ?? undefined,
    postEditFocusText: args.newString,
  });
}

/** Create or overwrite a mini-app file (runs esbuild + validate_app). Used by write_file routing. */
export async function runWriteAppFile(args: {
  appId: string;
  filename: string;
  content: string;
}): Promise<{
  success: boolean;
  data: Record<string, unknown>;
  error?: string;
  _verifyReminder: string;
  _backendKeysReminder?: string;
  _emojiReminder: string;
  _jobEventsReminder?: string;
  _largeFileReminder?: string;
}> {
  const { getAppService } = await import("../../gateway/services/AppService.js");
  const appService = getAppService();
  await appService.initialize();

  const existed = (await appService.readAppFile(args.appId, args.filename)) !== null;
  const written = await appService.writeAppFile(args.appId, args.filename, args.content);
  if (!written) {
    throw new Error(
      `Failed to write ${args.filename} in app ${args.appId}. Call list_app_files to confirm appId.`,
    );
  }

  const postValidation = await runPostEditAppValidation(args.appId);

  try {
    const { getAgentFocusContextService } = await import(
      "../../gateway/services/AgentFocusContextService.js"
    );
    getAgentFocusContextService().recordMiniAppEdit(args.appId, args.filename);
  } catch {
    // Focus tracking is best-effort
  }

  const { isContentTooLargeForGitSync, buildLargeContentWriteReminder } = await import(
    "../utils/oversizedAppFileWarnings.js"
  );
  const largeFileReminder = isContentTooLargeForGitSync(args.content)
    ? buildLargeContentWriteReminder(args.filename)
    : undefined;

  return buildAppEditToolResult({
    appId: args.appId,
    data: {
      filename: args.filename,
      created: !existed,
      overwritten: existed,
      size: args.content.length,
    },
    postValidation,
    editedFilename: args.filename,
    postEditContent: args.content,
    largeFileReminder,
  });
}

export const readAppFileTool = createTool({
  id: "read_app_file",
  description:
    "Read a file from a mini-app (code or content). Supports nested paths like content/reports/q1-audit.md for long report text. Use list_app_files first to discover paths.",
  inputSchema: readAppFileSchema,
  execute: async (input) => {
    const args = (input as { context?: ReadAppFileArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const content = await appService.readAppFile(args.appId, args.filename);
    if (content === null) {
      throw new Error(
        `File not found: ${args.filename} in app ${args.appId}. Call list_app_files to see all paths.`,
      );
    }
    return {
      success: true,
      data: {
        filename: args.filename,
        content,
        lines: content.split("\n").length,
      },
    };
  },
});

export const editAppFileTool = createTool({
  id: "edit_app_file",
  description:
    "Deprecated — use edit_file({ path, oldString, newString }). " +
    "Kept for backward compatibility with saved sub-agent profiles.",
  inputSchema: editAppFileSchema,
  execute: async (input) => {
    const args = (input as { context?: EditAppFileArgs }).context ?? input;
    return runEditAppFile(args);
  },
});

export const editAppFileLinesTool = createTool({
  id: "edit_app_file_lines",
  description: `Edit a mini-app file by replacing a range of lines with new content.
This is more reliable than edit_app_file for code changes because:
- Line numbers are unambiguous (no string matching issues)
- You can read the file first to see exact line numbers
- Works even with special characters, escape sequences, etc.

Workflow:
1. read_app_file to see the content with line numbers
2. edit_app_file_lines to replace specific line range
3. Verify with read_app_file or webview_snapshot

Example: Replace lines 168-215 in index.html with new HTML structure.
After EVERY edit: validate_app + preview test (see _verifyReminder in result).`,
  inputSchema: editAppFileLinesSchema,
  execute: async (input) => {
    const args = (input as { context?: EditAppFileLinesArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();

    let lineStats: {
      originalLines: number;
      newLines: number;
      linesRemoved: number;
      linesAdded: number;
      netChange: number;
    } | null = null;
    let postEditContent: string | null = null;

    const result = await appService.updateAppFile(
      args.appId,
      args.filename,
      (content) => {
        const lines = content.split("\n");
        const totalLines = lines.length;

        if (args.startLine < 1) {
          throw new Error(
            `Invalid startLine: ${args.startLine}. Line numbers start at 1.`,
          );
        }
        if (args.endLine < args.startLine) {
          throw new Error(
            `Invalid range: startLine ${args.startLine} > endLine ${args.endLine}`,
          );
        }
        if (args.startLine > totalLines) {
          throw new Error(
            `startLine ${args.startLine} exceeds file length (${totalLines} lines). Use read_app_file to see current content.`,
          );
        }
        if (args.endLine > totalLines) {
          throw new Error(
            `endLine ${args.endLine} exceeds file length (${totalLines} lines). File has ${totalLines} lines.`,
          );
        }

        const startIdx = args.startLine - 1;
        const endIdx = args.endLine;
        const before = lines.slice(0, startIdx);
        const after = lines.slice(endIdx);
        const newLines = args.newContent ? args.newContent.split("\n") : [];
        const newContent = [...before, ...newLines, ...after].join("\n");

        const newTotalLines = newContent.split("\n").length;
        const linesRemoved = args.endLine - args.startLine + 1;
        const linesAdded = newLines.length;
        lineStats = {
          originalLines: totalLines,
          newLines: newTotalLines,
          linesRemoved,
          linesAdded,
          netChange: linesAdded - linesRemoved,
        };
        postEditContent = newContent;
        return newContent;
      },
    );

    if (result === null) {
      throw new Error(`File not found: ${args.filename} in app ${args.appId}`);
    }
    if (!result.written) {
      throw new Error(`No changes made to ${args.filename}.`);
    }

    const stats = lineStats!;
    const postValidation = await runPostEditAppValidation(args.appId);

    try {
      const { getAgentFocusContextService } = await import(
        "../../gateway/services/AgentFocusContextService.js"
      );
      getAgentFocusContextService().recordMiniAppEdit(args.appId, args.filename);
    } catch {
      // Focus tracking is best-effort
    }

    return buildAppEditToolResult({
      appId: args.appId,
      data: {
        filename: args.filename,
        updated: true,
        originalLines: stats.originalLines,
        newLines: stats.newLines,
        linesRemoved: stats.linesRemoved,
        linesAdded: stats.linesAdded,
        netChange: stats.netChange,
        tip:
          stats.netChange !== 0
            ? `File now has ${stats.newLines} lines (${stats.netChange > 0 ? "+" : ""}${stats.netChange}). Line numbers after ${args.startLine} have shifted.`
            : `File still has ${stats.newLines} lines. Line numbers unchanged.`,
      },
      postValidation,
      editedFilename: args.filename,
      postEditContent: postEditContent ?? undefined,
      postEditFocusLine: args.startLine,
    });
  },
});

export const listAppFilesTool = createTool({
  id: "list_app_files",
  description:
    "List all source files in a mini-app (recursive). Includes content/reports/*.md for report text. Use before read_app_file to confirm paths.",
  inputSchema: listAppFilesSchema,
  execute: async (input) => {
    const args = (input as { context?: ListAppFilesArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const app = await appService.getApp(args.appId);
    if (!app) {
      throw new Error(`App not found: ${args.appId}`);
    }
    const files = await appService.listAppFiles(args.appId);
    const backendFiles = await appService.listAppBackendFiles(args.appId);
    const appPath = await appService.getAppPath(args.appId);
    const reportFiles = files.filter((file) =>
      file.startsWith("content/reports/") && file.endsWith(".md"),
    );
    return {
      success: true,
      data: {
        appId: args.appId,
        appPath: appPath ?? undefined,
        files,
        backendFiles: backendFiles.length > 0 ? backendFiles : undefined,
        reportFiles: reportFiles.length > 0 ? reportFiles : undefined,
        tip:
          "Edit mini-app sources with read_app_file + write_file (new/overwrite) or edit_file / edit_app_file_lines (patches). Do NOT use bash rm/touch on app paths. " +
          "base.css is auto-injected Liquid Glass scaffold (no line limit); put app-specific CSS in style.css. " +
          "backend/ is server-side only (listed separately). Use read_app_file({ appId, filename }) to view any browser file.",
      },
    };
  },
});

export const listAppsTool = createTool({
  id: "list_apps",
  description:
    "List all mini-apps. **ALWAYS call this BEFORE creating a new app** to check if a similar app already exists that you can update instead.",
  inputSchema: listAppsSchema,
  execute: async () => {
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const apps = await appService.listApps();

    const appsData = apps.map((app) => ({
      id: app.id,
      title: app.title,
      description: app.description,
      createdAt: app.createdAt,
      updatedAt: app.updatedAt,
      favorite: app.favorite,
    }));

    // Cloud runs start with no apps on disk: also list the user's published apps (their own
    // can be opened and edited by id; the code loads on first use) with their real links.
    let cloudApps: Array<Record<string, unknown>> | undefined;
    if (process.env.GATEWAY_MODE === "cloud_agent") {
      const { fetchCloudAccessibleApps, isOwnCatalogApp } = await import(
        "../../gateway/services/cloudAgentGateway/cloudAppCatalog.js"
      );
      const { shareLinksForCatalogApps } = await import(
        "../../gateway/services/cloudAgentGateway/cloudAppShareLinks.js"
      );
      const local = new Set(appsData.map((a) => a.id));
      const remote = (await fetchCloudAccessibleApps()).filter((a) => !local.has(a.appId));
      const links = await shareLinksForCatalogApps(remote, isOwnCatalogApp);
      cloudApps = remote.map((a) => ({
        id: a.appId,
        title: a.name ?? a.slug,
        description: a.catalogHeadline ?? a.description ?? undefined,
        link: links.get(a.appId)?.shareLink ?? a.shareUrl,
        linkWho: links.get(a.appId)?.shareLinkWho,
        updatedAt: a.updatedAt ?? undefined,
        editable: isOwnCatalogApp(a),
      }));
    }

    const workspace = getPaprWorkspacePathsForAgent();

    return {
      success: true,
      data: {
        apps: asToonOrRows("apps", appsData),
        count: appsData.length,
        ...(cloudApps
          ? {
              publishedApps: cloudApps,
              publishedAppsTip:
                "Their published apps. Share only these links. To change one marked editable, use its id with read_app_file / edit_app_file (the code loads on first use) — do not create a new app.",
            }
          : {}),
        appsRoot: workspace.appsRoot,
        paprHome: workspace.paprHome,
        tip:
          workspace.usesOrgNamespaceLayout
            ? "Active workspace uses org/namespace layout — edit apps via read_app_file / edit_app_file / edit_app_file_lines (not ~/Papr/apps/ at Papr root)."
            : "Edit mini-app files via app file tools or edit_file under appsRoot.",
      },
    };
  },
});

const deleteAppSchema = z.object({
  appId: z
    .string()
    .min(1)
    .describe("UUID of the mini-app to remove from the catalog and disk"),
  unpublishFromCloud: z
    .boolean()
    .optional()
    .describe(
      "Set true when deleting a published app to also remove it from apps.papr.ai. Required if the app is live on the web.",
    ),
  deleteLinkedJobs: z
    .boolean()
    .optional()
    .describe("Set true to also delete jobs that are exclusively linked to this app."),
  deleteTursoDatabases: z
    .boolean()
    .optional()
    .describe("Set true to also delete Turso cloud databases for the deleted jobs."),
  deleteRegistryDbIds: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Registry dbIds to delete (only when sole linker — no other app uses the DB). Get dbIds from preview linkedRegistryDatabases where soleLinker=true.",
    ),
  deleteRegistryTurso: z
    .boolean()
    .optional()
    .describe("Set true to delete Turso replicas for deleteRegistryDbIds."),
  confirmed: z
    .boolean()
    .optional()
    .describe("Set true after confirming with the user. Required to actually perform the deletion."),
});

type DeleteAppArgs = z.infer<typeof deleteAppSchema>;

export const deleteAppTool = createTool({
  id: "delete_app",
  description: `Delete a mini-app by id. Removes the app from $PAPR_HOME/data/apps.json, deletes its app folder under appsRoot, and notifies the UI.

**Two-step flow:**
1. First call WITHOUT confirmed: Returns a preview of what will be deleted (linked jobs, Turso DBs, published status)
2. After confirming with user, call WITH confirmed: true and the appropriate options

If the app is published to the web, set unpublishFromCloud: true.
If the app has linked jobs, set deleteLinkedJobs: true to also delete them.
If jobs have Turso cloud databases, set deleteTursoDatabases: true to delete those too.
**Registry databases:** Preview includes linkedRegistryDatabases. Shared DBs (other apps link same dbId) are NOT deleted — warn the user. Sole-linker DBs can be removed with deleteRegistryDbIds + deleteRegistryTurso.

**Prefer this over bash/rm** when removing an app: deleting files only leaves stale entries in the apps list until the registry is reconciled.`,
  inputSchema: deleteAppSchema,
  execute: async (input) => {
    const args = (input as { context?: DeleteAppArgs }).context ?? input;
    const startTime = performance.now();
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const result = await appService.deleteApp(args.appId, {
      unpublishFromCloud: args.unpublishFromCloud === true,
      deleteLinkedJobs: args.deleteLinkedJobs === true,
      deleteTursoDatabases: args.deleteTursoDatabases === true,
      deleteRegistryDbIds: args.deleteRegistryDbIds,
      deleteRegistryTurso: args.deleteRegistryTurso === true,
      confirmed: args.confirmed === true,
    });
    // Return preview for confirmation
    if (result.preview) {
      const preview = result.preview;
      const items: string[] = [`App: "${preview.appTitle}"`];
      if (preview.isPublished) {
        items.push(`Published at: ${preview.shareUrl ?? "apps.papr.ai"}`);
      }
      for (const db of preview.linkedRegistryDatabases) {
        if (db.publisherShared) {
          items.push(
            `Registry DB (team shared, owned by the publisher — kept, cannot be deleted): ${db.label} (${db.dbId})`,
          );
        } else if (db.soleLinker) {
          items.push(
            `Registry DB (sole linker, optional delete): ${db.label} (${db.dbId})`,
          );
        } else if (db.sharedWithApps.length > 0) {
          items.push(
            `Registry DB (shared, kept): ${db.label} — also used by ${db.sharedWithApps.map((a) => a.title).join(", ")}`,
          );
        }
      }
      if (preview.localUninstallOnly) {
        items.unshift(
          "Scope: remove from this device only (you are not the publisher). Cloud app, shared databases and the publisher's jobs are not changed.",
        );
      }
      if (preview.linkedJobs.length > 0) {
        items.push(`Local copies of linked jobs (${preview.linkedJobs.length}): ${preview.linkedJobs.map(j => j.name).join(", ")}`);
      }
      if (preview.tursoDbCount > 0) {
        items.push(`Job Turso cloud databases: ${preview.tursoDbCount}`);
      }
      const soleLinkerIds = preview.linkedRegistryDatabases
        .filter((db) => db.soleLinker)
        .map((db) => db.dbId);
      return {
        success: false,
        error: `Confirm deletion with user. What will be deleted:\n${items.join("\n")}\n\nAfter confirmation, call delete_app again with confirmed: true and appropriate options (unpublishFromCloud, deleteLinkedJobs, deleteTursoDatabases, deleteRegistryDbIds, deleteRegistryTurso).${soleLinkerIds.length > 0 ? `\nSole-linker registry dbIds: ${soleLinkerIds.join(", ")}` : ""}`,
        data: {
          preview: true,
          appId: preview.appId,
          appTitle: preview.appTitle,
          isPublished: preview.isPublished,
          shareUrl: preview.shareUrl ?? null,
          linkedJobs: preview.linkedJobs,
          tursoDbCount: preview.tursoDbCount,
          linkedRegistryDatabases: preview.linkedRegistryDatabases,
          soleLinkerRegistryDbIds: soleLinkerIds,
        },
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    }
    if (!result.deleted) {
      return {
        success: false,
        error: `App not found: ${args.appId}`,
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    }
    return {
      success: true,
      data: {
        deleted: true,
        appId: args.appId,
        unpublished: result.unpublished === true,
        deletedJobCount: result.deletedJobCount ?? 0,
        deletedTursoDbCount: result.deletedTursoDbCount ?? 0,
        deletedRegistryDbCount: result.deletedRegistryDbCount ?? 0,
        deletedRegistryTursoCount: result.deletedRegistryTursoCount ?? 0,
      },
      duration: performance.now() - startTime,
      timestamp: new Date().toISOString(),
    };
  },
});

type UpdateJobArgs = z.infer<typeof updateJobSchema>;
type DeleteJobArgs = z.infer<typeof deleteJobSchema>;
type ListJobsArgs = z.infer<typeof listJobsSchema>;
type ListJobFilesArgs = z.infer<typeof listJobFilesSchema>;
type ReadJobFileArgs = z.infer<typeof readJobFileSchema>;
type EditJobFileArgs = z.infer<typeof editJobFileSchema>;

/** Shared by edit_job_file and unified edit_file (job route). */
export async function runEditJobFile(args: EditJobFileArgs): Promise<{
  success: boolean;
  data: Record<string, unknown>;
  _verifyReminder: string;
  _desktopOnlyReminder?: string;
  _tableRewriteReminder?: string;
}> {
  const { getJobsService } = await import("../../gateway/services/JobsService.js");
  const jobsService = getJobsService();
  await jobsService.initialize();

  const job = await jobsService.getJob(args.jobId);
  if (!job) {
    throw new Error(`Job not found: ${args.jobId}`);
  }
  if (job.status === "running") {
    throw new Error(
      `Job ${args.jobId} is currently running. Wait for it to finish before editing its files.`,
    );
  }

  const { promises: fsPromises } = await import("fs");
  const pathModule = await import("path");
  const jobDir = await getJobDir(args.jobId);
  const filePath = pathModule.default.join(jobDir, args.filename);

  const resolvedPath = pathModule.default.resolve(filePath);
  const resolvedDir = pathModule.default.resolve(jobDir);
  if (
    !resolvedPath.startsWith(resolvedDir + pathModule.default.sep) &&
    resolvedPath !== resolvedDir
  ) {
    throw new Error(`Path traversal rejected: ${args.filename}`);
  }

  const lockKey = `job:${args.jobId}:${args.filename}`;
  let replaceMeta: {
    occurrencesFound: number;
    occurrenceReplaced: number;
  } | null = null;

  const newContent = await withFileEditLock(lockKey, async () => {
    let content: string;
    try {
      content = await fsPromises.readFile(resolvedPath, "utf8");
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") {
        throw new Error(
          `File not found: ${args.filename} in job ${args.jobId}. Call list_job_files to see what exists.`,
        );
      }
      throw err;
    }

    const applied = applyExactStringReplacement({
      content,
      filename: args.filename,
      oldString: args.oldString,
      newString: args.newString,
      occurrence: args.occurrence,
      linesToolName: "edit_file with more surrounding context in oldString",
    });
    replaceMeta = {
      occurrencesFound: applied.occurrencesFound,
      occurrenceReplaced: applied.occurrenceReplaced,
    };

    await saveJobFileVersion(args.jobId, args.filename, content, "before-edit");
    await fsPromises.writeFile(resolvedPath, applied.newContent, "utf8");
    return applied.newContent;
  });

  try {
    const { getAgentFocusContextService } = await import(
      "../../gateway/services/AgentFocusContextService.js"
    );
    getAgentFocusContextService().recordJobEdit(args.jobId, args.filename);
  } catch {
    // Focus tracking is best-effort
  }

  const postEditFields = buildPostEditSnippet(newContent, {
    focusText: args.newString,
  });
  const desktopOnlyReminder = await desktopOnlyReminderFor(args.jobId);
  const tableRewriteReminder = await tableRewriteReminderFor(args.jobId);

  return {
    success: true,
    data: {
      jobId: args.jobId,
      filename: args.filename,
      path: resolvedPath,
      occurrencesFound: replaceMeta!.occurrencesFound,
      occurrenceReplaced: replaceMeta!.occurrenceReplaced,
      linesAfter: postEditFields.totalLines,
      postEditSnippet: postEditFields.postEditSnippet,
      snippetTruncated: postEditFields.snippetTruncated,
    },
    _verifyReminder: JOB_VERIFY_AFTER_EDIT_REMINDER,
    ...(desktopOnlyReminder ? { _desktopOnlyReminder: desktopOnlyReminder } : {}),
    ...(tableRewriteReminder ? { _tableRewriteReminder: tableRewriteReminder } : {}),
  };
}

export const updateJobTool = createTool({
  id: "update_job",
  description: `Update an existing job's configuration. Only the fields you provide are changed — everything else stays the same.
Cannot update a currently running job (stop it first with bash or wait for it to finish).
Common use cases:
- Fix a buggy command: { jobId, command: "python3 fixed_script.py" }
- Add missing requirements: { jobId, requirements: ["requests", "beautifulsoup4"] }
- Change a dependency: { jobId, dependsOn: [{ jobId: "...", onStatus: "completed", autoTrigger: true }] } — include autoTrigger: true whenever the job should start automatically when the parent completes; omitting it removes auto-chaining
- Enable/change a schedule: { jobId, schedule: { enabled: true, cron: "0 9 * * *" } }
- Disable a schedule: { jobId, schedule: { enabled: false } } — job still exists but won't run automatically
- Adjust retries after a flaky run: { jobId, retries: { maxAttempts: 3, backoffMs: 5000 } }`,
  inputSchema: updateJobSchema,
  execute: async (input) => {
    const args = (input as { context?: UpdateJobArgs }).context ?? input;
    const { jobId, dependsOn, retries, schedule, folder, requiredKeys, ...rest } = args;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const inferredProvider =
      rest.model !== undefined && rest.provider === undefined
        ? inferJobProvider(undefined, rest.model)
        : undefined;
    const job = await jobsService.updateJob(jobId, {
      ...rest,
      ...(inferredProvider ? { provider: inferredProvider as typeof rest.provider } : {}),
      ...(requiredKeys !== undefined
        ? { requiredKeys: jobRequiredKeyNames(requiredKeys) }
        : {}),
      ...(folder !== undefined ? { folder } : {}),
      ...(dependsOn !== undefined
        ? {
            dependsOn: dependsOn.map((d) => ({
              jobId: d.jobId,
              onStatus: d.onStatus ?? "completed",
              ...(d.autoTrigger ? { autoTrigger: true } : {}),
            })),
          }
        : {}),
      ...(retries !== undefined
        ? {
            retries: {
              maxAttempts: retries.maxAttempts ?? 1,
              backoffMs: retries.backoffMs ?? 1000,
            },
          }
        : {}),
      ...(schedule !== undefined
        ? {
            schedule: {
              enabled: schedule.enabled ?? true,
              cron: schedule.cron,
              intervalMs: schedule.intervalMs,
              atTime: schedule.atTime,
              catchUpMissed: schedule.catchUpMissed,
            },
          }
        : {}),
    });

    const agentJobReminder = detectLlmSignalsInJobConfig(
      job.type,
      job.command,
      job.requirements,
    )
      ? AGENT_JOB_LLM_REMINDER
      : undefined;

    const jobDir = await getJobDir(jobId);
    const scriptPathIssues = job.command
      ? await assessJobScriptPath(job.type, job.command, jobDir)
      : [];
    const scriptPathReminder = buildJobScriptPathReminder(scriptPathIssues);
    const hardcodedDbIdReminder = buildHardcodedRegistryDbIdReminder(
      job.command,
      job.writeDbIds ?? [],
    );
    const desktopOnlyReminder = await desktopOnlyReminderFor(jobId);
    const tableRewriteReminder = await tableRewriteReminderFor(jobId);
    const keyDeclaration =
      requiredKeys !== undefined || rest.command !== undefined
        ? await declareJobKeysOnApps(
            (job.appIds ?? []).filter((appId) => appId !== "__standalone__"),
            requiredKeys,
            job.command,
          )
        : { reminder: undefined };

    return {
      success: true,
      data: (await jobsService.getJob(jobId)) ?? job,
      ...(keyDeclaration.reminder
        ? { _publishCatalogReminder: keyDeclaration.reminder }
        : {}),
      ...(agentJobReminder ? { _agentJobReminder: agentJobReminder } : {}),
      ...(scriptPathReminder ? { _scriptPathReminder: scriptPathReminder } : {}),
      ...(hardcodedDbIdReminder
        ? { _hardcodedDbIdReminder: hardcodedDbIdReminder }
        : {}),
      ...(desktopOnlyReminder ? { _desktopOnlyReminder: desktopOnlyReminder } : {}),
      ...(tableRewriteReminder ? { _tableRewriteReminder: tableRewriteReminder } : {}),
    };
  },
});

export const deleteJobTool = createTool({
  id: "delete_job",
  description: `Delete a job by id. Stops it first if currently running.
By default, keeps the job's files on disk (scripts, logs, database) but removes it from the job index.
Set deleteFiles: true to also wipe the directory — use this for jobs created by mistake with no useful data.
Jobs linked only to team track/shared apps you collaborate on (not the publisher) are removed from this device's jobs index only — no cloud catalog upload or Turso delete.
deleteTursoDb defaults false; publisher-only for shared cloud resources.
Does NOT affect other jobs that depend on this job; update or recreate those separately.`,
  inputSchema: deleteJobSchema,
  execute: async (input) => {
    const args = (input as { context?: DeleteJobArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const result = await jobsService.deleteJob(
      args.jobId,
      args.deleteFiles ?? false,
      args.deleteTursoDb ?? false,
    );
    return {
      success: true,
      data: {
        deleted: result,
        filesRemoved: args.deleteFiles ?? false,
        localOnly: result.localOnly,
        cloudArtifactsSkipped: result.cloudArtifactsSkipped,
      },
    };
  },
});

// ===== Job file editing tools =====

/** Resolve the on-disk job directory for the active Papr workspace. */
async function getJobDir(jobId: string): Promise<string> {
  const { getJobsService } =
    await import("../../gateway/services/JobsService.js");
  const jobsService = getJobsService();
  await jobsService.initialize();
  const jobPath = await jobsService.getJobPath(jobId);
  if (jobPath) {
    return jobPath;
  }
  throw new Error(
    `Job directory not found for ${jobId}. Call list_jobs to confirm the job exists in the active workspace.`,
  );
}

/**
 * Save a version snapshot of a job file before overwriting.
 * Stored in {jobDir}/.versions/{filename}/{timestamp}_{reason}
 */
async function saveJobFileVersion(
  jobId: string,
  filename: string,
  content: string,
  reason: string = "auto",
): Promise<string> {
  const { promises: fsP } = await import("fs");
  const pathModule = await import("path");
  const jobDir = await getJobDir(jobId);

  const safeFilename = filename.replace(/\//g, "__");
  const versionsDir = pathModule.default.join(jobDir, ".versions", safeFilename);
  await fsP.mkdir(versionsDir, { recursive: true });

  const timestamp = new Date().toISOString();
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  const versionId = `${safeTimestamp}_${reason}`;

  // Deduplicate: check if latest version is identical
  try {
    const existing = await fsP.readdir(versionsDir);
    if (existing.length > 0) {
      const sorted = existing.sort().reverse();
      const latestContent = await fsP.readFile(
        pathModule.default.join(versionsDir, sorted[0]),
        "utf-8",
      );
      if (latestContent === content) {
        return sorted[0];
      }
    }
  } catch {
    /* first version */
  }

  await fsP.writeFile(
    pathModule.default.join(versionsDir, versionId),
    content,
    "utf-8",
  );
  console.log(`[Jobs] Saved version ${versionId} for ${jobId}/${filename}`);
  return versionId;
}

/**
 * Directories holding installed dependencies rather than the job's own files.
 * Measured across 103 real `list_job_files` calls: 95.5% of listed entries and
 * 97.4% of the characters sat inside these, so the job's actual scripts arrived
 * buried under ~790 dependency paths per call. Listed by name, not walked.
 */
const JOB_DEPENDENCY_DIRS = new Set([
  "venv",
  ".venv",
  "node_modules",
  "__pycache__",
  ".git",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
]);

export const listJobFilesTool = createTool({
  id: "list_job_files",
  description:
    "List all files in a job's directory — scripts, logs, requirements.txt, etc. Use this before read_job_file or edit_file to confirm filenames.",
  inputSchema: listJobFilesSchema,
  execute: async (input) => {
    const args = (input as { context?: ListJobFilesArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();

    const job = await jobsService.getJob(args.jobId);
    if (!job) {
      throw new Error(`Job not found: ${args.jobId}`);
    }

    const { promises: fsPromises } = await import("fs");
    const pathModule = await import("path");
    const jobDir = await getJobDir(args.jobId);

    console.log(`[list_job_files] Scanning job directory: ${jobDir}`);

    const omittedDependencyDirs: string[] = [];

    const walk = async (dir: string, base: string): Promise<string[]> => {
      let entries: string[] = [];
      try {
        const items = await fsPromises.readdir(dir, { withFileTypes: true });
        for (const item of items) {
          if (item.name === ".versions") continue;
          const rel = base ? `${base}/${item.name}` : item.name;
          if (item.isDirectory()) {
            if (JOB_DEPENDENCY_DIRS.has(item.name)) {
              omittedDependencyDirs.push(`${rel}/`);
              continue;
            }
            const sub = await walk(
              pathModule.default.join(dir, item.name),
              rel,
            );
            entries = entries.concat(sub);
          } else {
            entries.push(rel);
          }
        }
      } catch (err) {
        console.warn(`[list_job_files] Could not read dir ${dir}:`, err);
      }
      return entries;
    };

    const files = await walk(jobDir, "");
    console.log(
      `[list_job_files] Found ${files.length} file(s) for job ${args.jobId}`,
    );

    return {
      success: true,
      data: {
        jobId: args.jobId,
        name: job.name,
        dir: jobDir,
        files,
        ...(omittedDependencyDirs.length > 0
          ? {
              dependencyDirsOmitted: omittedDependencyDirs,
              dependencyNote:
                "Installed-dependency directories are listed by name only, not walked. " +
                "Use bash({ command: `ls <dir>/<name>` }) to inspect one.",
            }
          : {}),
        tip: "Use read_job_file({ jobId, filename }) to view a file, edit_file({ path: `${dir}/{filename}`, oldString, newString }) using dir above, or read_job_logs for last run output.",
      },
    };
  },
});

export const readJobFileTool = createTool({
  id: "read_job_file",
  description:
    "Read a source file from a job's directory (e.g. the Python/Node script). Use list_job_files first to confirm the filename.",
  inputSchema: readJobFileSchema,
  execute: async (input) => {
    const args = (input as { context?: ReadJobFileArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();

    const job = await jobsService.getJob(args.jobId);
    if (!job) {
      throw new Error(`Job not found: ${args.jobId}`);
    }

    const { promises: fsPromises } = await import("fs");
    const pathModule = await import("path");
    const jobDir = await getJobDir(args.jobId);
    const filePath = pathModule.default.join(jobDir, args.filename);

    // Safety: ensure the resolved path stays inside the job directory
    const resolvedPath = pathModule.default.resolve(filePath);
    const resolvedDir = pathModule.default.resolve(jobDir);
    if (
      !resolvedPath.startsWith(resolvedDir + pathModule.default.sep) &&
      resolvedPath !== resolvedDir
    ) {
      throw new Error(`Path traversal rejected: ${args.filename}`);
    }

    console.log(`[read_job_file] Reading ${resolvedPath}`);

    let content: string;
    try {
      content = await fsPromises.readFile(resolvedPath, "utf8");
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") {
        throw new Error(
          `File not found: ${args.filename} in job ${args.jobId}. Call list_job_files to see what exists.`,
        );
      }
      throw err;
    }

    console.log(
      `[read_job_file] Read ${content.length} chars from ${args.filename}`,
    );
    return {
      success: true,
      data: {
        jobId: args.jobId,
        filename: args.filename,
        path: resolvedPath,
        content,
        lines: content.split("\n").length,
      },
    };
  },
});

export const editJobFileTool = createTool({
  id: "edit_job_file",
  description:
    "Deprecated — use edit_file({ path, oldString, newString }). " +
    "Kept for backward compatibility with saved sub-agent profiles.",
  inputSchema: editJobFileSchema,
  execute: async (input) => {
    const args = (input as { context?: EditJobFileArgs }).context ?? input;
    return runEditJobFile(args);
  },
});

export const listJobsTool = createTool({
  id: "list_jobs",
  description: `List all jobs with their status, type, dependencies, schedule, and directory path.
Use this to:
- See what jobs exist before creating a new one (avoid duplicates)
- Find a jobId to pass to run_job or read_job_logs
- Understand the dependency graph of a pipeline
- Check which jobs are running, failed, or completed
- Detect jobs stuck in waiting_permission (need API key approval) — check waitingPermissionKeys
- See schedule status: schedule.enabled: true (scheduled), schedule.enabled: false (disabled), schedule: undefined (never scheduled)
Returns jobs sorted newest-first. Filter by status or type as needed.

For cloud-related issues (apps.papr.ai, Turso, sync), prefer get_cloud_sync_status({ appId, jobId }) — it includes local job status plus GitHub/Turso sync and desktop heartbeat.

IMPORTANT: Jobs with schedule.enabled: false are NOT deleted or broken — they can still run manually or via dependencies. They just won't run automatically on a schedule.`,
  inputSchema: listJobsSchema,
  execute: async (input) => {
    const args = (input as { context?: ListJobsArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();

    let jobs = await jobsService.listJobs(
      (args.folder ?? args.appId)
        ? { folder: args.folder, appId: args.appId }
        : undefined,
    );

    if (args.status) {
      jobs = jobs.filter((j) => j.status === args.status);
    }
    if (args.type) {
      jobs = jobs.filter((j) => j.type === args.type);
    }

    const limit = args.limit ?? 50;
    jobs = jobs.slice(0, limit);

    const pathModule = await import("path");
    const jobsRoot = jobsService.getJobsRootPath();

    const jobsSummary = jobs.map((j) => ({
      id: j.id,
      name: j.name,
      type: j.type,
      status: j.status,
      waitingPermissionKeys:
        j.status === "waiting_permission" ? j.waitingPermissionKeys : undefined,
      folder: j.folder,
      appIds: j.appIds,
      command: j.command,
      requirements: j.requirements?.length ? j.requirements : undefined,
      dependsOn: j.dependsOn?.length
        ? j.dependsOn.map((d) => ({
            jobId: d.jobId,
            onStatus: d.onStatus,
            ...(d.autoTrigger ? { autoTrigger: true } : {}),
          }))
        : undefined,
      schedule: j.schedule
        ? {
            enabled: j.schedule.enabled,
            cron: j.schedule.cron,
            intervalMs: j.schedule.intervalMs,
            atTime: j.schedule.atTime,
          }
        : undefined,
      retries:
        j.retries?.maxAttempts && j.retries.maxAttempts > 1
          ? j.retries
          : undefined,
      dir: pathModule.default.join(jobsRoot, j.id),
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
      lastRunAt: j.lastRunAt,
      completedAt: j.completedAt,
      error: j.error,
    }));

    return {
      success: true,
      data: {
        total: jobsSummary.length,
        jobs: asToonOrRows("jobs", jobsSummary),
        tip: "Use run_job({ jobId }) to run a job, read_job_logs({ jobId }) to inspect output, or bash({ command: 'sqlite3 <dir>/data/data.db .tables' }) to explore its database.",
      },
    };
  },
});

const exportAppBundleSchema = z.object({
  appId: z.string().min(1).describe("ID of the app to export"),
  bundleId: z
    .string()
    .optional()
    .describe("Optional bundle ID (auto-generated if not provided)"),
  name: z
    .string()
    .optional()
    .describe(
      "Human-readable name for the app bundle (auto-derived from app title if omitted)",
    ),
  version: z
    .string()
    .default("1.0.0")
    .describe("Semantic version (e.g., 1.0.0)"),
  description: z
    .string()
    .optional()
    .describe("Description of what this app bundle does"),
  jobIds: z
    .array(z.string())
    .optional()
    .describe("Job IDs to include (auto-detects linked jobs if omitted)"),
  includeData: z
    .boolean()
    .default(false)
    .describe(
      "If true, keeps database files, logs, and caches in the bundle (user explicitly wants to share their data). Default false = auto-scrub all private data.",
    ),
  platform: z
    .array(z.enum(["macos", "windows", "linux"]))
    .optional()
    .describe(
      "Target platforms for the bundle. Auto-detected from job types and source files if omitted. Override when you know the app is platform-specific.",
    ),
  requirements: z
    .array(RequirementItemSchema)
    .optional()
    .describe(
      "API keys this app needs. Provide rich specs so the import wizard can show setup instructions, " +
        "free-tier info, and alternative services. Include credentialScope: owner (you provide) or user (each visitor/installer provides). " +
        "If omitted, keys are auto-detected from job source files as bare strings (no wizard metadata).",
    ),
});

const importAppBundleSchema = z.object({
  source: z
    .string()
    .min(1)
    .describe(
      "Local path or GitHub URL (e.g., github.com/user/repo or ~/Downloads/app-bundle)",
    ),
  subPath: z
    .string()
    .optional()
    .describe(
      "Subdirectory within the repo containing the bundle (e.g., 'bundles/meetings-manager'). Required for community repo imports where the bundle isn't at the repo root.",
    ),
  renameConflicts: z
    .boolean()
    .default(true)
    .describe("Auto-rename if app/job IDs already exist"),
});

const getAppBundleInfoSchema = z.object({
  source: z.string().min(1).describe("Local path or bundleId to preview"),
});

type ExportAppBundleArgs = z.infer<typeof exportAppBundleSchema>;
type ImportAppBundleArgs = z.infer<typeof importAppBundleSchema>;
type GetAppBundleInfoArgs = z.infer<typeof getAppBundleInfoSchema>;

export const exportAppBundleTool = createTool({
  id: "export_app_bundle",
  description: `Export a mini-app with its jobs and database schemas as a portable app bundle.
Creates an app bundle folder at $PAPR_HOME/bundles/{bundleId}/ containing:
- manifest.json: App + job metadata, database schemas
- apps/{appId}/: Mini app HTML/CSS/JS/TS files
- jobs/{jobId}/: Job code, migrations
- README.md: Auto-generated installation instructions
- .gitignore: Excludes large data files

Automatically discovers the FULL job pipeline via three methods: (1) scans app source files for job IDs referenced in code (e.g. fetch('/api/jobs/run', { jobId })), (2) walks dependsOn dependency chains, and (3) walks runtimeCalls chains. All discovered jobs are included — not just the directly linked ones. Check resolvedJobIds in the result.

By default, automatically scrubs private data (databases, logs, WAL files, venvs, caches) from the bundle. The scrub report is returned so you can tell the user what was removed. If the user explicitly wants to share data files (sample datasets, demo databases), set includeData: true.

Use this to share complete mini-apps (with all jobs and schemas) via GitHub, Dropbox, or file transfer.

**Prefer cloud share for Community:** When Cloud Sync + Papr login are on, use \`publish_cloud_app({ loginAccess: "public", codeAccess: "install" })\` instead — listed in Community Apps without a GitHub PR. Use export only for desktop-native apps when cloud is unavailable, or for offline/OSS distribution.

**Community fallback:** the result's \`tip\` + \`registryEntry\` give the exact steps for a Papr-ai/paprwork-community-apps PR (fork, copy bundle, append registryEntry with your gh login as author, open PR).

This makes the app available in Papr Work's "Community Apps" tab for all users.`,
  inputSchema: exportAppBundleSchema,
  execute: async (input) => {
    const args = (input as { context?: ExportAppBundleArgs }).context ?? input;
    const startTime = performance.now();

    try {
      const { getBundleService } =
        await import("../../gateway/services/BundleService.js");
      const { getAppService } =
        await import("../../gateway/services/AppService.js");
      const bundleService = getBundleService();
      const appService = getAppService();
      await bundleService.initialize();
      await appService.initialize();

      const app = args.name ? null : await appService.getApp(args.appId);
      const bundleName =
        args.name ?? app?.title ?? `App ${args.appId.slice(0, 8)}`;

      const bundleId = args.bundleId || bundleName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        || `bundle-${Date.now()}`;

      let jobIds = args.jobIds || [];
      if (!jobIds.length) {
        const dataSources = await appService.listAppDataSources(args.appId);
        jobIds = dataSources
          .map((ds) => ds.jobId)
          .filter((id): id is string => typeof id === "string" && id.length > 0);
      }

      const {
        manifest,
        scrubReport,
        portabilityReport,
        detectedKeys,
        detectedPlatform,
        resolvedJobIds,
      } = await bundleService.exportBundle({
        appId: args.appId,
        bundleId,
        name: bundleName,
        version: args.version,
        description: args.description,
        jobIds,
        includeData: args.includeData,
        platform: args.platform,
        requirements: args.requirements,
      });

      const pathModule = await import("path");
      const fsModule = await import("fs/promises");
      const bundlePath = pathModule.default.join(
        getPaprBundlesDir(),
        bundleId,
      );

      // Hard block: if hardcoded secrets found, delete the bundle and force the agent to fix them
      if (scrubReport.leakedSecrets.length > 0) {
        await fsModule.rm(bundlePath, { recursive: true, force: true });
        const secretsList = scrubReport.leakedSecrets
          .map((s) => `  ${s.file}:${s.line} — ${s.pattern}`)
          .join("\n");
        throw new Error(
          `Export BLOCKED: Found ${scrubReport.leakedSecrets.length} hardcoded secret(s) in app/job source files. ` +
            `The bundle has been deleted to prevent accidental sharing.\n\n` +
            `Locations:\n${secretsList}\n\n` +
            `Fix: Replace each hardcoded value with the \${KEY_NAME} substitution pattern, then re-export. ` +
            `Example: replace "sk-proj-abc123..." with \${OPENAI_API_KEY} in the job command, ` +
            `and use argparse/sys.argv in the script to receive it.`,
        );
      }

      const scrubSummary =
        scrubReport.removedFiles.length + scrubReport.removedDirs.length > 0
          ? `\n## Privacy Scrub\n\nThe following private data was automatically removed during export:\n${[...scrubReport.removedFiles, ...scrubReport.removedDirs.map((d) => `${d}/`)].map((f) => `- ${f}`).join("\n")}\n\nTotal removed: ${(scrubReport.totalBytesRemoved / 1024).toFixed(1)}KB\n`
          : "";

      const readmeContent = `# ${bundleName}

${args.description || ""}

## Installation

### Option 1: Import via Papr Work Agent
\`\`\`
Agent: "Import the bundle from ${bundlePath}"
\`\`\`

### Option 2: Import from GitHub
1. Push this bundle to GitHub
2. Share the URL with others
3. They import: "Import the bundle from github.com/username/repo"

## Contents

- **App**: ${manifest.app.name} (${manifest.app.id})
- **Jobs**: ${manifest.jobs.length} job(s)
${manifest.jobs.map((j) => `  - ${j.name} (${j.type})`).join("\n")}

## Requirements

- Papr Work v${manifest.minPaprworkVersion} or later
${manifest.jobs.some((j) => j.type === "python") ? "- Python 3.8+ for Python jobs" : ""}
${manifest.jobs.some((j) => j.type === "node") ? "- Node.js 18+ for Node jobs" : ""}

## Version

${args.version} - Created ${new Date().toISOString().split("T")[0]}
`;

      await fsModule.writeFile(
        pathModule.default.join(bundlePath, "README.md"),
        readmeContent,
        "utf8",
      );

      const gitignoreContent = `# Databases (contain user data)
**/*.db
**/*.db-shm
**/*.db-wal
**/*.sqlite
**/*.sqlite3

# Logs (may contain private info)
**/*.log
**/logs/

# Python virtual environments
**/.venv/
**/venv/
**/__pycache__/

# Node modules
**/node_modules/

# Version history
**/.versions/

# Data directories
**/data/

# Paprwork editor backups
**/*.backup.*
**/*.bak
**/*.bak-*

# Local credential dotfiles (use Settings → Integration Keys / \${KEY_NAME} in jobs)
**/.groq_key
**/.openai_platform_key
**/.openai_key
**/.anthropic_key

# Transpiled mini-app output (source is app.ts)
**/dist/

# Job runtime state (not portable)
**/pending_meetings.json
**/monitor_state.json
**/meeting_summary.md
**/current_meeting.txt

# OS files
.DS_Store
Thumbs.db
`;

      await fsModule.writeFile(
        pathModule.default.join(bundlePath, ".gitignore"),
        gitignoreContent,
        "utf8",
      );

      const scrubNote =
        scrubReport.removedFiles.length + scrubReport.removedDirs.length > 0
          ? ` Privacy scrub removed ${scrubReport.removedFiles.length} file(s) and ${scrubReport.removedDirs.length} dir(s) totaling ${(scrubReport.totalBytesRemoved / 1024).toFixed(1)}KB (databases, logs, venvs, caches).`
          : " No private data files found to scrub.";

      const portabilityNote = portabilityReport.portable
        ? " Portability check passed — no hardcoded paths found."
        : ` PORTABILITY WARNING: Found ${portabilityReport.warnings.length} hardcoded path(s) that will break on other machines. You MUST fix these before publishing:\n${portabilityReport.warnings.map((w) => `  - ${w.file}:${w.line}: ${w.issue} → "${w.snippet}"`).join("\n")}`;

      const keysNote =
        detectedKeys.length > 0
          ? ` Auto-detected API key requirements: ${detectedKeys.join(", ")}. These have been added to the manifest. Use these as the "requirements" array in registry.json when publishing.`
          : " No API keys detected — if the bundle needs keys, add them to the registry.json requirements manually.";

      const allPlatforms = ["macos", "windows", "linux"] as const;
      const isUniversal =
        detectedPlatform.length === allPlatforms.length &&
        allPlatforms.every((p) =>
          (detectedPlatform as readonly string[]).includes(p),
        );
      const platformJson = detectedPlatform
        .map((p: string) => '"' + p + '"')
        .join(", ");
      const platformNote = isUniversal
        ? " Platform: cross-platform (all platforms supported)."
        : ` Platform: ${detectedPlatform.join(", ")} only. This bundle uses platform-specific features. Include "platform": [${platformJson}] in registry.json.`;

      const pipelineNote =
        resolvedJobIds.length > jobIds.length
          ? ` Pipeline auto-discovery: found ${resolvedJobIds.length} total jobs (${resolvedJobIds.length - jobIds.length} additional upstream jobs discovered via dependsOn/runtimeCalls). All ${resolvedJobIds.length} jobs included in the bundle.`
          : "";

      const appRecord = await appService.getApp(args.appId);
      const registryEntry = {
        bundleId,
        name: bundleName,
        description: args.description || manifest.description || "",
        version: args.version,
        author: "<FILL_IN: run 'gh api user -q .login' to get your GitHub username>",
        tags: [] as string[],
        minPaprworkVersion: "2.0.0",
        path: `bundles/${bundleId}`,
        icon: appRecord?.icon ?? "",
        requirements: detectedKeys,
        platform: detectedPlatform,
      };

      return {
        success: true,
        data: {
          bundleId,
          bundlePath,
          manifest,
          scrubReport,
          portabilityReport,
          detectedKeys,
          detectedPlatform,
          resolvedJobIds,
          seedJobIds: jobIds,
          registryEntry,
          privacyScrub: scrubSummary || "No private data found.",
          tip: `App bundle exported to ${bundlePath}.${scrubNote}${portabilityNote}${keysNote}${platformNote}${pipelineNote} To publish to the Paprwork community: 1) gh repo fork Papr-ai/paprwork-community-apps --clone --remote -- /tmp/paprwork-community-apps 2) cp -r ${bundlePath} /tmp/paprwork-community-apps/bundles/${bundleId} 3) Use the "registryEntry" JSON from this result — just fill in "author" (run "gh api user -q .login") and "tags", then append it to the bundles array in /tmp/paprwork-community-apps/registry.json (do NOT modify existing entries). The registryEntry already has the correct types for requirements (string[]) and platform (string[]) — do NOT flatten these to bare strings. 4) cd /tmp/paprwork-community-apps && git checkout -b add-${bundleId} && git add . && git commit -m "Add ${args.name}" && git push -u origin add-${bundleId} 5) gh pr create --repo Papr-ai/paprwork-community-apps --title "Add ${args.name}" --body "New community app"`,
        },
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      const apiKeys = getApiKeysForSanitization();
      throw new Error(
        JSON.stringify({
          success: false,
          error: sanitizeError((error as Error).message, apiKeys),
          duration: performance.now() - startTime,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  },
});

export const importAppBundleTool = createTool({
  id: "import_app_bundle",
  description: `Import an app bundle from a local path or GitHub URL.
Validates manifest, checks for conflicts, and installs the complete app with all jobs and database schemas.

Supports:
- Local paths: ~/Downloads/my-app-bundle
- GitHub URLs: github.com/user/repo or https://github.com/user/repo
- Community repo with subPath: source="github.com/Papr-ai/paprwork-community-apps" subPath="bundles/meetings-manager"

Use subPath when the bundle is inside a subdirectory of the repo (e.g., the Paprwork community apps repo).
If app/job IDs conflict with existing ones, generates new UUIDs when renameConflicts is true. All references (source files, data-sources.json, job dependencies) are updated automatically.

After import, check the result for:
- requirements: API keys the app needs (configure in Settings → Custom Keys)
- platform: which OS the app supports
- pythonJobs: Python jobs that will auto-create venvs on first run`,
  inputSchema: importAppBundleSchema,
  execute: async (input) => {
    const args = (input as { context?: ImportAppBundleArgs }).context ?? input;
    const startTime = performance.now();

    try {
      const { getBundleService } =
        await import("../../gateway/services/BundleService.js");
      const osModule = await import("os");
      const pathModule = await import("path");
      const fsModule = await import("fs/promises");
      const bundleService = getBundleService();
      await bundleService.initialize();

      let sourcePath = args.source;
      let gitCloneDir: string | undefined;

      if (
        args.source.startsWith("github.com/") ||
        args.source.startsWith("https://github.com/") ||
        args.source.includes("github.com")
      ) {
        let gitUrl = args.source;
        if (!gitUrl.startsWith("http")) {
          gitUrl = `https://${gitUrl}`;
        }
        if (!gitUrl.endsWith(".git")) {
          gitUrl = `${gitUrl}.git`;
        }

        gitCloneDir = pathModule.default.join(
          osModule.default.tmpdir(),
          `papr-app-bundle-${Date.now()}`,
        );
        await fsModule.mkdir(gitCloneDir, { recursive: true });

        const { exec } = await import("child_process");
        const { promisify } = await import("util");
        const execAsync = promisify(exec);
        const { getShell } = await import("../utils/platform.js");

        try {
          await execAsync(`git clone --depth 1 ${gitUrl} ${gitCloneDir}`, {
            timeout: 120000,
            shell: getShell(),
          });
        } catch (error) {
          throw new Error(
            `Failed to clone repository: ${(error as Error).message}`,
          );
        }

        sourcePath = args.subPath
          ? pathModule.default.join(gitCloneDir, args.subPath)
          : gitCloneDir;
      } else {
        sourcePath = sourcePath.replace(/^~/, osModule.default.homedir());
        if (args.subPath) {
          sourcePath = pathModule.default.join(sourcePath, args.subPath);
        }
      }

      const manifestPath = pathModule.default.join(sourcePath, "manifest.json");
      const manifestRaw = await fsModule.readFile(manifestPath, "utf8");
      const { parseBundleManifest } =
        await import("../../core/types/bundles.js");
      const manifest = parseBundleManifest(JSON.parse(manifestRaw));

      const { getAppService } =
        await import("../../gateway/services/AppService.js");
      const { getJobsService } =
        await import("../../gateway/services/JobsService.js");
      const appService = getAppService();
      const jobsService = getJobsService();
      await appService.initialize();
      await jobsService.initialize();

      const conflicts: string[] = [];
      const idRemaps = new Map<string, string>();
      const existingApp = await appService.getApp(manifest.app.id);
      if (existingApp) {
        conflicts.push(
          `App "${manifest.app.name}" (${manifest.app.id}) already exists`,
        );
      }

      for (const jobSpec of manifest.jobs) {
        const existingJob = await jobsService.getJob(jobSpec.id);
        if (existingJob) {
          conflicts.push(
            `Job "${jobSpec.name}" (${jobSpec.id}) already exists`,
          );
        }
      }

      if (conflicts.length > 0 && !args.renameConflicts) {
        throw new Error(
          `Import blocked due to conflicts: ${conflicts.join(", ")}. Set renameConflicts: true to import anyway.`,
        );
      }

      if (conflicts.length > 0 && args.renameConflicts) {
        const { randomUUID } = await import("node:crypto");
        if (existingApp) {
          idRemaps.set(manifest.app.id, randomUUID());
        }
        for (const jobSpec of manifest.jobs) {
          const existingJob = await jobsService.getJob(jobSpec.id);
          if (existingJob) {
            idRemaps.set(jobSpec.id, randomUUID());
          }
        }
      }

      const result = await bundleService.importBundle({
        sourcePath,
        idRemaps: idRemaps.size > 0 ? idRemaps : undefined,
      });

      if (gitCloneDir) {
        await fsModule.rm(gitCloneDir, { recursive: true, force: true });
      }

      const requirements = result.requirements ?? [];
      const platform = result.platform ?? [];

      const userPlatform =
        process.platform === "darwin"
          ? "macos"
          : process.platform === "win32"
            ? "windows"
            : "linux";
      const platformWarning =
        platform.length > 0 && !platform.includes(userPlatform)
          ? `WARNING: This bundle targets ${platform.join(", ")} but you are on ${userPlatform}. Some features may not work.`
          : undefined;

      // --- Post-import validation ---
      const validationIssues: string[] = [];
      const postImportSteps: string[] = [];

      const appDir = await appService.getAppPath(result.app.id);
      if (appDir) {
        try {
          await fsModule.access(
            pathModule.default.join(appDir, "index.html"),
          );
        } catch {
          validationIssues.push(
            `App missing index.html — the app may not load correctly`,
          );
        }
      }

      for (const jobSpec of result.jobs) {
        if (
          jobSpec.type !== "agent" &&
          (!jobSpec.command || jobSpec.command.trim() === "")
        ) {
          validationIssues.push(
            `Job "${jobSpec.name}" has no command — it will fail when run`,
          );
        }
      }

      if (requirements.length > 0) {
        postImportSteps.push(
          `Configure required API keys in Settings → Custom Keys: ${requirements.join(", ")}`,
        );
      }

      // Report dependency setup results (venvs, npm install — already ran during import)
      const setupResults = result.setupResults ?? [];
      const setupFailures = setupResults.filter((r) => !r.ok);
      const setupSuccesses = setupResults.filter((r) => r.ok);
      if (setupSuccesses.length > 0) {
        postImportSteps.push(
          `Dependencies installed: ${setupSuccesses.map((r) => r.message).join("; ")}`,
        );
      }
      if (setupFailures.length > 0) {
        for (const failure of setupFailures) {
          validationIssues.push(failure.message);
        }
      }

      const scheduledJobs = result.jobs.filter(
        (j) => j.schedule && typeof j.schedule === "object",
      );
      if (scheduledJobs.length > 0) {
        postImportSteps.push(
          `Scheduled jobs imported: ${scheduledJobs.map((j) => j.name).join(", ")}. Verify schedules are correct before enabling.`,
        );
      }

      return {
        success: true,
        data: {
          bundleId: result.bundleId,
          appId: result.app.id,
          appName: result.app.name,
          jobIds: result.jobs.map((j) => j.id),
          jobSummary: result.jobs.map((j) => ({
            id: j.id,
            name: j.name,
            type: j.type,
            command: j.command,
            hasSchedule: !!j.schedule,
          })),
          requirements,
          platform,
          platformWarning,
          postImportSteps,
          validationIssues:
            validationIssues.length > 0 ? validationIssues : undefined,
          warnings:
            conflicts.length > 0 && idRemaps.size > 0
              ? `Conflicts resolved: ${[...idRemaps.entries()].map(([old, nw]) => `${old} → ${nw}`).join(", ")}`
              : conflicts.length > 0
                ? `Conflicts detected but no remapping needed.`
                : undefined,
        },
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      const apiKeys = getApiKeysForSanitization();
      throw new Error(
        JSON.stringify({
          success: false,
          error: sanitizeError((error as Error).message, apiKeys),
          duration: performance.now() - startTime,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  },
});

export const listAppBundlesTool = createTool({
  id: "list_app_bundles",
  description: `List local app bundles in $PAPR_HOME/bundles/ — exports created by export_app_bundle on this machine.

NOT the Community Apps catalog. To browse forkable cloud apps, use list_community_apps() instead.`,
  inputSchema: z.object({}),
  execute: async () => {
    const startTime = performance.now();

    try {
      const { getBundleService } =
        await import("../../gateway/services/BundleService.js");
      const bundleService = getBundleService();
      await bundleService.initialize();

      const bundles = await bundleService.listBundles();

      return {
        success: true,
        data: {
          total: bundles.length,
          bundles,
          tip:
            bundles.length === 0
              ? "No local bundles yet. To browse forkable community apps, call list_community_apps(). To create a bundle for OSS export, use export_app_bundle."
              : "Use get_app_bundle_info({ source: bundleId }) to preview a bundle. These are local exports — not the Papr Cloud Community catalog (use list_community_apps for that).",
        },
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      const apiKeys = getApiKeysForSanitization();
      throw new Error(
        JSON.stringify({
          success: false,
          error: sanitizeError((error as Error).message, apiKeys),
          duration: performance.now() - startTime,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  },
});

export const getAppBundleInfoTool = createTool({
  id: "get_app_bundle_info",
  description: `Preview an app bundle's contents without importing it.
Reads and parses the manifest.json to show app info, job specs, and database schemas.
Use this to inspect an app bundle before deciding to import it.`,
  inputSchema: getAppBundleInfoSchema,
  execute: async (input) => {
    const args = (input as { context?: GetAppBundleInfoArgs }).context ?? input;
    const startTime = performance.now();

    try {
      const osModule = await import("os");
      const pathModule = await import("path");
      const fsModule = await import("fs/promises");

      let sourcePath = args.source;
      if (!sourcePath.includes("/")) {
        sourcePath = pathModule.default.join(getPaprBundlesDir(), sourcePath);
      } else {
        sourcePath = sourcePath.replace(/^~/, osModule.default.homedir());
      }

      const manifestPath = pathModule.default.join(sourcePath, "manifest.json");
      const manifestRaw = await fsModule.readFile(manifestPath, "utf8");
      const { parseBundleManifest } =
        await import("../../core/types/bundles.js");
      const manifest = parseBundleManifest(JSON.parse(manifestRaw));

      return {
        success: true,
        data: {
          bundleId: manifest.bundleId,
          name: manifest.name,
          version: manifest.version,
          description: manifest.description,
          minPaprworkVersion: manifest.minPaprworkVersion,
          app: {
            id: manifest.app.id,
            name: manifest.app.name,
            description: manifest.app.description,
          },
          jobs: manifest.jobs.map((j) => ({
            id: j.id,
            name: j.name,
            type: j.type,
            command: j.command,
            dependsOn: j.dependsOn,
          })),
          databases: manifest.sqlite.map((db) => ({
            id: db.id,
            tables: db.tables.length,
            tableNames: db.tables.map((t) => t.name),
          })),
          createdAt: manifest.createdAt,
        },
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      const apiKeys = getApiKeysForSanitization();
      throw new Error(
        JSON.stringify({
          success: false,
          error: sanitizeError((error as Error).message, apiKeys),
          duration: performance.now() - startTime,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  },
});

// ===== File version history tools =====

const appFileVersionsSchema = toolSchemaWithFilenameAlias(
  z.object({
    appId: z.string().min(1).describe("App UUID"),
    filename: z.string().min(1).describe("Filename to get version history for"),
  }),
);

const appFileVersionSchema = toolSchemaWithFilenameAlias(
  z.object({
    appId: z.string().min(1).describe("App UUID"),
    filename: z.string().min(1).describe("Filename"),
    versionId: z.string().min(1).describe("Version ID from list_app_file_versions"),
  }),
);

const restoreAppFileVersionSchema = toolSchemaWithFilenameAlias(
  z.object({
    appId: z.string().min(1).describe("App UUID"),
    filename: z.string().min(1).describe("Filename to restore"),
    versionId: z.string().min(1).describe("Version ID to restore to"),
  }),
);

const jobFileVersionsSchema = toolSchemaWithFilenameAlias(
  z.object({
    jobId: z.string().min(1).describe("Job UUID"),
    filename: z.string().min(1).describe("Filename to get version history for"),
  }),
);

const jobFileVersionSchema = toolSchemaWithFilenameAlias(
  z.object({
    jobId: z.string().min(1).describe("Job UUID"),
    filename: z.string().min(1).describe("Filename"),
    versionId: z.string().min(1).describe("Version ID from list_job_file_versions"),
  }),
);

const restoreJobFileVersionSchema = toolSchemaWithFilenameAlias(
  z.object({
    jobId: z.string().min(1).describe("Job UUID"),
    filename: z.string().min(1).describe("Filename to restore"),
    versionId: z.string().min(1).describe("Version ID to restore to"),
  }),
);

type AppFileVersionsArgs = z.infer<typeof appFileVersionsSchema>;
type AppFileVersionArgs = z.infer<typeof appFileVersionSchema>;
type RestoreAppFileVersionArgs = z.infer<typeof restoreAppFileVersionSchema>;
type JobFileVersionsArgs = z.infer<typeof jobFileVersionsSchema>;
type JobFileVersionArgs = z.infer<typeof jobFileVersionSchema>;
type RestoreJobFileVersionArgs = z.infer<typeof restoreJobFileVersionSchema>;

export const listAppFileVersionsTool = createTool({
  id: "list_app_file_versions",
  description: `List all saved versions of a mini-app file (newest first).
Every time a file is edited, the previous content is automatically saved.
Use this to see what changed and when, or to find a version to restore.`,
  inputSchema: appFileVersionsSchema,
  execute: async (input) => {
    const args = (input as { context?: AppFileVersionsArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const versions = await appService.getFileVersionHistory(args.appId, args.filename);
    return {
      success: true,
      data: {
        appId: args.appId,
        filename: args.filename,
        versions,
        count: versions.length,
        tip: versions.length > 0
          ? "Use get_app_file_version to see full content, or restore_app_file_version to revert."
          : "No versions yet. Versions are created automatically when the file is edited.",
      },
    };
  },
});

export const getAppFileVersionTool = createTool({
  id: "get_app_file_version",
  description: "Get the full content of a specific saved version of a mini-app file",
  inputSchema: appFileVersionSchema,
  execute: async (input) => {
    const args = (input as { context?: AppFileVersionArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const version = await appService.getFileVersion(args.appId, args.filename, args.versionId);
    if (!version) {
      throw new Error(`Version not found: ${args.versionId} for ${args.filename} in app ${args.appId}`);
    }
    return { success: true, data: version };
  },
});

export const restoreAppFileVersionTool = createTool({
  id: "restore_app_file_version",
  description: `Restore a mini-app file to a previous version. The current content is saved as a "before-restore" version first (so you can undo the restore if needed).
Use list_app_file_versions first to find the versionId.`,
  inputSchema: restoreAppFileVersionSchema,
  execute: async (input) => {
    const args = (input as { context?: RestoreAppFileVersionArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    const restored = await appService.restoreFileVersion(args.appId, args.filename, args.versionId);
    if (!restored) {
      throw new Error(`Failed to restore: version ${args.versionId} not found for ${args.filename} in app ${args.appId}`);
    }
    return {
      success: true,
      data: {
        appId: args.appId,
        filename: args.filename,
        restoredVersionId: args.versionId,
        tip: "Current content was saved as 'before-restore' version. Use list_app_file_versions to see it.",
      },
    };
  },
});

export const listJobFileVersionsTool = createTool({
  id: "list_job_file_versions",
  description: `List all saved versions of a job file (newest first).
Every time a job file is edited, the previous content is automatically saved.
Use this to see what changed and when, or to find a version to restore.`,
  inputSchema: jobFileVersionsSchema,
  execute: async (input) => {
    const args = (input as { context?: JobFileVersionsArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const versions = await jobsService.getJobFileVersionHistory(args.jobId, args.filename);
    return {
      success: true,
      data: {
        jobId: args.jobId,
        filename: args.filename,
        versions,
        count: versions.length,
        tip: versions.length > 0
          ? "Use get_job_file_version to see full content, or restore_job_file_version to revert."
          : "No versions yet. Versions are created automatically when the file is edited.",
      },
    };
  },
});

export const getJobFileVersionTool = createTool({
  id: "get_job_file_version",
  description: "Get the full content of a specific saved version of a job file",
  inputSchema: jobFileVersionSchema,
  execute: async (input) => {
    const args = (input as { context?: JobFileVersionArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const version = await jobsService.getJobFileVersion(args.jobId, args.filename, args.versionId);
    if (!version) {
      throw new Error(`Version not found: ${args.versionId} for ${args.filename} in job ${args.jobId}`);
    }
    return { success: true, data: version };
  },
});

export const restoreJobFileVersionTool = createTool({
  id: "restore_job_file_version",
  description: `Restore a job file to a previous version. The current content is saved as a "before-restore" version first (so you can undo the restore if needed).
Use list_job_file_versions first to find the versionId.`,
  inputSchema: restoreJobFileVersionSchema,
  execute: async (input) => {
    const args = (input as { context?: RestoreJobFileVersionArgs }).context ?? input;
    const { getJobsService } =
      await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const restored = await jobsService.restoreJobFileVersion(args.jobId, args.filename, args.versionId);
    if (!restored) {
      throw new Error(`Failed to restore: version ${args.versionId} not found for ${args.filename} in job ${args.jobId}`);
    }
    return {
      success: true,
      data: {
        jobId: args.jobId,
        filename: args.filename,
        restoredVersionId: args.versionId,
        tip: "Current content was saved as 'before-restore' version. Use list_job_file_versions to see it.",
      },
    };
  },
});

// ==================== JOB ARCHITECTURE VALIDATION ====================

const validateJobSchema = z.object({
  jobId: z.string().min(1).describe("Job ID to audit against architecture and database rules"),
});

export const validateJobTool = createTool({
  id: "validate_job",
  description: `Audit an existing job before running it. Checks command/prompt portability, APP_DB vs JOB_DB usage, read-only API misuse, primary database tables and columns, multi-job data-contract requirements, and acceptance-recipe coverage. Run this after editing job code or configuration and before claiming an app/job workflow is complete.`,
  inputSchema: validateJobSchema,
  execute: async (input) => {
    const args = (input as { context?: z.infer<typeof validateJobSchema> }).context ?? input;
    const { getJobsService } = await import("../../gateway/services/JobsService.js");
    const jobsService = getJobsService();
    await jobsService.initialize();
    const issues = await jobsService.validateJobArchitecture(args.jobId);
    const job = await jobsService.getJob(args.jobId);
    if (job && ["python", "node"].includes(job.type)) {
      const jobDir = await getJobDir(args.jobId);
      const scriptIssues = await assessJobScriptPath(
        job.type,
        job.command,
        jobDir,
      );
      for (const scriptIssue of scriptIssues) {
        issues.push({
          rule: scriptIssue.rule,
          severity: scriptIssue.severity,
          message: scriptIssue.message,
          remediation: scriptIssue.suggestedCommand
            ? `${scriptIssue.remediation} Suggested: ${scriptIssue.suggestedCommand}`
            : scriptIssue.remediation,
        });
      }
    }
    if (job) {
      const { primaryAppId } = await import("../../gateway/services/jobs/appIdPlaceholder.js");
      const {
        findOwnAppIdLiterals,
        findOwnAppIdLines,
        OWN_APP_ID_REMEDIATION,
        OWN_APP_ID_RULE,
      } = await import("../../gateway/utils/ownAppIdLiteralLint.js");
      const ownAppId = primaryAppId(job.appIds);
      if (ownAppId) {
        const inCommand = findOwnAppIdLines(job.command ?? "", ownAppId).length > 0;
        const inScripts = await findOwnAppIdLiterals(await getJobDir(args.jobId), ownAppId);
        if (inCommand || inScripts.length > 0) {
          const where = [
            ...(inCommand ? ["command/prompt"] : []),
            ...inScripts.map((h) => `${h.file}:${h.line}`),
          ].join(", ");
          issues.push({
            rule: OWN_APP_ID_RULE,
            severity: "error",
            message: `Hard-coded app id ${ownAppId} in ${where} — copies of the app get a different id.`,
            remediation: OWN_APP_ID_REMEDIATION,
          });
        }
      }
    }
    const errors = issues.filter((issue) => issue.severity === "error");
    return {
      success: errors.length === 0,
      ...(errors.length > 0
        ? { error: `Job architecture validation failed with ${errors.length} error(s).` }
        : {}),
      data: {
        valid: errors.length === 0,
        jobId: args.jobId,
        issues,
        summary: `${errors.length} error(s), ${issues.length - errors.length} warning(s)`,
      },
    };
  },
});

// ==================== MINI-APP VALIDATION ====================
const validateAppSchema = z.object({
  appId: z.string().describe("The ID of the mini-app to validate"),
});

type ValidateAppArgs = z.infer<typeof validateAppSchema>;

export const validateAppTool = createTool({
  id: "validate_app",
  description: `Validate a mini-app for code quality issues and enforcement rules.
Always runs a fresh esbuild.build() before checking (never uses stale cache).
Checks:
- **Job events SDK import**: Errors if subscribeJobEvents is called without import from /__papr__/papr-job-events.ts (declare function does NOT work at runtime)
- **Job event polling**: Errors if app polls instead of subscribeJobEvents — returns copy-paste fix snippet
- **TypeScript/TSX build (esbuild)**: Same bundler for validate_app, local iframe, and cloud publish. Import from \`/__papr__/papr-job-events.ts\` is supported — left external in dist/app.js and loaded at runtime. Do NOT copy papr-job-events.ts into the app or add shims.
- **100-line limit on code files** (enforced): \`.html\`, \`.css\`, \`.js\`, \`.ts\`, \`.tsx\`, \`.jsx\` must be ≤100 significant lines. **Not enforced on \`.md\`, \`.json\`, \`.txt\`** — put long report prose in \`content/reports/*.md\`, not split across dozens of TS files.
- **HTML syntax**: Unclosed tags, malformed markup
- **CSS syntax**: Mismatched braces, double semicolons
- **CSS class coverage (warning)**: Markup class="..." with no matching rule in app CSS or Liquid Glass base.css — catches unstyled UI after accidental CSS loss
- **CSS shrink (warning)**: App-wide selector count dropped >30% since last validate_app — catches bulk overwrite during file splits
- **JavaScript/TypeScript syntax**: Mismatched delimiters (braces, parens, brackets)
- **Code quality**: console.log statements (should be removed)
- **Runtime preview (automatic)**: Launches hidden preview, reads console errors, merges errors forwarded from the user's app iframe
- **Load efficiency (static)**: Flags 3+ /api/db/query in one loadData() without /api/db/batch; onDbChanged → loadData without debounceMs
- **Load efficiency (preview)**: Counts /api/db/query vs batch during ~2s hidden load — warnings if many sequential queries

Returns validation result with list of issues (errors and warnings).
IMPORTANT: Run this after creating/editing app files to catch issues early!`,
  inputSchema: validateAppSchema,
  execute: async (input) => {
    const args = (input as { context?: ValidateAppArgs }).context ?? input;
    const { getAppService } =
      await import("../../gateway/services/AppService.js");
    const appService = getAppService();
    await appService.initialize();
    
    const result = await appService.validateApp(args.appId);
    
    if (!result.valid) {
      const errorCount = result.issues.filter(i => i.severity === 'error').length;
      const warningCount = result.issues.filter(i => i.severity === 'warning').length;

      const issueList = buildCappedValidationIssueList(
        result.issues.map((issue) => ({
          file: issue.file,
          line: issue.line,
          severity: issue.severity,
          message: issue.message,
        })),
        { includeLine: false },
      );

      const { formatJobEventsFixGuidance, hasJobEventsPollingIssues } =
        await import("../../gateway/utils/miniAppJobEventGuidance.js");
      const jobEventsFix =
        hasJobEventsPollingIssues(result.issues)
          ? `\n\n${formatJobEventsFixGuidance()}`
          : "";

      const issueRows = result.issues.map((issue) => ({
        file: issue.file,
        line: issue.line,
        severity: issue.severity,
        message: issue.message,
        rule: issue.rule,
      }));

      if (errorCount === 0 && warningCount > 0) {
        return {
          success: true,
          data: {
            valid: true,
            hasWarnings: true,
            filesChecked: result.filesChecked,
            issues: asToonOrRows("issues", issueRows),
            summary: `${warningCount} warning(s)`,
            message: `✓ Validation passed with ${warningCount} warning(s). Fix warnings before shipping.`,
            issueList,
          },
        };
      }

      return {
        success: false,
        error: [
          `⛔ VALIDATION FAILED — ${errorCount} error(s), ${warningCount} warning(s). You MUST fix these before proceeding.`,
          '',
          issueList,
          '',
          errorCount > 0
            ? 'ACTION REQUIRED: Fix all ❌ errors now. For CODE files over the 100-line limit, extract into smaller components (components/, utils/, types.ts). For long report text, use content/reports/*.md (no line limit) — do NOT split one report into 20+ TS micro-files.'
            : 'Warnings found. Fix if possible before proceeding.',
          jobEventsFix,
        ].join('\n'),
        data: {
          valid: false,
          filesChecked: result.filesChecked,
          issues: asToonOrRows("issues", issueRows),
          summary: `${errorCount} error(s), ${warningCount} warning(s)`,
        },
      };
    }

    const { runPostValidationRuntimeCheck } = await import(
      "../../gateway/utils/miniAppRuntimePreview.js"
    );
    const runtimeCheck = await runPostValidationRuntimeCheck(args.appId);

    const previewLoadIssues = runtimeCheck.loadWarnings.map((message, index) => ({
      file: "preview",
      severity: "warning" as const,
      message,
      rule: "preview-load-efficiency",
      line: index + 1,
    }));

    const mergedWarnings = [
      ...result.issues.filter((i) => i.severity === "warning"),
      ...previewLoadIssues,
    ];

    if (runtimeCheck.allErrors.length > 0) {
      const errorList = buildCappedRuntimeErrorList(runtimeCheck.allErrors);
      return {
        success: false,
        error: [
          `⛔ RUNTIME ERRORS — ${runtimeCheck.allErrors.length} console error(s) detected after build passed.`,
          "",
          errorList,
          "",
          "Fix these before proceeding. Sources: auto preview webview, errors forwarded from the app iframe, failed backend actions, and [data] checks (data the app loaded on first load that never reached the screen).",
          runtimeCheck.preview.skippedReason
            ? `(Preview note: ${runtimeCheck.preview.skippedReason})`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
        data: {
          valid: false,
          filesChecked: result.filesChecked,
          runtimeCheck: {
            previewAvailable: runtimeCheck.preview.available,
            previewSkippedReason: runtimeCheck.preview.skippedReason,
            previewErrorCount: runtimeCheck.preview.previewErrors.length,
            iframeErrorCount: runtimeCheck.iframeErrors.length,
            errors: runtimeCheck.allErrors,
          },
          ...(runtimeCheck.preview.previewScreenshot
            ? { previewScreenshot: runtimeCheck.preview.previewScreenshot }
            : {}),
        },
      };
    }

    const warningCount = mergedWarnings.length;
    const loadSummary = runtimeCheck.preview.networkProfile
      ? ` Preview network: ${runtimeCheck.preview.networkProfile.dbQueryCount} query, ${runtimeCheck.preview.networkProfile.dbBatchCount} batch.`
      : "";

    const cloudSyncReminder = await buildCloudSyncAfterValidationReminder(
      args.appId,
    );

    return {
      success: true,
      data: {
        valid: true,
        hasWarnings: warningCount > 0,
        filesChecked: result.filesChecked,
        appId: args.appId,
        message:
          warningCount > 0
            ? `✓ Validation + runtime preview passed with ${warningCount} load/efficiency warning(s).${loadSummary}`
            : `✓ All ${result.filesChecked} files passed validation + runtime preview (no console errors).${loadSummary}`,
        ...(warningCount > 0
          ? {
              warnings: mergedWarnings.map((w) => ({
                file: w.file,
                severity: w.severity,
                message: w.message,
                rule: w.rule,
              })),
            }
          : {}),
        runtimeCheck: {
          previewAvailable: runtimeCheck.preview.available,
          previewSkippedReason: runtimeCheck.preview.skippedReason,
          consoleLogCount: runtimeCheck.preview.consoleLogs.length,
          networkProfile: runtimeCheck.preview.networkProfile,
          loadWarnings: runtimeCheck.loadWarnings,
        },
        ...(runtimeCheck.preview.previewScreenshot
          ? { previewScreenshot: runtimeCheck.preview.previewScreenshot }
          : {}),
        nextStep: cloudSyncReminder
          ? "push_cloud_sync({ appId }) when cloud sync is on, then get_cloud_sync_status. Optional: webview_snapshot for layout."
          : "Optional: webview_snapshot for visual layout. API/DB: bash+curl localhost:18789.",
        _testingGuide:
          "Runtime console is checked automatically. API/DB/job verification: bash+curl — NOT webview_execute.",
        ...(cloudSyncReminder ? { _cloudSyncReminder: cloudSyncReminder } : {}),
      },
      ...(cloudSyncReminder ? { _cloudSyncReminder: cloudSyncReminder } : {}),
    };
  },
});

const getJobHistorySchema = z.object({
  jobId: z.string().min(1).describe("Job ID to get run history for"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of runs to return (default: 20)"),
});

const getJobStatsSchema = z.object({
  jobId: z.string().min(1).describe("Job ID to get statistics for"),
});

type GetJobHistoryArgs = z.infer<typeof getJobHistorySchema>;
type GetJobStatsArgs = z.infer<typeof getJobStatsSchema>;

export const getJobHistoryTool = createTool({
  id: "get_job_history",
  description:
    "Get run history for a job (last N runs with status, duration, timestamps). Use this to debug patterns: 'why did this fail 5 times yesterday?', 'how long do runs typically take?', 'when did this last succeed?'",
  inputSchema: getJobHistorySchema,
  execute: async (input) => {
    const args = (input as { context?: GetJobHistoryArgs }).context ?? input;
    const { getJobRunHistory } =
      await import("../../gateway/services/jobs/JobRunHistory.js");
    const runHistory = getJobRunHistory();
    await runHistory.initialize();

    const runs = await runHistory.getRunsForJob(args.jobId, args.limit ?? 20);
    const runRows = runs.map((r) => ({
      runId: r.runId,
      status: r.status,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
      duration: r.duration ? `${Math.round(r.duration / 1000)}s` : undefined,
      exitCode: r.exitCode,
      error: r.error ? r.error.slice(0, 200) : undefined, // Truncate long errors
      scheduledDueAt: r.scheduledDueAt,
      attempt: r.attempt,
      maxAttempts: r.maxAttempts,
    }));

    return {
      success: true,
      data: {
        jobId: args.jobId,
        totalReturned: runs.length,
        runs: asToonOrRows("runs", runRows),
      },
    };
  },
});

export const getJobStatsTool = createTool({
  id: "get_job_stats",
  description:
    "Get statistics for a job (total runs, success/failure counts, average duration). Use this to assess job reliability and performance.",
  inputSchema: getJobStatsSchema,
  execute: async (input) => {
    const args = (input as { context?: GetJobStatsArgs }).context ?? input;
    const { getJobRunHistory } =
      await import("../../gateway/services/jobs/JobRunHistory.js");
    const runHistory = getJobRunHistory();
    await runHistory.initialize();

    const stats = await runHistory.getStats(args.jobId);

    return {
      success: true,
      data: {
        jobId: args.jobId,
        totalRuns: stats.totalRuns,
        completedRuns: stats.completedRuns,
        failedRuns: stats.failedRuns,
        cancelledRuns: stats.cancelledRuns,
        successRate:
          stats.totalRuns > 0
            ? `${Math.round((stats.completedRuns / stats.totalRuns) * 100)}%`
            : "N/A",
        avgDuration: stats.avgDuration
          ? `${Math.round(stats.avgDuration / 1000)}s`
          : "N/A",
        lastRunAt: stats.lastRunAt,
      },
    };
  },
});

export const reloadJobsTool = createTool({
  id: "reload_jobs",
  description: `Reload jobs from disk and reconcile job directories with the index.

Use when:
- Job folders exist on disk but list_jobs does not show them (orphaned directories)
- You used update_job and want to confirm scheduler state

Also runs index rebuild (recovers jobs on disk missing from jobs.json) and prunes stale index entries.

NOT needed for:
- Stuck jobs → Process-backed jobs auto-recover in 20-60s
- Creating jobs → use create_job(), never bash/jq on jobs.json
- Normal job operations → use update_job(), run_job() instead`,
  inputSchema: z.object({}),
  execute: async () => {
    const startTime = performance.now();

    try {
      const { getJobsService } = await import("../../gateway/services/JobsService.js");
      const jobsService = getJobsService();
      await jobsService.reloadJobs();
      const jobs = await jobsService.listJobs();

      return {
        success: true,
        data: {
          reloaded: true,
          jobsCount: jobs.length,
          message: `Successfully reloaded ${jobs.length} jobs from disk. Scheduler state updated.`,
        },
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message,
        duration: performance.now() - startTime,
        timestamp: new Date().toISOString(),
      };
    }
  },
});

export const appJobsTools = [
  createAppTool,
  deleteAppTool,
  createJobTool,
  runJobTool,
  readJobLogsTool,
  listJobsTool,
  listJobFilesTool,
  readJobFileTool,
  updateJobTool,
  deleteJobTool,
  getJobHistoryTool,
  getJobStatsTool,
  reloadJobsTool,
  linkAppDataSourceTool,
  readAppDataSourcesTool,
  readAppDataHealthTool,
  normalizeAppDatabasesTool,
  readAppFileTool,
  editAppFileLinesTool,
  listAppFilesTool,
  listAppsTool,
  validateAppTool,
  validateJobTool,
  exportAppBundleTool,
  importAppBundleTool,
  listAppBundlesTool,
  getAppBundleInfoTool,
  // getCloudAppPublishTool / publishCloudAppTool are deliberately absent: they
  // live in `cloudPublishTools`, which `allTools` already spreads. Listing them
  // here too registered each twice, and `ToolRegistry.register` is a `Map.set`
  // — so the second silently shadowed the first with no warning.
  listAppFileVersionsTool,
  getAppFileVersionTool,
  restoreAppFileVersionTool,
  listJobFileVersionsTool,
  getJobFileVersionTool,
  restoreJobFileVersionTool,
];
