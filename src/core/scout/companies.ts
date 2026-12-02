/**
 * Scout company data (memory's /v1/commons/*) for agents: Pen tools and the MCP connector share this.
 *
 * Two intents, two tools:
 *   find_companies   → a list of companies: lookalikes of seed domains, structured filters, or both.
 *   enrich_companies → full records for domains the caller already has.
 *
 * Every call goes to memory as the caller (their API key or session), so memory's login, plan
 * limits, rate limits and usage log apply. Results are trimmed before they reach the model: the
 * full record is large and agents keep everything they read in context.
 */
import { z } from "zod";

export const SCOUT_FIELDS_HINT =
  "Filterable fields today: tld, kind, language, name_confidence (high|medium|low), homepage_status, has_text, " +
  "authority, authority_rank, inbound_sites, outbound_sites, lookalike_count. " +
  "A bare value means equals, a list means any-of, ranges use {gte,lte,gt,lt}, {not:[...]} excludes. " +
  "Location, industry and size aren't filterable yet.";

const condition = z.union([
  z.string(), z.number(), z.boolean(),
  z.array(z.union([z.string(), z.number(), z.boolean()])),
  z.record(z.string(), z.unknown()),
]);

export const findCompaniesSchema = z.object({
  like: z.array(z.string().min(3)).max(50).optional()
    .describe("Seed company domains to find lookalikes of, e.g. [\"pinecone.io\"]"),
  filters: z.record(z.string(), condition).optional().describe(SCOUT_FIELDS_HINT),
  exclude_domains: z.array(z.string()).max(1000).optional().describe("Domains to leave out (e.g. ones already found)"),
  max_results: z.number().int().min(1).max(50).optional().default(10),
});
export type FindCompaniesInput = z.infer<typeof findCompaniesSchema>;

export const enrichCompaniesSchema = z.object({
  domains: z.array(z.string().min(3)).min(1).max(100).describe("Company domains, e.g. [\"weaviate.io\"]"),
});
export type EnrichCompaniesInput = z.infer<typeof enrichCompaniesSchema>;

export const FIND_COMPANIES_DESCRIPTION =
  "Find companies from Papr's company dataset. Pass `like` (seed domains) for lookalikes, `filters` for " +
  "structured criteria, or both (lookalikes narrowed by filters). Returns domain, name and match score. " +
  "Free-text descriptions aren't supported yet: give example domains instead. Use enrich_companies for details.";
export const ENRICH_COMPANIES_DESCRIPTION =
  "Get details for companies you already have (by domain): name, description and web authority. " +
  "Location, size, tech used and open roles are returned when known (coverage is still sparse). " +
  "Unknown domains come back in notFound; brand-new ones may be pending.";

/** POST/GET to memory /v1/commons as the caller. Returns parsed JSON or throws ScoutError. */
export type CommonsCall = (method: "GET" | "POST", path: string, body?: unknown) => Promise<unknown>;

export class ScoutError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

export function scoutErrorMessage(status: number, body: unknown): string {
  const d = (body as { detail?: unknown } | null)?.detail;
  const msg = typeof d === "string" ? d
    : d && typeof d === "object" && typeof (d as { message?: unknown }).message === "string" ? (d as { message: string }).message
    : `HTTP ${status}`;
  if (status === 401) return "Papr sign-in is missing or expired. Sign in to Papr and try again.";
  if (status === 429) return `Rate limited by Papr: ${msg}. Wait a moment and retry.`;
  if (status === 501) return "That search isn't available yet. Pass `like` domains or `filters` instead of a description.";
  if (/unknown filter field|unknown_field/i.test(msg)) return `${msg} ${SCOUT_FIELDS_HINT}`;
  return `Scout refused: ${msg}`;
}

/** memory's /v1/commons over fetch with the given auth headers. */
export function httpCommons(baseUrl: string, headers: Record<string, string>, fetchImpl: typeof fetch = fetch): CommonsCall {
  const base = `${baseUrl.replace(/\/$/, "")}/v1/commons`;
  return async (method, path, body) => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { accept: "application/json", "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new ScoutError("Papr is unreachable right now. Try again in a moment.");
    }
    const parsed = await res.json().catch(() => null);
    if (!res.ok) throw new ScoutError(scoutErrorMessage(res.status, parsed), res.status);
    return parsed;
  };
}

export const cleanDomain = (d: string): string =>
  d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "");
