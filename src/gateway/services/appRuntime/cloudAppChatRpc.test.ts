import { describe, expect, it } from "vitest";
import { toCatalogEntry } from "./cloudAppChatRpc.js";

describe("chat screen catalog on the web", () => {
  it("maps a community app to the desktop Discover shape, opening the live app", () => {
    const e = toCatalogEntry({ namespaceId: "ns", slug: "crm", name: "CRM", appId: "a1", codeAccess: "install", publisherUserId: "u1" } as never, "u1");
    expect(e).toMatchObject({ catalogId: "cloud:a1", source: "cloud", name: "CRM", liveUrl: "/ns/crm/", codeInstallable: true, liveViewable: true, isOwned: true });
  });
  it("apps whose code isn't shared are not Discover picks", () => {
    expect(toCatalogEntry({ namespaceId: "ns", slug: "x", name: "X" } as never).codeInstallable).toBe(false);
  });
});
