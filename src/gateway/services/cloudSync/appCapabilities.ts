/**
 * What a published app can do, sent with the publish-completion record (memory stores it
 * on the publish record). mcp.papr.ai then lists every app and its tools from one memory
 * call, instead of fetching dist/cards/cards.json from each app's repo (~45s cold).
 *
 *   cards    dist/cards/cards.json (views Claude can open as cards)
 *   actions  backend/manifest.json actions (name, description, effect, input)
 *   jobs     jobs linked to the app (id, name, needs the desktop)
 *
 * Best effort: anything unreadable is left out; null when the app has nothing to say.
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprRoot } from "../../../core/utils/paprRoot.js";

export interface AppCapabilities {
  version: 1;
  summary?: string;
  whenToUse?: string;
  examples?: string[];
  cards?: unknown;
  actions?: Array<{ name: string; description?: string; effect?: string; runsOn?: string; input?: unknown }>;
  jobs?: Array<{ id: string; name: string; needsDesktop?: boolean }>;
}

async function readJson(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

export interface CapabilityJob {
  id: string;
  name: string;
  executionCapability?: string;
}

export function capabilitiesFrom(cards: unknown, backend: unknown, jobs: CapabilityJob[]): AppCapabilities | null {
  const caps: AppCapabilities = { version: 1 };
  const c = cards as { views?: unknown; summary?: unknown; whenToUse?: unknown; examples?: unknown; app?: unknown } | null;
  const hasViews = !!c && typeof c === "object" && !!c.views && typeof c.views === "object" && Object.keys(c.views).length > 0;
  if (c && typeof c === "object" && (hasViews || (c.app && typeof c.app === "object"))) {
    caps.cards = c;
    if (typeof c.summary === "string") caps.summary = c.summary;
    if (typeof c.whenToUse === "string") caps.whenToUse = c.whenToUse;
    if (Array.isArray(c.examples)) caps.examples = c.examples.filter((e): e is string => typeof e === "string");
  }
  const actions = (backend as { actions?: Record<string, Record<string, unknown>> } | null)?.actions;
  if (actions && typeof actions === "object") {
    caps.actions = Object.entries(actions)
      .filter(([, a]) => a && typeof a === "object")
      .map(([name, a]) => ({
        name,
        ...(typeof a.description === "string" ? { description: a.description } : {}),
        ...(typeof a.effect === "string" ? { effect: a.effect } : {}),
        ...(typeof a.runsOn === "string" ? { runsOn: a.runsOn } : {}),
        ...(a.input && typeof a.input === "object" ? { input: a.input } : {}),
      }));
    if (!caps.actions.length) delete caps.actions;
  }
  if (jobs.length) {
    caps.jobs = jobs.slice(0, 40).map((j) => ({
      id: j.id,
      name: j.name || j.id,
      ...(j.executionCapability === "local-only" ? { needsDesktop: true } : {}),
    }));
  }
  return Object.keys(caps).length > 1 ? caps : null;
}

export async function buildAppCapabilities(appId: string, paprDir?: string): Promise<AppCapabilities | null> {
  try {
    const appDir = path.join(paprDir ?? getPaprRoot(), "apps", appId);
    const [cards, backend] = await Promise.all([
      readJson(path.join(appDir, "dist", "cards", "cards.json")),
      readJson(path.join(appDir, "backend", "manifest.json")),
    ]);
    let jobs: CapabilityJob[] = [];
    try {
      const { getJobsService } = await import("../JobsService.js");
      jobs = (await getJobsService().listJobs({ appId })).map((j) => ({
        id: j.id,
        name: j.name,
        executionCapability: j.executionCapability,
      }));
    } catch {
      // Jobs service not up (tests, early boot): publish without them.
    }
    return capabilitiesFrom(cards, backend, jobs);
  } catch {
    return null;
  }
}
