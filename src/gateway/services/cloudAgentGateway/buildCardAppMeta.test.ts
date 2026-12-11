import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appIdsInArgs, readAppMeta } from "./buildCardAppMeta.js";

const ID = "14da2357-abe9-4024-8b8c-47504e02a9c4";
describe("build card app meta", () => {
  it("finds app ids in appId and file paths", () => {
    expect(appIdsInArgs({ appId: ID })).toEqual([ID]);
    expect(appIdsInArgs({ path: `/x/Papr/apps/${ID}/app.ts` })).toEqual([ID]);
    expect(appIdsInArgs({ query: "nothing" })).toEqual([]);
  });
  it("reads title and a usable icon from metadata.json", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "bc-"));
    mkdirSync(path.join(home, "apps", ID), { recursive: true });
    writeFileSync(path.join(home, "apps", ID, "metadata.json"), JSON.stringify({ title: "Client Tier Tracker", icon: '<svg viewBox="0 0 24 24"></svg>' }));
    expect(await readAppMeta(home, ID)).toEqual({ type: "app-meta", payload: { appId: ID, title: "Client Tier Tracker", icon: '<svg viewBox="0 0 24 24"></svg>' } });
  });
  it("finds apps under orgs/<o>/namespaces/<n>/apps (the cloud layout) and from Pen's file path", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "bc-"));
    const dir = path.join(home, "orgs", "EX1", "namespaces", "N1", "apps", ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "metadata.json"), JSON.stringify({ title: "Client Tier Tracker", icon: "<svg></svg>" }));
    expect((await readAppMeta(home, ID))?.payload).toEqual({ appId: ID, title: "Client Tier Tracker", icon: "<svg></svg>" });
    expect((await readAppMeta("", ID, { path: `${dir}/app.ts` }))?.payload).toMatchObject({ title: "Client Tier Tracker" });
  });
  it("skips emoji icons and missing apps", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "bc-"));
    mkdirSync(path.join(home, "apps", ID), { recursive: true });
    writeFileSync(path.join(home, "apps", ID, "metadata.json"), JSON.stringify({ title: "T", icon: "📊" }));
    expect(await readAppMeta(home, ID)).toEqual({ type: "app-meta", payload: { appId: ID, title: "T" } });
    expect(await readAppMeta(home, "00000000-0000-0000-0000-000000000000")).toBeNull();
  });
});
