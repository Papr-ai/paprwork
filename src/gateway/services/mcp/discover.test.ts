import { describe, expect, it } from "vitest";
import { discoverText, memoryCommunityApps, rankDiscover, toCommunityApp, toDiscoverMedia, type CommunityApp } from "./discover.js";
import { appsCardCsp } from "./server.js";
import { renderAppsCardHtml } from "./appsCard.js";

const app = (slug: string, installs: number, category?: string, ns = "pub"): CommunityApp => ({
  appId: `id-${slug}`, namespaceId: ns, slug, title: slug, installs, category, url: `https://apps.papr.ai/${ns}/${slug}`,
});

describe("papr_discover_apps ranking", () => {
  it("shows every app, new ones first, and marks the ones the user has", () => {
    const out = rankDiscover([app("a", 3), app("b", 90), app("c", 40), app("mine", 500)], [{ namespaceId: "pub", slug: "mine" }]);
    expect(out.apps.map((a) => a.slug)).toEqual(["b", "c", "a", "mine"]);
    expect(out.apps.map((a) => a.have)).toEqual([false, false, false, true]);
  });

  it("matches owned apps by appId too (installed copies live in another namespace)", () => {
    const out = rankDiscover([app("x", 5)], [{ appId: "id-x", namespaceId: "me", slug: "x-copy" }]);
    expect(out.apps.map((a) => [a.slug, a.have])).toEqual([["x", true]]);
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

  it("shows only apps approved for AI assistants, asked as the caller, with install counts", async () => {
    const seen: Array<{ url: string; token: string | null }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, token: new Headers(init.headers).get("X-Session-Token") });
      const apps = url.includes("/accessible")
        ? [{ appId: "a1", namespaceId: "n", slug: "s", name: "S" }, { bad: true }]
        : [{ appId: "a1", namespaceId: "n", slug: "s", installCount: 7 }, { appId: "off", namespaceId: "n", slug: "hidden" }];
      return new Response(JSON.stringify({ apps }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await memoryCommunityApps("https://memory.test/", { sessionToken: "tok", userId: "u", subject: "s" }, fake)();
    expect(seen.map((x) => x.url).sort()).toEqual(["https://memory.test/v1/cloud/apps/accessible?scope=community", "https://memory.test/v1/cloud/apps/community"]);
    expect(seen.every((x) => x.token === "tok")).toBe(true);
    expect(out.map((a) => [a.slug, a.installs])).toEqual([["s", 7]]);
  });

  it("an app switched Off (or the kill switch) never shows, even if the public catalog lists it", async () => {
    const fake = (async (url: string) => new Response(JSON.stringify({ apps: url.includes("/accessible") ? [] : [{ appId: "x", namespaceId: "n", slug: "x" }] }), { status: 200 })) as unknown as typeof fetch;
    expect(await memoryCommunityApps("https://m.test", { sessionToken: "t", userId: "u", subject: "s" }, fake)()).toEqual([]);
  });

  it("still works without install counts, and fails closed if approvals can't be read", async () => {
    const ok = (async (url: string) => url.includes("/accessible") ? new Response(JSON.stringify({ apps: [{ appId: "a", namespaceId: "n", slug: "a" }] }), { status: 200 }) : new Response("", { status: 500 })) as unknown as typeof fetch;
    expect((await memoryCommunityApps("https://m.test", { sessionToken: "t", userId: "u", subject: "s" }, ok)()).map((a) => a.installs)).toEqual([0]);
    const down = (async (url: string) => url.includes("/accessible") ? new Response("", { status: 503 }) : new Response(JSON.stringify({ apps: [{ appId: "a", namespaceId: "n", slug: "a" }] }), { status: 200 })) as unknown as typeof fetch;
    await expect(memoryCommunityApps("https://m.test", { sessionToken: "t", userId: "u", subject: "s" }, down)()).rejects.toThrow(/503/);
  });

  it("has a plain-text answer for hosts without cards", () => {
    expect(discoverText({ view: "discover", apps: [], categories: [] })).toMatch(/papr_build_app/);
    expect(discoverText(rankDiscover([app("scout", 9)], []))).toContain("scout (9 teams)");
  });
});

describe("discover listing details", () => {
  it("keeps https listing media only, cover first, light/dark sets intact", () => {
    const m = toDiscoverMedia([
      { kind: "image", role: "gallery", url: "https://memory.papr.ai/v1/cloud/apps/media/n/s/1", alt: "Step one" },
      { kind: "video", role: "cover", url: "https://memory.papr.ai/v1/cloud/apps/media/n/s/0", posterUrl: "https://memory.papr.ai/v1/cloud/apps/media/n/s/0?poster=1", scheme: "dark" },
      { kind: "image", role: "cover", url: "javascript:alert(1)" },
      { kind: "gif", role: "cover", url: "https://x.test/a" },
      { kind: "image", role: "cover", url: "https://x.test/a\" onerror=\"x" },
      null,
    ]);
    expect(m.map((x) => [x.role, x.kind, x.scheme])).toEqual([["cover", "video", "dark"], ["gallery", "image", undefined]]);
    expect(m[0].poster).toContain("poster=1");
    expect(toDiscoverMedia("nope")).toEqual([]);
  });

  it("reads description, schedule, what the visitor connects, and desktop-only", () => {
    const a = toCommunityApp({ namespaceId: "n", slug: "s", description: "Long copy", catalogAutomation: { scheduleLabel: "Every weekday at 8am" },
      catalogRequirements: [{ service: "LinkedIn", credentialScope: "user" }, { service: "OpenAI", credentialScope: "owner" }, { service: "LinkedIn" }],
      catalogRequiresDesktop: true });
    expect(a).toMatchObject({ description: "Long copy", automation: "Every weekday at 8am", needs: ["LinkedIn"], desktop: true });
  });

  it("lets the card load listing pictures from memory's media links", () => {
    expect(appsCardCsp("https://memory-dev.papr.ai").resourceDomains).toEqual(expect.arrayContaining(["https://memory-dev.papr.ai", "https://memory.papr.ai", "https://files.papr.ai"]));
    expect(appsCardCsp("http://localhost:8000").resourceDomains).not.toContain("http://localhost:8000");
  });
});

describe("apps card", () => {
  it("is one standalone document with both views and no network calls", () => {
    const html = renderAppsCardHtml();
    expect(html).toContain("papr_discover_apps");
    expect(html).toContain("papr_list_apps");
    expect(html).toContain("ui/initialize");
    expect(html).not.toMatch(/fetch\(/);
    // Discover: hero + grid with Preview/Get, app page, motion only on hover, no carousel.
    for (const bit of ["dc-hero", "dc-grid", "data-see", "data-get", "appPage(", "onmouseenter", "Show "]) expect(html).toContain(bit);
    expect(html).not.toMatch(/autoplay/);
    expect(html).not.toMatch(/overflow-x:\s*auto/);
  });
});

describe("discover pictures load inside Claude (no Papr session in the card)", () => {
  const caller = { sessionToken: "tok", userId: "u-sign", subject: "s" };
  const media = (n: number) => `https://memory.papr.ai/v1/cloud/apps/media/n/s${n}/0`;

  it("swaps gated media links for the signed storage URL, asked as the caller", async () => {
    const { memoryMediaSigner, signDiscover } = await import("./discover.js");
    const seen: string[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push(`${url}|${(init.headers as Record<string, string>)["X-Session-Token"]}`);
      if (url.includes("/s2/")) return new Response(null, { status: 404 });
      return new Response(null, { status: 302, headers: { location: `https://storage.googleapis.com/b/${url.endsWith("poster=1") ? "p" : "v"}` } });
    }) as typeof fetch;
    const r = await signDiscover({ view: "discover", categories: [], apps: [
      { ...app("a", 1), media: [{ kind: "video", role: "cover", url: media(1), poster: `${media(1)}?poster=1` }] },
      { ...app("b", 1), media: [{ kind: "image", role: "cover", url: media(2) }] },
      { ...app("c", 1), media: [{ kind: "image", role: "cover", url: "https://files.papr.ai/x.jpg" }] },
    ] }, memoryMediaSigner(caller, fake));
    expect(r.apps[0].media?.[0]).toMatchObject({ kind: "video", url: "https://storage.googleapis.com/b/v", poster: "https://storage.googleapis.com/b/p" });
    expect(r.apps[1].media).toEqual([]); // not viewable → card shows the app tile, never a blank box
    expect(r.apps[2].media?.[0].url).toBe("https://files.papr.ai/x.jpg"); // already public: untouched
    expect(seen.every((s) => s.endsWith("|tok"))).toBe(true);
  });

  it("a video it can't load still shows its poster", async () => {
    const { memoryMediaSigner, signDiscover } = await import("./discover.js");
    const fake = (async (url: string) => url.endsWith("poster=1")
      ? new Response(null, { status: 302, headers: { location: "https://storage.googleapis.com/b/p2" } })
      : new Response(null, { status: 404 })) as typeof fetch;
    const r = await signDiscover({ view: "discover", categories: [], apps: [{ ...app("v", 1), media: [{ kind: "video", role: "cover", url: media(9), poster: `${media(9)}?poster=1` }] }] },
      memoryMediaSigner({ ...caller, userId: "u-poster" }, fake));
    expect(r.apps[0].media?.[0]).toMatchObject({ kind: "image", url: "https://storage.googleapis.com/b/p2" });
  });

  it("the card keeps the app tile under every picture and lifts on hover", () => {
    const html = renderAppsCardHtml();
    expect(html).toContain('<span class="dc-ph">');
    expect(html).toMatch(/\.dc-hit:hover \.dc-pic>img/);
    expect(html).toMatch(/prefers-reduced-motion/);
  });
});

describe("discover pictures come from the memory server that listed them", () => {
  it("rewrites the public media host to the connector's memory (dev lists prod-host links)", async () => {
    const { onMemory, memoryMediaSigner } = await import("./discover.js");
    expect(onMemory("https://memory.papr.ai/v1/cloud/apps/media/n/s/0?poster=1", "https://memory-dev.run.app/"))
      .toBe("https://memory-dev.run.app/v1/cloud/apps/media/n/s/0?poster=1");
    expect(onMemory("https://files.papr.ai/x.jpg", "https://memory-dev.run.app")).toBe("https://files.papr.ai/x.jpg");
    let asked = "";
    const fake = (async (url: string) => { asked = url; return new Response(null, { status: 302, headers: { location: "https://storage.googleapis.com/b/x" } }); }) as typeof fetch;
    const out = await memoryMediaSigner({ sessionToken: "t", userId: "u-dev", subject: "s" }, fake, "https://memory-dev.run.app")("https://memory.papr.ai/v1/cloud/apps/media/n/dev-only/0");
    expect(asked).toBe("https://memory-dev.run.app/v1/cloud/apps/media/n/dev-only/0");
    expect(out).toBe("https://storage.googleapis.com/b/x");
  });
});
