import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { getPaprAppsRoot, getPaprJobsRoot } from "../utils/paprRoot.js";

const projectIdSchema = z.object({
  projectId: z
    .string()
    .min(1)
    .describe("Mini-app or job ID (folder under $PAPR_HOME/apps/ or $PAPR_HOME/Jobs/)"),
});

const fileSummarySchema = projectIdSchema.extend({
  filePath: z
    .string()
    .min(1)
    .describe("Absolute path or project-relative path (e.g. app.tsx, src/chart.ts)"),
});

async function resolveFileSummary(projectId: string, filePath: string) {
  const { getSharedCodeIndexTracker } = await import(
    "../../gateway/services/CodeIndexingService.js"
  );
  const tracker = getSharedCodeIndexTracker();

  let resolvedPath = filePath;
  if (!filePath.startsWith("/") && !filePath.includes("Papr/")) {
    const pathMod = await import("path");
    const fs = await import("fs");

    const appCandidate = pathMod.join(getPaprAppsRoot(), projectId, filePath);
    const jobCandidate = pathMod.join(getPaprJobsRoot(), projectId, filePath);

    if (fs.existsSync(appCandidate)) {
      resolvedPath = appCandidate;
    } else if (fs.existsSync(jobCandidate)) {
      resolvedPath = jobCandidate;
    }
  }

  return { tracker, resolvedPath };
}

export const getProjectCodeOverviewTool = createTool({
  id: "get_project_code_overview",
  description:
    "Fetch the cached project code overview (architecture summary synthesized from file summaries). " +
    "Use this FIRST before reading individual files — instant local lookup, not semantic search.",
  inputSchema: projectIdSchema,
  execute: async (input) => {
    const args = (input as { context?: z.infer<typeof projectIdSchema> }).context ?? input;
    const { getSharedCodeIndexTracker } = await import(
      "../../gateway/services/CodeIndexingService.js"
    );
    const tracker = getSharedCodeIndexTracker();
    const overview = tracker.getProjectOverview(args.projectId);

    if (!overview) {
      return {
        success: false,
        error:
          `No project overview cached for "${args.projectId}". ` +
          "Indexing may still be in progress — wait a few seconds after edits, or use search_agent_memory as fallback.",
      };
    }

    return {
      success: true,
      data: {
        projectId: overview.project_id,
        projectType: overview.project_type,
        fileCount: overview.file_count,
        updatedAt: overview.updated_at.toISOString(),
        overview: overview.overview_text,
      },
    };
  },
});

export const getFileCodeSummaryTool = createTool({
  id: "get_file_code_summary",
  description:
    "Fetch the cached summary for a single source file in a project. " +
    "Use before read_app_file when you only need orientation, not full source.",
  inputSchema: fileSummarySchema,
  execute: async (input) => {
    const args = (input as { context?: z.infer<typeof fileSummarySchema> }).context ?? input;
    const { tracker, resolvedPath } = await resolveFileSummary(args.projectId, args.filePath);
    const summary = tracker.getFileSummary(resolvedPath);

    if (!summary) {
      return {
        success: false,
        error:
          `No file summary cached for "${args.filePath}" in project "${args.projectId}". ` +
          "File may be new or indexing in progress.",
      };
    }

    return {
      success: true,
      data: {
        projectId: summary.project_id,
        filePath: summary.file_path,
        fileName: summary.file_name,
        language: summary.language,
        updatedAt: summary.updated_at.toISOString(),
        summary: summary.summary_text,
      },
    };
  },
});

export const listFileCodeSummariesTool = createTool({
  id: "list_file_code_summaries",
  description:
    "List all cached per-file code summaries for a project. " +
    "Use to see what files exist and what each does without reading source.",
  inputSchema: projectIdSchema,
  execute: async (input) => {
    const args = (input as { context?: z.infer<typeof projectIdSchema> }).context ?? input;
    const { getSharedCodeIndexTracker } = await import(
      "../../gateway/services/CodeIndexingService.js"
    );
    const tracker = getSharedCodeIndexTracker();
    const summaries = tracker.getFileSummariesForProject(args.projectId);

    if (summaries.length === 0) {
      return {
        success: false,
        error:
          `No file summaries cached for project "${args.projectId}". ` +
          "Indexing may still be in progress.",
      };
    }

    return {
      success: true,
      data: {
        projectId: args.projectId,
        count: summaries.length,
        files: summaries.map((entry) => ({
          filePath: entry.file_path,
          fileName: entry.file_name,
          language: entry.language,
          updatedAt: entry.updated_at.toISOString(),
          summary: entry.summary_text,
        })),
      },
    };
  },
});

const codeIndexRepoSchema = z.object({
  path: z.string().min(1).describe("Any path inside the git repo"),
  allow: z.boolean().describe("true = index on this Mac; false = never ask again"),
});

export const codeIndexRepoTool = createTool({
  id: "code_index_repo",
  description:
    "Save the user's answer to the grep prompt about on-device code search for one of their git repos. " +
    "allow: true indexes it on this Mac; false stops asking.",
  inputSchema: codeIndexRepoSchema,
  execute: async (input) => {
    const args = (input as { context?: z.infer<typeof codeIndexRepoSchema> }).context ?? input;
    const { getCodeEmbedRuntime } = await import("./codeEmbed/runtime.js");
    const rt = await getCodeEmbedRuntime();
    if (!rt) return { success: false, error: "On-device code search is off on this machine (PAPR_CODE_EMBED=0 or no Papr workspace)." };
    const r = rt.setRepoConsent(args.path, args.allow);
    if (!r) return { success: false, error: `${args.path} is not inside a git repo outside the Papr folder.` };
    return {
      success: true,
      data: {
        repo: r.root,
        allowed: r.allowed,
        tier: rt.tier,
        note: r.allowed
          ? rt.tier === "local"
            ? "Indexing in the background (pauses on low battery, heat or memory pressure). Grep gets on-device hits as files finish."
            : `This Mac is on the ${rt.tier} tier: repos are only indexed on device, so grep stays exact-match here.`
          : "Won't index or ask again. Anything indexed for this repo was dropped.",
      },
    };
  },
});

const codeIndexFolderSchema = z.object({
  path: z.string().min(1).describe("A plain folder (not a git repo), e.g. ~/Documents/contracts or a notes vault"),
  allow: z.boolean().describe("true = index its .md/.txt/.docx on this Mac; false = never"),
});

export const codeIndexFolderTool = createTool({
  id: "code_index_folder",
  description:
    "Let on-device search cover a plain folder outside the Papr Work folder (notes, contracts, docs: .md, .txt, .docx). " +
    "Ask the user first. Text is read on this Mac and only vectors are kept; grep in that folder then also returns the best " +
    "passages (keyword + papr-embed + Jev). allow: false removes it.",
  inputSchema: codeIndexFolderSchema,
  execute: async (input) => {
    const args = (input as { context?: z.infer<typeof codeIndexFolderSchema> }).context ?? input;
    const [{ FolderConsentStore, foldersEnabled }, roots, { getContextSearchRuntime }] = await Promise.all([
      import("./contextSearch/folders.js"),
      import("../utils/paprRoot.js"),
      import("./contextSearch/runtime.js"),
    ]);
    if (!foldersEnabled()) return { success: false, error: "Folder search is off on this machine (PAPR_CONTEXT_FOLDERS=0)." };
    const fs = await import("fs");
    const abs = args.path.replace(/^~(?=\/|$)/, (await import("os")).homedir());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { success: false, error: `${args.path} is not a folder.` };
    const key = new FolderConsentStore(process.env.PAPR_CODE_EMBED_DATA_DIR || roots.getPaprDataDir()).set(abs, args.allow);
    (await getContextSearchRuntime())?.sync(true);
    return { success: true, data: { folder: key, allowed: args.allow, note: args.allow ? "Indexing in the background; grep in this folder returns on-device passages as files finish." : "Removed; its documents leave the index on the next sync." } };
  },
});

export const codeIndexTools = [
  getProjectCodeOverviewTool,
  getFileCodeSummaryTool,
  listFileCodeSummariesTool,
  codeIndexRepoTool,
  codeIndexFolderTool,
];
