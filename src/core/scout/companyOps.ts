/** The two Scout operations, shaped for an agent's context window. */
import {
  cleanDomain, type CommonsCall, type EnrichCompaniesInput, type FindCompaniesInput, ScoutError,
} from "./companies.js";

const FIND_FIELDS = ["domain", "name", "description", "authority"];
const ENRICH_FIELDS = [
  "domain", "name", "description", "country", "state", "city", "industry", "size_band", "employees",
  "authority", "uses", "open_jobs",
];

type Rec = Record<string, unknown>;
const data = (body: unknown): Rec => ((body as { data?: Rec } | null)?.data ?? {}) as Rec;

/** Drop empty values so the model reads only what's known. */
export function compact(rec: Rec): Rec {
  const out: Rec = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v === null || v === undefined || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

function pick(record: Rec, fields: string[]): Rec {
  const out: Rec = {};
  for (const f of fields) if (f in record) out[f] = record[f];
  if (record.stale === true) out.stale = true;
  if (record.provisional === true) out.provisional = true;
  return compact(out);
}

export interface FoundCompany { domain: string; name?: string; score?: number; why?: string; [k: string]: unknown }
/** Why a lookalike search came back empty, so an agent can tell "unknown company" from "nothing similar" from "no match for your filters". */
export type FindStatus = "SEED_NOT_FOUND" | "NO_LOOKALIKES";
export interface FindResult {
  companies: FoundCompany[]; mode: "lookalike" | "filter"; pending: string[]; release?: string;
  /** Set only when there are no companies and we know why. */
  status?: FindStatus;
  /** Seeds Commons doesn't know (skipped). Can be non-empty even when companies is not. */
  seedsNotFound?: string[];
  /** Seeds that were an alias of another domain: { shahid.mbc.net: "shahid.net" }. */
  aliased?: Record<string, string>;
}

type Msg = { code?: string; path?: string; message?: string };
const msgs = (body: unknown, key: "warnings" | "notices"): Msg[] => {
  const v = (body as Record<string, unknown> | null)?.[key];
  return Array.isArray(v) ? (v as Msg[]) : [];
};

/** Seeds the server skipped (SEED_NOT_FOUND), by their position in the request. */
function seedsNotFound(warnings: Msg[], seeds: string[]): string[] {
  const out = warnings.filter((w) => w.code === "SEED_NOT_FOUND").map((w) => {
    const i = Number(/^\/seeds\/(\d+)$/.exec(w.path ?? "")?.[1]);
    return Number.isInteger(i) && seeds[i] ? seeds[i] : (/^'(.+?)' isn't/.exec(w.message ?? "")?.[1] ?? "");
  }).filter(Boolean);
  return [...new Set(out)];
}

function aliasMap(notices: Msg[], seeds: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of notices) {
    if (n.code !== "ALIAS_RESOLVED") continue;
    const m = /^'(.+?)' is an alias of (\S+?);/.exec(n.message ?? "");
    const i = Number(/^\/seeds\/(\d+)$/.exec(n.path ?? "")?.[1]);
    const from = Number.isInteger(i) && seeds[i] ? seeds[i] : m?.[1];
    if (from && m?.[2]) out[from] = m[2];
  }
  return out;
}

/**
 * "% overlap" means nothing with one seed (it's always 100%), so say nothing then. With several seeds, say how many of
 * them listed this company.
 */
function whyLine(why: unknown, seedCount: number): string | undefined {
  const w = (why ?? {}) as { seed_overlap?: number | null; filters_matched?: string[]; matched_text?: string | null };
  const parts: string[] = [];
  if (seedCount > 1 && typeof w.seed_overlap === "number") {
    const n = Math.max(1, Math.round(w.seed_overlap * seedCount));
    parts.push(`similar to ${n} of your ${seedCount} seeds`);
  }
  if (w.filters_matched?.length) parts.push(`matches ${w.filters_matched.join(", ")}`);
  if (w.matched_text) parts.push(`"${w.matched_text.slice(0, 120)}"`);
  return parts.length ? parts.join("; ") : undefined;
}

export async function findCompanies(call: CommonsCall, input: FindCompaniesInput): Promise<FindResult> {
  const seeds = (input.like ?? []).map(cleanDomain).filter(Boolean);
  const filters = input.filters ?? {};
  if (!seeds.length && !Object.keys(filters).length) {
    throw new ScoutError("Give `like` (example company domains) or `filters`.", 400);
  }
  const max = input.max_results ?? 10;
  const exclude = (input.exclude_domains ?? []).map(cleanDomain).filter(Boolean);
  const common = { filters, max_results: max, fields: FIND_FIELDS, ...(exclude.length ? { exclude: { ids: exclude } } : {}) };
  if (seeds.length) {
    const body = await call("POST", "/search", { ...common, seeds, explain: true });
    const d = data(body);
    const rows = (d.results as Rec[] | undefined) ?? [];
    const warnings = msgs(body, "warnings");
    const notFound = seedsNotFound(warnings, seeds);
    const aliased = aliasMap(msgs(body, "notices"), seeds);
    const companies = rows
      .map((r): FoundCompany => ({ ...(pick((r.record ?? {}) as Rec, FIND_FIELDS) as FoundCompany), score: r.score as number, why: whyLine(r.why, seeds.length) }))
      .filter((c) => !seeds.includes(String(c.domain)));
    const pending = (d.pending_seeds as string[] | undefined) ?? [];
    let status: FindStatus | undefined;
    if (!companies.length && !pending.length) {
      if (notFound.length >= seeds.length) status = "SEED_NOT_FOUND";
      else if (msgs(body, "notices").some((n) => n.code === "NO_LOOKALIKES")) status = "NO_LOOKALIKES";
    }
    return {
      mode: "lookalike", pending, companies,
      ...(status ? { status } : {}),
      ...(notFound.length ? { seedsNotFound: notFound } : {}),
      ...(Object.keys(aliased).length ? { aliased } : {}),
    };
  }
  const d = data(await call("POST", "/filter", common));
  const rows = ((d.results ?? d.records) as Rec[] | undefined) ?? [];
  return {
    mode: "filter",
    pending: [],
    companies: rows.map((r) => pick(((r.record ?? r) as Rec), FIND_FIELDS)) as FoundCompany[],
  };
}

export interface EnrichResult { companies: Rec[]; notFound: string[]; pending: string[] }

export async function enrichCompanies(call: CommonsCall, input: EnrichCompaniesInput): Promise<EnrichResult> {
  const ids = [...new Set(input.domains.map(cleanDomain).filter(Boolean))];
  if (!ids.length) throw new ScoutError("Give at least one company domain.", 400);
  const d = data(await call("POST", "/entities", { ids, fields: ENRICH_FIELDS }));
  return {
    companies: ((d.results as Rec[] | undefined) ?? []).map((r) => pick(r, ENRICH_FIELDS)),
    notFound: (d.not_found as string[] | undefined) ?? [],
    pending: (d.pending as string[] | undefined) ?? [],
  };
}

/** Short readable summary; the structured result goes alongside it. */
export function findSummary(r: FindResult): string {
  const missed = r.seedsNotFound?.length ? `\nNot in Scout's dataset, skipped: ${r.seedsNotFound.join(", ")}.` : "";
  const aliased = r.aliased ? `\nTreated as: ${Object.entries(r.aliased).map(([a, c]) => `${a} → ${c}`).join(", ")}.` : "";
  if (!r.companies.length) {
    if (r.pending.length) {
      return `No results yet: ${r.pending.join(", ")} ${r.pending.length === 1 ? "is" : "are"} new to Scout and computing. Try again in a few minutes.${missed}`;
    }
    if (r.status === "SEED_NOT_FOUND") {
      return `SEED_NOT_FOUND: ${r.seedsNotFound?.join(", ")} ${r.seedsNotFound?.length === 1 ? "isn't" : "aren't"} in Scout's dataset, so there are no lookalikes. ` +
        "Check the domain (try the company's main domain, not a regional or marketing one) or use different seeds.";
    }
    if (r.status === "NO_LOOKALIKES") {
      return "NO_LOOKALIKES: these companies are in the dataset but have too few links to other sites to find similar companies. " +
        `Try a larger, better-known seed in the same space.${missed}${aliased}`;
    }
    return `No matching companies.${missed}${aliased}`;
  }
  const lines = r.companies.map((c, i) => `${i + 1}. ${c.name ? `${c.name} (${c.domain})` : c.domain}${c.why ? ` — ${c.why}` : ""}`);
  const tail = r.pending.length ? `\nStill computing: ${r.pending.join(", ")}.` : "";
  return `${r.companies.length} companies (${r.mode}):\n${lines.join("\n")}${tail}${missed}${aliased}`;
}

export function enrichSummary(r: EnrichResult): string {
  const parts = [`${r.companies.length} found`];
  if (r.notFound.length) parts.push(`not found: ${r.notFound.join(", ")}`);
  if (r.pending.length) parts.push(`computing: ${r.pending.join(", ")}`);
  return parts.join("; ");
}
