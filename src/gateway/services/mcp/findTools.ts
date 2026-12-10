/**
 * papr_find_tools: "which of my Papr apps can do X?" across every app the user can open.
 *
 * memory ranks each app's card views, backend actions and jobs by meaning
 * (POST /v1/cloud/apps/accessible/tools/search, vectors stored at publish). If memory is
 * unreachable we rank the loaded catalog by words, so the tool never just fails.
 * Each hit says which Papr tool to call next, with its arguments.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { McpCaller } from "./auth.js";
import type { AppToolSpec } from "./appTools.js";
import type { AppScope, ClaudeApp } from "./catalog.js";

export interface ToolHit {
  namespaceId: string;
  slug: string;
  app: string;
  kind: "card" | "action" | "job";
  name: string;
  title: string;
  description?: string;
  score: number;
  /** "community" = a public Community app, not one of the user's own. */
  catalogScope?: string;
}

export type FindToolsFn = (query: string, limit: number, scope?: AppScope) => Promise<ToolHit[]>;

export function memoryFindTools(memoryBaseUrl: string, caller: McpCaller, fetchImpl: typeof fetch = fetch): FindToolsFn {
  return async (query, limit, scope = "mine") => {
    const res = await fetchImpl(`${memoryBaseUrl.replace(/\/$/, "")}/v1/cloud/apps/accessible/tools/search`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "X-Session-Token": caller.sessionToken },
      body: JSON.stringify({ query, limit, ...(scope !== "mine" ? { scope } : {}) }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return ((await res.json()) as { results?: ToolHit[] }).results ?? [];
  };
}

const words = (s: string): Set<string> =>
  new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2).map((w) => w.replace(/s$/, "")));

/** Fallback: word overlap over the catalog we already have. */
export function rankLocally(query: string, apps: ClaudeApp[], appTitle: (a: ClaudeApp) => string, limit: number): ToolHit[] {
  const q = words(query);
  if (!q.size) return [];
  const out: ToolHit[] = [];
  const add = (app: ClaudeApp, kind: ToolHit["kind"], name: string, title: string, text: string) => {
    const w = words(`${appTitle(app)} ${title} ${text}`);
    const score = [...q].filter((x) => w.has(x)).length / q.size;
    if (score > 0) out.push({ namespaceId: app.namespaceId, slug: app.slug, app: appTitle(app), kind, name, title, ...(text ? { description: text.slice(0, 300) } : {}), score });
  };
  for (const app of apps) {
    for (const [view, v] of Object.entries(app.cards.views)) add(app, "card", view, v.title ?? view, [v.description, v.whenToUse, ...(v.examples ?? [])].filter(Boolean).join(" "));
    for (const a of app.actions ?? []) add(app, "action", a.name, a.name, a.description ?? "");
    for (const j of app.jobs ?? []) add(app, "job", j.id, j.name, "");
    if (!Object.keys(app.cards.views).length && !app.actions?.length && !app.jobs?.length) add(app, "card", "", appTitle(app), app.description ?? "");
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** What Claude calls next for a hit. */
export function nextStep(hit: ToolHit, tools: AppToolSpec[]): { tool: string; args: Record<string, unknown> } {
  const ref = { namespaceId: hit.namespaceId, slug: hit.slug };
  const own = tools.filter((t) => t.app.namespaceId === hit.namespaceId && t.app.slug === hit.slug);
  if (hit.kind === "job") return { tool: "papr_run_job", args: { ...ref, jobId: hit.name } };
  const card = hit.kind === "card" ? own.find((t) => t.view === hit.name) : own.find((t) => t.spec.action === hit.name);
  if (card) return { tool: card.name, args: {} };
  // Search-first: one generic tool opens any app's card, on the view that matched.
  return { tool: "papr_open_app", args: hit.kind === "card" && hit.name ? { ...ref, view: hit.name } : ref };
}

export function registerFindToolsTool(
  server: McpServer,
  deps: {
    find?: FindToolsFn;
    apps: ClaudeApp[];
    tools: AppToolSpec[];
    appTitle: (a: ClaudeApp) => string;
    /** Listed connector: drop hits it can't open. */
    allowed?: (ref: { namespaceId: string; slug: string }) => boolean;
  },
): void {
  server.registerTool(
    "papr_find_tools",
    {
      title: "Find a Papr tool",
      description:
        "Find which Papr app can do something (\"move a deal to the next stage\", \"send the weekly digest\"), by meaning. " +
        "Searches the user's own and team apps by default; scope \"community\" searches public Papr Community apps they can use too. " +
        "Returns the app, what it does, and the Papr tool to call next with its arguments.",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe("What the user wants done, in their words"),
        limit: z.number().int().min(1).max(20).optional(),
        scope: z
          .enum(["mine", "community", "all"])
          .optional()
          .describe("mine (default): the user's own and team apps. community: public Papr Community apps. all: both."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const limit = args.limit ?? 6;
      const scope = args.scope ?? "mine";
      let hits: ToolHit[] = [];
      try {
        hits = deps.find ? await deps.find(args.query, limit, scope) : scope === "community" ? [] : rankLocally(args.query, deps.apps, deps.appTitle, limit);
      } catch (err) {
        console.warn("[mcp] tool search fell back to words:", (err as Error).message.slice(0, 120));
        hits = scope === "community" ? [] : rankLocally(args.query, deps.apps, deps.appTitle, limit);
      }
      if (deps.allowed) hits = hits.filter((h) => deps.allowed!(h));
      const rows = hits.map((h) => ({ ...h, next: nextStep(h, deps.tools) }));
      const text = rows.length
        ? rows.map((r) => `- ${r.app}${r.catalogScope === "community" ? " (Papr Community)" : ""} · ${r.title} (${r.kind})${r.description ? `: ${r.description}` : ""}\n  call: ${r.next.tool} ${JSON.stringify(r.next.args)}`).join("\n")
        : scope === "community"
          ? "No Papr Community app does that. Offer papr_build_app to make one."
          : deps.apps.length
            ? "None of the user's Papr apps does that yet. Try scope \"community\" for public Papr apps, or offer papr_build_app to make one."
            : "The user has no Papr apps yet. Try scope \"community\" for public Papr apps, or offer papr_build_app to make one.";
      return { content: [{ type: "text", text }], structuredContent: { results: rows } };
    },
  );
}
