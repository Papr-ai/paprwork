import { describe, expect, it } from "vitest";
import { runApp } from "../../web/chat/BuildCardFrame";

const run = (app: unknown) => ({ runId: "r", chatId: "c", status: "done", progress: { app } }) as never;

describe("runApp: the only app a build card may call", () => {
  it("uses namespaceId/slug, or the app URL on older runs", () => {
    expect(runApp(run({ namespaceId: "ns1", slug: "crm" }))).toEqual({ namespaceId: "ns1", slug: "crm" });
    expect(runApp(run({ url: "https://apps.papr.ai/ns1/crm/" }))).toEqual({ namespaceId: "ns1", slug: "crm" });
  });
  it("no app (Ask Pen, still building) means nothing is allowed", () => {
    expect(runApp(null)).toBeNull();
    expect(runApp(run(null))).toBeNull();
    expect(runApp(run({ url: "not a url" }))).toBeNull();
  });
});
