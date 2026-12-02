import { describe, expect, it } from "vitest";
import { discoverText, memoryCommunityApps, rankDiscover, toCommunityApp, type CommunityApp } from "./discover.js";
import { renderAppsCardHtml } from "./appsCard.js";

const app = (slug: string, installs: number, category?: string, ns = "pub"): CommunityApp => ({
  appId: `id-${slug}`, namespaceId: ns, slug, title: slug, installs, category, url: `https://apps.papr.ai/${ns}/${slug}`,
});

describe("papr_discover_apps ranking", () => {
  it("leaves out apps the user already has, most installed first", () => {
    const out = rankDiscover([app("a", 3), app("b", 90), app("c", 40), app("mine", 500)], [{ namespaceId: "pub", slug: "mine" }]);
    expect(out.apps.map((a) => a.slug)).toEqual(["b", "c", "a"]);
    expect(out.view).toBe("discover");
  });

  it("matches owned apps by appId too (installed copies live in another namespace)", () => {
    const out = rankDiscover([app("x", 5)], [{ appId: "id-x", namespaceId: "me", slug: "x-copy" }]);
    expect(out.apps).toEqual([]);
  });

  it("builds category chips by frequency and filters by one", () => {
    const all = [app("a", 1, "Sales"), app("b", 2, "Sales"), app("c", 3, "Research"), app("d", 4)];
    expect(rankDiscover(all, []).categories).toEqual(["Sales", "Research"]);
    expect(rankDiscover(all, [], { category: "sales" }).apps.map((a) => a.slug)).toEqual(["b", "a"]);
  });

  it("caps the list", () => {
    const many = Array.from({ length: 40 }, (_, i) => app(`a${i}`, i));
    expect(rankDiscover(many, []).apps).toHaveLength(24);
    expect(rankDiscover(many, [], { limit: 5 }).apps).toHaveLength(5);
  });

  it("reads Community entries defensively", () => {
    expect(toCommunityApp({ slug: "x" })).toBeNull();
    const a = toCommunityApp({ namespaceId: "n", slug: "s", name: "Scout", catalogHeadline: "Find look-alike customers", catalogCategory: "Sales",
      installCount: 12.7, icon: "<svg viewBox='0 0 1 1'></svg>", shareUrl: "https://apps.papr.ai/n/s", author: "Amir" });
    expect(a).toMatchObject({ title: "Scout", headline: "Find look-alike customers", category: "Sales", installs: 12, author: "Amir" });
    expect(a?.icon).toContain("xmlns");
    expect(toCommunityApp({ namespaceId: "n", slug: "s", icon: "<script>" })?.icon).toBeUndefined();
  });

  it("reads memory's Community list as the caller", async () => {
    let seen: { url: string; token: string | null } | null = null;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, token: new Headers(init.headers).get("X-Session-Token") };
      return new Response(JSON.stringify({ apps: [{ namespaceId: "n", slug: "s", name: "S" }, { bad: true }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await memoryCommunityApps("https://memory.test/", { sessionToken: "tok", userId: "u", subject: "s" }, fake)();
    expect(seen).toEqual({ url: "https://memory.test/v1/cloud/apps/community", token: "tok" });
    expect(out.map((a) => a.slug)).toEqual(["s"]);
  });

  it("has a plain-text answer for hosts without cards", () => {
    expect(discoverText({ view: "discover", apps: [], categories: [] })).toMatch(/papr_build/);
    expect(discoverText(rankDiscover([app("scout", 9)], []))).toContain("scout (9 teams)");
  });
});

describe("apps card", () => {
  it("is one standalone document with both views and no network calls", () => {
    const html = renderAppsCardHtml();
    expect(html).toContain("papr_discover_apps");
    expect(html).toContain("papr_list_apps");
    expect(html).toContain("ui/initialize");
    expect(html).not.toMatch(/fetch\(/);
  });
});
