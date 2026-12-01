import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../src/gateway/services/appRuntime/memoryRuntimeClient.js", () => ({
  getCloudAppHostKey: () => "host-secret",
}));
vi.mock("../../src/gateway/utils/cloudApiClient.js", () => ({
  getMemoryServerBaseUrl: () => "https://memory.test",
}));

const { getPublishedBrandStyleTag, injectBrandStyleTag, forgetPublishedBrand } = await import(
  "../../src/gateway/services/appRuntime/cloudAppBrand.js"
);

const ok = (brand: unknown) => async () => Response.json({ brand });

beforeEach(() => forgetPublishedBrand());

describe("published apps get the workspace brand", () => {
  it("asks the memory server with the host key and builds the brand tag", async () => {
    const calls: Array<{ url: string; key: string | null }> = [];
    const tag = await getPublishedBrandStyleTag("ns1", async (url, init) => {
      calls.push({ url, key: new Headers(init.headers).get("X-Cloud-App-Host-Key") });
      return Response.json({ brand: { colors: { primary: "#E0115F" } } });
    });
    expect(calls[0].url).toBe("https://memory.test/v1/cloud/metadata/brand/host?namespace_id=ns1");
    expect(calls[0].key).toBe("host-secret");
    expect(tag).toContain("--brand-primary: #E0115F;");
  });

  it("caches per namespace", async () => {
    const fetcher = vi.fn(ok({ colors: { primary: "#111111" } }));
    await getPublishedBrandStyleTag("ns2", fetcher);
    await getPublishedBrandStyleTag("ns2", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("no brand, an error, or unsafe values mean no tag", async () => {
    expect(await getPublishedBrandStyleTag("a", ok(null))).toBe("");
    expect(await getPublishedBrandStyleTag("b", async () => new Response("", { status: 500 }))).toBe("");
    expect(await getPublishedBrandStyleTag("c", async () => { throw new Error("down"); })).toBe("");
    expect(await getPublishedBrandStyleTag("d", ok({ colors: { primary: "red;}</style><script>" } }))).toBe("");
  });

  it("injects once, before </head>", () => {
    const tag = "<style data-paprwork-brand>:root{}</style>";
    const html = injectBrandStyleTag("<html><head><title>x</title></head></html>", tag);
    expect(html).toContain(`${tag}\n</head>`);
    expect(injectBrandStyleTag(html, tag)).toBe(html);
    expect(injectBrandStyleTag("<p>hi</p>", "")).toBe("<p>hi</p>");
  });
});
