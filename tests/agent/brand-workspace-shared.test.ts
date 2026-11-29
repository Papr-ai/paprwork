import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let workspace = "";
vi.mock("../../src/core/utils/paprRoot.js", async (orig) => ({
  ...(await orig<object>()),
  getPaprWorkspaceDir: () => workspace,
}));

type Cloud = { brand: Record<string, unknown> | null; updatedAt: string | null; canEdit: boolean };
let cloud: Cloud;
let puts: Array<Record<string, unknown>>;
let offline = false;

vi.mock("../../src/gateway/utils/cloudApiClient.js", () => ({
  getMemoryServerBaseUrl: () => "https://memory.test",
  cloudApiFetch: async (p: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
    if (offline) throw new Error("fetch failed");
    expect(p).toBe("/v1/cloud/metadata/brand");
    if (opts.method === "PUT") {
      if (!cloud.canEdit) return new Response("{}", { status: 403 });
      puts.push(opts.body!);
      cloud = { brand: opts.body!.brand as Record<string, unknown>, updatedAt: opts.body!.updatedAt as string, canEdit: true };
      return Response.json({ brand: cloud.brand, updatedAt: cloud.updatedAt, canEdit: true, accepted: true });
    }
    return Response.json(cloud);
  },
}));

const sync = await import("../../src/gateway/services/brandCloudSync.js");
const { renderBrandMarkdown, BRAND_MD_GENERATED_MARKER } = await import(
  "../../src/gateway/services/brandMarkdown.js"
);

const readJson = (f: string) => JSON.parse(fs.readFileSync(path.join(workspace, f), "utf8"));
const writeLocal = (b: object) => fs.writeFileSync(path.join(workspace, "brand.json"), JSON.stringify(b));
const TEAM = { name: "Papr", colors: { primary: "#0161E0", highlight: "#00FEFE" } };

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "brand-ws-"));
  cloud = { brand: null, updatedAt: null, canEdit: false };
  puts = [];
  offline = false;
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe("workspace brand shared through the cloud", () => {
  it("pulls the team brand into brand.json and generates BRAND.md", async () => {
    cloud = { brand: TEAM, updatedAt: "2026-11-29T10:00:00Z", canEdit: false };
    writeLocal({ name: "My personal brand", colors: { primary: "#FF0000" } });
    expect((await sync.syncWorkspaceBrand()).action).toBe("pulled");
    expect(readJson("brand.json").colors.primary).toBe("#0161E0");
    const md = fs.readFileSync(path.join(workspace, "BRAND.md"), "utf8");
    expect(md).toContain(BRAND_MD_GENERATED_MARKER);
    expect(md).toContain("#00FEFE");
    expect(puts).toHaveLength(0);
  });

  it("is a no-op when the cloud brand has not changed", async () => {
    cloud = { brand: TEAM, updatedAt: "2026-11-29T10:00:00Z", canEdit: false };
    await sync.syncWorkspaceBrand();
    expect((await sync.syncWorkspaceBrand()).action).toBe("unchanged");
  });

  it("first run: an admin's existing local brand becomes the workspace brand", async () => {
    cloud = { brand: null, updatedAt: null, canEdit: true };
    writeLocal(TEAM);
    expect((await sync.syncWorkspaceBrand()).action).toBe("uploaded");
    expect(puts).toHaveLength(1);
    expect((puts[0].brand as { colors: { primary: string } }).colors.primary).toBe("#0161E0");
  });

  it("first run: a member's local brand is never uploaded", async () => {
    cloud = { brand: null, updatedAt: null, canEdit: false };
    writeLocal(TEAM);
    expect((await sync.syncWorkspaceBrand()).action).toBe("unchanged");
    expect(puts).toHaveLength(0);
  });

  it("an admin's later brand.json edit (e.g. by the agent) reaches the workspace", async () => {
    cloud = { brand: TEAM, updatedAt: "2026-11-29T10:00:00Z", canEdit: true };
    await sync.syncWorkspaceBrand();
    writeLocal({ ...TEAM, colors: { ...TEAM.colors, primary: "#E0115F" } });
    expect((await sync.syncWorkspaceBrand()).action).toBe("uploaded");
    expect((cloud.brand as { colors: { primary: string } }).colors.primary).toBe("#E0115F");
  });

  it("a member's brand.json edit is replaced by the team brand", async () => {
    cloud = { brand: TEAM, updatedAt: "2026-11-29T10:00:00Z", canEdit: false };
    await sync.syncWorkspaceBrand();
    writeLocal({ ...TEAM, colors: { primary: "#E0115F" } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await sync.syncWorkspaceBrand()).action).toBe("pulled");
    expect(readJson("brand.json").colors.primary).toBe("#0161E0");
    expect(puts).toHaveLength(0);
    warn.mockRestore();
  });

  it("offline keeps the local brand", async () => {
    writeLocal(TEAM);
    offline = true;
    expect((await sync.syncWorkspaceBrand()).action).toBe("offline");
    expect(readJson("brand.json").name).toBe("Papr");
  });

  it("saveWorkspaceBrand refuses members", async () => {
    cloud = { brand: TEAM, updatedAt: "2026-11-29T10:00:00Z", canEdit: false };
    await expect(sync.saveWorkspaceBrand(TEAM)).rejects.toThrow(/admins/);
  });

  it("BRAND.md lists only what is set", () => {
    const md = renderBrandMarkdown({ name: "Acme", colors: { primary: "#123456" } });
    expect(md).toContain("# Acme Brand");
    expect(md).toContain("**Primary:** #123456");
    expect(md).not.toContain("## Fonts");
  });
});
