/**
 * Brand drift for the sleep-cycle steward: values that 2+ recently edited apps set
 * themselves instead of taking them from the workspace brand.
 *
 * Done in code (not left to the agent's bash) so the nightly run always sees it:
 * the agent only decides whether to call suggest_brand_change with these.
 * Reads app CSS only; never edits apps. Old apps with hardcoded colors are not
 * reported: only apps edited in the window count, and only brand-level variables.
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprAppsRoot } from "../../core/utils/paprRoot.js";
import type { BrandTokens } from "../../core/types/brand.js";

export interface BrandDriftCandidate {
  field: "colors.primary" | "colors.accent" | "colors.highlight" | "fonts.heading" | "fonts.body";
  value: string;
  apps: Array<{ appId: string; title: string; source: string }>;
}

const DAY_MS = 86_400_000;
const MAX_APPS = 200;
const MAX_CSS_BYTES = 200_000;

/** CSS variable → brand field. Liquid Glass maps --accent to the brand primary. */
const VAR_FIELD: Record<string, BrandDriftCandidate["field"]> = {
  "--accent": "colors.primary",
  "--brand-primary": "colors.primary",
  "--accent-2": "colors.accent",
  "--brand-accent": "colors.accent",
  "--accent-3": "colors.highlight",
  "--brand-highlight": "colors.highlight",
  "--brand-font-heading": "fonts.heading",
  "--font-heading": "fonts.heading",
  "--brand-font-body": "fonts.body",
  "--font-sans": "fonts.body",
};

/** Papr defaults: never suggested (they are what an unbranded app already has). */
const DEFAULTS = new Set(["#0161e0", "#0ccdff", "#4f46e5", "#0060e0"]);
const SYSTEM_FONT = /^(-apple-system|blinkmacsystemfont|system-ui|"?sf pro|inherit|initial|unset)/i;

const norm = (field: string, v: string) =>
  field.startsWith("colors.") ? v.trim().toLowerCase() : v.trim().replace(/\s+/g, " ").replace(/"/g, "'");

async function appTitle(dir: string, appId: string): Promise<string> {
  try {
    const meta = JSON.parse(await fs.readFile(path.join(dir, "metadata.json"), "utf8")) as { title?: unknown };
    return typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : appId;
  } catch {
    return appId;
  }
}

/** Brand-level values an app's own CSS sets (top-level files only; dist/ skipped). */
async function appValues(dir: string, since: number): Promise<Array<{ field: BrandDriftCandidate["field"]; value: string; source: string }>> {
  const out: Array<{ field: BrandDriftCandidate["field"]; value: string; source: string }> = [];
  const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".css"));
  for (const file of files) {
    const full = path.join(dir, file);
    const st = await fs.stat(full).catch(() => null);
    if (!st || st.mtimeMs < since || st.size > MAX_CSS_BYTES) continue;
    const css = (await fs.readFile(full, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]{1,120})/gi)) {
      const field = VAR_FIELD[m[1].toLowerCase()];
      const value = m[2].trim();
      if (!field || /var\(/i.test(value)) continue;
      if (field.startsWith("colors.") && !/^#[0-9a-f]{3,8}$/i.test(value)) continue;
      if (field.startsWith("fonts.") && SYSTEM_FONT.test(value)) continue;
      out.push({ field, value, source: `${file}: ${m[1]} ${value}` });
    }
  }
  return out;
}

export async function findBrandDrift(brand: BrandTokens | null, opts: { days?: number; now?: number } = {}): Promise<BrandDriftCandidate[]> {
  const root = getPaprAppsRoot();
  const since = (opts.now ?? Date.now()) - (opts.days ?? 7) * DAY_MS;
  const ids = (await fs.readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).slice(0, MAX_APPS);

  const groups = new Map<string, BrandDriftCandidate>();
  for (const appId of ids) {
    const dir = path.join(root, appId);
    const values = await appValues(dir, since);
    if (!values.length) continue;
    const title = await appTitle(dir, appId);
    for (const v of values) {
      const key = `${v.field}|${norm(v.field, v.value)}`;
      const g = groups.get(key) ?? { field: v.field, value: v.value, apps: [] };
      if (!g.apps.some((a) => a.appId === appId)) g.apps.push({ appId, title, source: v.source });
      groups.set(key, g);
    }
  }

  const current = (field: string) => {
    const [a, b] = field.split(".");
    const v = (brand as Record<string, Record<string, unknown> | undefined> | null)?.[a]?.[b];
    return typeof v === "string" ? norm(field, v) : "";
  };
  return [...groups.values()]
    .filter((g) => g.apps.length >= 2)
    .filter((g) => !DEFAULTS.has(g.value.toLowerCase()))
    .filter((g) => current(g.field) !== norm(g.field, g.value))
    .sort((a, b) => b.apps.length - a.apps.length)
    .slice(0, 10);
}

export function formatBrandDriftForSleep(drift: ReadonlyArray<BrandDriftCandidate>): string {
  if (!drift.length) return "_No brand drift: no value is set the same way by 2+ apps edited in the last 7 days._";
  return [
    "Each line is a value 2+ apps edited this week set themselves. For each one that looks like the team's",
    "real brand (not a one-off), call `suggest_brand_change` with these apps as evidence. Never edit the apps.",
    "",
    ...drift.map((d) => `- \`${d.field}\` → \`${d.value}\` in ${d.apps.length} apps: ` +
      d.apps.map((a) => `${a.title} (${a.source})`).join("; ")),
  ].join("\n");
}
