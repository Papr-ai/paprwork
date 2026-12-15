import { describe, expect, it, vi } from "vitest";
import { cleanDomain, httpCommons, ScoutError, scoutErrorMessage, type CommonsCall } from "./companies.js";
import { enrichCompanies, findCompanies, findSummary } from "./companyOps.js";

const rec = (domain: string, extra: Record<string, unknown> = {}) => ({
  source: "batch", stale: false, provisional: false, domain, name: domain.split(".")[0], description: null, uses: [], ...extra,
});

describe("findCompanies", () => {
  it("uses /search with seeds (and filters together), drops the seed, keeps a why", async () => {
    const call = vi.fn<CommonsCall>(async () => ({
      data: { results: [
        { score: 1, why: { seed_overlap: 1 }, record: rec("pinecone.io") },
        { score: 0.8, why: { seed_overlap: 0.4, filters_matched: ["tld"] }, record: rec("weaviate.io") },
      ], pending_seeds: [] },
    }));
    const r = await findCompanies(call, { like: ["https://www.Pinecone.io/"], filters: { tld: "io" }, max_results: 5 });
    const [method, path, body] = call.mock.calls[0];
    expect([method, path]).toEqual(["POST", "/search"]);
    expect(body).toMatchObject({ seeds: ["pinecone.io"], filters: { tld: "io" }, max_results: 5, explain: true });
    expect(r.mode).toBe("lookalike");
    expect(r.companies.map((c) => c.domain)).toEqual(["weaviate.io"]);
    expect(r.companies[0].why).toBe("matches tld"); // one seed: no "% overlap", it would always be meaningless
    expect(r.companies[0]).not.toHaveProperty("description"); // nulls dropped
    expect(findSummary(r)).toContain("weaviate.io");
  });

  it("never prints a % overlap, and with several seeds says how many listed the company", async () => {
    const call = vi.fn<CommonsCall>(async () => ({
      data: { results: [{ score: 1, why: { seed_overlap: 1 }, record: rec("a.io") }, { score: 0.5, why: { seed_overlap: 0.5 }, record: rec("b.io") }] },
    }));
    const one = await findCompanies(call, { like: ["x.io"], max_results: 5 });
    expect(one.companies[0].why).toBeUndefined();
    const many = await findCompanies(call, { like: ["x.io", "y.io"], max_results: 5 });
    expect(many.companies.map((c) => c.why)).toEqual(["similar to 2 of your 2 seeds", "similar to 1 of your 2 seeds"]);
    expect(findSummary(many)).not.toMatch(/%/);
  });

  it("SEED_NOT_FOUND: every seed unknown", async () => {
    const call = vi.fn<CommonsCall>(async () => ({
      data: { results: [], pending_seeds: [] },
      warnings: [{ code: "SEED_NOT_FOUND", path: "/seeds/0", message: "'nope.example' isn't in the release; skipped." },
        { code: "NO_VALID_SEEDS", path: "/seeds", message: "None resolved." }],
      notices: [],
    }));
    const r = await findCompanies(call, { like: ["https://www.nope.example/"], max_results: 5 });
    expect(r).toMatchObject({ status: "SEED_NOT_FOUND", seedsNotFound: ["nope.example"], companies: [] });
    expect(findSummary(r)).toMatch(/^SEED_NOT_FOUND: nope\.example isn't in Scout's dataset/);
  });

  it("NO_LOOKALIKES: seed known, nothing similar", async () => {
    const call = vi.fn<CommonsCall>(async () => ({
      data: { results: [], pending_seeds: [] }, warnings: [],
      notices: [{ code: "NO_LOOKALIKES", path: "/seeds", message: "too few links" }],
    }));
    const r = await findCompanies(call, { like: ["tiny.io"], max_results: 5 });
    expect(r.status).toBe("NO_LOOKALIKES");
    expect(findSummary(r)).toMatch(/^NO_LOOKALIKES:/);
  });

  it("a partly-unknown seed list still returns results, and names the skipped seed", async () => {
    const call = vi.fn<CommonsCall>(async () => ({
      data: { results: [{ score: 1, why: { seed_overlap: 1 }, record: rec("adyen.com") }] },
      warnings: [{ code: "SEED_NOT_FOUND", path: "/seeds/0", message: "'nope.example' isn't in the release; skipped." }],
      notices: [],
    }));
    const r = await findCompanies(call, { like: ["nope.example", "stripe.com"], max_results: 5 });
    expect(r.status).toBeUndefined();
    expect(r.seedsNotFound).toEqual(["nope.example"]);
    expect(findSummary(r)).toContain("Not in Scout's dataset, skipped: nope.example");
  });

  it("reports an alias seed as treated as its canonical domain", async () => {
    const call = vi.fn<CommonsCall>(async () => ({
      data: { results: [{ score: 1, record: rec("osn.com") }] }, warnings: [],
      notices: [{ code: "ALIAS_RESOLVED", path: "/seeds/0", message: "'shahid.mbc.net' is an alias of shahid.net; used shahid.net." }],
    }));
    const r = await findCompanies(call, { like: ["shahid.mbc.net"], max_results: 5 });
    expect(r.aliased).toEqual({ "shahid.mbc.net": "shahid.net" });
    expect(findSummary(r)).toContain("shahid.mbc.net → shahid.net");
  });

  it("a filter-only miss stays a plain 'No matching companies.' with no status", async () => {
    const r = await findCompanies(vi.fn<CommonsCall>(async () => ({ data: { results: [] } })), { filters: { tld: "zz" }, max_results: 5 });
    expect(r.status).toBeUndefined();
    expect(findSummary(r)).toBe("No matching companies.");
  });

  it("uses /filter without seeds and passes exclusions", async () => {
    const call = vi.fn<CommonsCall>(async () => ({ data: { results: [rec("a.ai")], total: 1 } }));
    const r = await findCompanies(call, { filters: { tld: "ai" }, exclude_domains: ["b.ai"], max_results: 10 });
    expect(call.mock.calls[0][1]).toBe("/filter");
    expect(call.mock.calls[0][2]).toMatchObject({ exclude: { ids: ["b.ai"] } });
    expect(r.mode).toBe("filter");
    expect(r.companies[0].domain).toBe("a.ai");
  });

  it("needs seeds or filters", async () => {
    await expect(findCompanies(vi.fn(), { max_results: 10 })).rejects.toBeInstanceOf(ScoutError);
  });

  it("says when seeds are still computing", () => {
    expect(findSummary({ companies: [], mode: "lookalike", pending: ["new.io"] })).toContain("computing");
  });
});

describe("enrichCompanies", () => {
  it("dedupes domains and reports misses", async () => {
    const call = vi.fn<CommonsCall>(async () => ({ data: { results: [rec("weaviate.io", { employees: 120 })], not_found: ["nope.zz"], pending: [] } }));
    const r = await enrichCompanies(call, { domains: ["weaviate.io", "WWW.weaviate.io", "nope.zz"] });
    expect(call.mock.calls[0][2]).toMatchObject({ ids: ["weaviate.io", "nope.zz"] });
    expect(r.companies[0]).toMatchObject({ domain: "weaviate.io", employees: 120 });
    expect(r.notFound).toEqual(["nope.zz"]);
  });
});

describe("transport", () => {
  it("sends auth headers and turns errors into next steps", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ detail: { message: "Unknown filter field 'country'." } }), { status: 422 }));
    const call = httpCommons("https://m.example/", { "X-Session-Token": "t" }, fetchImpl as unknown as typeof fetch);
    await expect(call("POST", "/filter", {})).rejects.toThrow(/Filterable fields today/);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://m.example/v1/commons/filter");
    expect((init.headers as Record<string, string>)["X-Session-Token"]).toBe("t");
  });

  it("maps 501 and 401", () => {
    expect(scoutErrorMessage(501, null)).toMatch(/like/);
    expect(scoutErrorMessage(401, null)).toMatch(/sign-in/i);
  });

  it("cleans domains", () => {
    expect(cleanDomain(" https://www.Example.com/path?x=1 ")).toBe("example.com");
  });
});
