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
export interface FindResult { companies: FoundCompany[]; mode: "lookalike" | "filter"; pending: string[]; release?: string }

function whyLine(why: unknown): string | undefined {
  const w = (why ?? {}) as { seed_overlap?: number | null; filters_matched?: string[]; matched_text?: string | null };
  const parts: string[] = [];
  if (typeof w.seed_overlap === "number") parts.push(`similar to seeds (${Math.round(w.seed_overlap * 100)}% overlap)`);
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
    const d = data(await call("POST", "/search", { ...common, seeds, explain: true }));
    const rows = (d.results as Rec[] | undefined) ?? [];
    return {
      mode: "lookalike",
      pending: (d.pending_seeds as string[] | undefined) ?? [],
      companies: rows
        .map((r): FoundCompany => ({ ...(pick((r.record ?? {}) as Rec, FIND_FIELDS) as FoundCompany), score: r.score as number, why: whyLine(r.why) }))
        .filter((c) => !seeds.includes(String(c.domain))),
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
  if (!r.companies.length) {
    return r.pending.length
      ? `No results yet: ${r.pending.join(", ")} ${r.pending.length === 1 ? "is" : "are"} new to Scout and computing. Try again in a few minutes.`
      : "No matching companies.";
  }
  const lines = r.companies.map((c, i) => `${i + 1}. ${c.name ? `${c.name} (${c.domain})` : c.domain}${c.why ? ` — ${c.why}` : ""}`);
  const tail = r.pending.length ? `\nStill computing: ${r.pending.join(", ")}.` : "";
  return `${r.companies.length} companies (${r.mode}):\n${lines.join("\n")}${tail}`;
}

export function enrichSummary(r: EnrichResult): string {
  const parts = [`${r.companies.length} found`];
  if (r.notFound.length) parts.push(`not found: ${r.notFound.join(", ")}`);
  if (r.pending.length) parts.push(`computing: ${r.pending.join(", ")}`);
  return parts.join("; ");
}
