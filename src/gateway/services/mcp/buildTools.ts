/**
 * Build tools: ask Pen in Papr Cloud to build or change an app or job, from Claude.
 *
 * Same engine as Pen SMS: memory's background agent runs (POST /v1/cloud/agent-runs). The run
 * happens in Papr Cloud's sandbox (not inside this request), so it isn't cut at the request
 * timeout. The card follows the run by itself (papr_build_card_status, app-only), so Claude doesn't
 * poll: one card per run, not one per check. Runs spend the user's own credits.
 */
import { z } from "zod";
import { appsPublicUrl } from "./config.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { McpCaller } from "./auth.js";
import { SESSION_LOST, withSessionRetry } from "./sessionRetry.js";

export interface BuildProgress {
  say?: string;
  items?: { kind: string; label: string; detail?: string }[];
  looks?: { files?: number; searches?: number };
  helper?: string | null;
  plan?: { text: string; status: string }[] | null;
  app?: { title?: string; appId?: string; slug?: string; url?: string; published?: boolean } | null;
  /** Pen's ask_user question (memory services/agent_runs/progress.py). */
  ask?: { question: string; options: string[]; recommended?: number | null } | null;
}

export interface BuildRun {
  runId: string;
  chatId: string;
  status: "running" | "needs_input" | "done" | "failed" | string;
  message?: string;
  error?: string | null;
  progress?: BuildProgress | null;
  startedAt?: string | null;
}

/** The live build page on this environment's app host (signed in; the starter, or Contributor+ on the app). */
export function buildPageUrl(runId: string, base = process.env.PAPR_BUILD_PAGE_BASE || `${appsPublicUrl()}/build`): string {
  return `${base.replace(/\/$/, "")}/${runId}`;
}

export interface BuildApi {
  start(prompt: string, chatId?: string): Promise<BuildRun>;
  get(runId: string): Promise<BuildRun>;
}

export class BuildError extends Error {}

export function memoryBuildApi(memoryBaseUrl: string, caller: McpCaller, fetchImpl: typeof fetch = fetch): BuildApi {
  const base = `${memoryBaseUrl.replace(/\/$/, "")}/v1/cloud/agent-runs`;
  const call = async (url: string, init: RequestInit = {}): Promise<BuildRun> => {
    let res: Response;
    try {
      res = await withSessionRetry(caller, (session) =>
        fetchImpl(url, {
          ...init,
          headers: { accept: "application/json", "content-type": "application/json", "X-Session-Token": session },
          signal: AbortSignal.timeout(20_000),
        }),
      );
    } catch {
      throw new BuildError("Papr is unreachable right now. Try again in a moment.");
    }
    const body = (await res.json().catch(() => null)) as (BuildRun & { detail?: { message?: string } }) | null;
    if (res.status === 404) throw new BuildError("No such build. Start a new one with papr_build_app.");
    if (res.status === 429) throw new BuildError("Too many builds started in a minute. Wait a moment and try again.");
    if (res.status === 401) throw new BuildError(SESSION_LOST);
    if (!res.ok || !body) throw new BuildError(body?.detail?.message ?? `Papr returned HTTP ${res.status}.`);
    return body;
  };
  return {
    start: (prompt, chatId) => call(base, { method: "POST", body: JSON.stringify({ prompt, ...(chatId ? { chatId } : {}) }) }),
    get: (runId) => call(`${base}/${encodeURIComponent(runId)}`),
  };
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ isError: true, ...text(e instanceof Error ? e.message : "Something went wrong.") });

/** What Claude reads back about a run, in plain words. */
export function runText(r: BuildRun): string {
  if (r.status === "running") {
    const said = r.progress?.say?.trim();
    const made = r.progress?.items?.length ?? 0;
    return `Pen is still working (build ${r.runId})${said ? `: "${said}"` : "."}${made ? ` ${made} thing${made === 1 ? "" : "s"} made so far.` : ""} The card in the chat updates by itself; don't check again unless the user asks.`;
  }
  if (r.status === "done") return r.message?.trim() || "Pen finished.";
  if (r.status === "needs_input") {
    const a = r.progress?.ask;
    const q = a?.question && a.options?.length
      ? `Pen has a question: ${a.question}\n` + a.options.map((o, i) => `- ${o}${i === a.recommended ? " (Pen's pick)" : ""}`).join("\n") +
        "\n- Or their own answer, in their own words"
      : r.message?.trim() || "Pen needs more information.";
    return `${q}\n(The card shows these as buttons. Show them to the user, then call papr_build_app with their answer and chatId ${r.chatId}.)`;
  }
  return `The build didn't finish${r.error ? `: ${r.error}` : "."} You can try again with papr_build_app.`;
}

export interface BuildToolsOptions {
  /** ui:// resource of the build card; hosts without MCP Apps ignore it and read the text. */
  cardUri?: string;
}

export function registerBuildTools(server: McpServer, api: BuildApi, opts: BuildToolsOptions = {}): void {
  const card = opts.cardUri ? { _meta: { ui: { resourceUri: opts.cardUri } } } : {};
  // kind tells the card and the watch page whether to expect an app or an answer.
  const startPen = (kind: "build" | "ask") => async (args: { request: string; chatId?: string }) => {
    try {
      const run = await api.start(args.request, args.chatId);
      const watch = buildPageUrl(run.runId) + (kind === "ask" ? "?k=ask" : "");
      return {
        ...text(
          `Pen started (run ${run.runId}). It usually takes a few minutes. The card above updates live by itself and shows ` +
            `the result when Pen finishes, so end your turn now: tell the user in one short line that Pen is working and they can ` +
            `keep chatting. Don't call papr_build_status to poll; call it only if the user asks how it's going. ` +
            `Watch it on the web: ${watch}`,
        ),
        structuredContent: { runId: run.runId, chatId: run.chatId, status: run.status, kind, startedAt: run.startedAt ?? new Date().toISOString(), buildUrl: watch },
      };
    } catch (e) {
      return fail(e);
    }
  };
  const penInput = z.object({
    request: z.string().min(1).max(8000).describe("What you want, in the user's words, with any details they gave"),
    chatId: z.string().regex(/^claude-[A-Za-z0-9_-]{1,72}$/).optional().describe("Continue an earlier conversation with Pen"),
  });

  server.registerTool(
    "papr_build_app",
    {
      title: "Apps · Build or change an app",
      description:
        "Have Pen, Papr's agent, build or change a real Papr app with a UI that lives in Papr and can be shared, e.g. \"build a CRM for my leads\" " +
        "or \"add a due-date column to Tasks\". Pen creates the app's UI, database and jobs and publishes it; it takes several minutes. To give a UI " +
        "to a database or jobs you built with the Database/Automations tools, name that app in request. Returns right away with a live card " +
        "that follows the build by itself (don't poll). Uses the user's Papr credits: confirm with the user first. Pass chatId to continue. " +
        "Pen picks sensible defaults (look, layout), so gather what only the user knows BEFORE calling: what it's for, what to track or show, " +
        "who uses it, which data or account. Ask in one short message if missing; don't ask about colors or styling. " +
        "If the result is needs_input, show the user Pen's question and options plus 'or tell me in your own words', then call again with " +
        "their answer and the same chatId.",
      inputSchema: penInput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      ...card,
    },
    startPen("build"),
  );

  server.registerTool(
    "papr_ask_pen",
    {
      title: "Ask Pen · Research and multi-step work",
      description:
        "Ask Pen, Papr's agent, to do work no single Papr tool covers: research a topic or company, search the user's Papr memory, " +
        "run and combine several jobs, or any multi-step task in Papr Cloud. Not for building apps (use papr_build_app) and not for one " +
        "query, write or job run (use the Database/Automations tools). Returns right away with a live card that follows the run (don't poll). " +
        "Uses the user's Papr credits: confirm with the user first. Pass chatId to continue a conversation with Pen.",
      inputSchema: penInput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      ...card,
    },
    startPen("ask"),
  );

  const status = async (args: { runId: string }) => {
    try {
      const run = await api.get(args.runId);
      return { ...text(runText(run)), structuredContent: { ...run } };
    } catch (e) {
      return fail(e);
    }
  };
  const runIdInput = z.object({ runId: z.string().regex(/^[a-f0-9]{32}$/) });

  // For Claude: plain text only, no card. A card here drew a new copy of the build card on every check.
  server.registerTool(
    "papr_build_status",
    {
      title: "Pen · Run status",
      description:
        "Check a Pen run started with papr_build_app or papr_ask_pen, only when the user asks how it's going. " +
        "Don't poll: the card already updates live and shows the result.",
      inputSchema: runIdInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    status,
  );

  // For the card only (hidden from the model): the card polls this to follow the run.
  if (opts.cardUri) {
    server.registerTool(
      "papr_build_card_status",
      {
        title: "Pen · Card refresh",
        description: "Used by the build card to refresh itself.",
        inputSchema: runIdInput,
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { resourceUri: opts.cardUri, visibility: ["app"] } },
      },
      status,
    );
  }
}
