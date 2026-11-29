import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let root = "";
vi.mock("../../src/core/utils/paprRoot.js", async (orig) => ({
  ...(await orig<object>()),
  getPaprWorkspaceDir: () => path.join(root, "workspace"),
  getPaprAppsRoot: () => path.join(root, "apps"),
}));

let cloud: { brand: Record<string, unknown> | null; updatedAt: string | null; canEdit: boolean };
let puts: Array<Record<string, unknown>>;
vi.mock("../../src/gateway/utils/cloudApiClient.js", () => ({
  getMemoryServerBaseUrl: () => "https://memory.test",
  cloudApiFetch: async (_p: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
    if (opts.method === "PUT") {
      if (!cloud.canEdit) return new Response("{}", { status: 403 });
      puts.push(opts.body!);
      cloud = { brand: opts.body!.brand as Record<string, unknown>, updatedAt: opts.body!.updatedAt as string, canEdit: true };
      return Response.json({ ...cloud, accepted: true });
    }
    return Response.json(cloud);
  },
}));
vi.mock("../../src/gateway/services/namespaceUsersService.js", () => ({
  listNamespaceUsersForAgent: async () => ({ members: [
    { externalUserId: "me", email: "me@x", displayName: "Me", role: "member" },
    { externalUserId: "a1", email: "amir@x", displayName: "Amir", role: "owner" },
    { externalUserId: "m2", email: "sam@x", displayName: "Sam", role: "member" },
  ] }),
}));
vi.mock("../../src/gateway/utils/paprUserId.js", () => ({ getPaprUserId: () => "me" }));

const svc = await import("../../src/gateway/services/brandChanges.js");
const { updateBrandTool, suggestBrandChangeTool } = await import("../../src/core/tools/brand.js");
const run = (tool: { execute?: (a: never) => unknown }, args: unknown) => tool.execute!(args as never) as Promise<{
  success: boolean; error?: string; data?: Record<string, unknown> & { diff?: Array<{ field: string; before: string; after: string }> };
}>;
const readBrand = () => JSON.parse(fs.readFileSync(path.join(root, "workspace", "brand.json"), "utf8"));
const TEAM = { name: "GTM", colors: { primary: "#0161E0", accent: "#F59E0B" }, fonts: { heading: "Georgia, serif" } };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "brand-tool-"));
  fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
  fs.mkdirSync(path.join(root, "apps", "app1"), { recursive: true });
  cloud = { brand: { ...TEAM }, updatedAt: "2026-11-01T00:00:00.000Z", canEdit: true };
  puts = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("update_brand, workspace scope", () => {
  it("stages a change with before/after and changes nothing until Apply", async () => {
    const r = await run(updateBrandTool, { scope: "workspace", changes: { colors: { primary: "#0F766E" }, style: "flat" }, reason: "Match the deck" });
    expect(r.success).toBe(true);
    expect(r.data!.type).toBe("brand_change");
    expect(r.data!.diff).toEqual([
      { field: "colors.primary", label: "Primary color", before: "#0161E0", after: "#0F766E" },
      { field: "style", label: "Style", before: "", after: "flat" },
    ]);
    expect(puts).toHaveLength(0);
    expect(readBrand().colors.primary).toBe("#0161E0");
  });

  it("Apply keeps fields it didn't name and edits made since; Undo restores what Apply replaced", async () => {
    const r = await run(updateBrandTool, { scope: "workspace", changes: { colors: { primary: "#0F766E" } }, reason: "x" });
    cloud = { brand: { ...TEAM, voice: "Plain." }, updatedAt: "2026-11-02T00:00:00.000Z", canEdit: true };
    const applied = await svc.applyStagedBrandChange(r.data!.changeId as string);
    expect(applied.brand).toMatchObject({ name: "GTM", voice: "Plain.", colors: { primary: "#0F766E", accent: "#F59E0B" } });
    expect(readBrand().colors.primary).toBe("#0F766E");
    await expect(svc.applyStagedBrandChange(r.data!.changeId as string)).rejects.toThrow(/Already/);
    await svc.undoStagedBrandChange(r.data!.changeId as string);
    expect(readBrand()).toMatchObject({ voice: "Plain.", colors: { primary: "#0161E0" } });
    expect((await svc.getStagedBrandChange(r.data!.changeId as string))!.status).toBe("undone");
  });

  it("a non-admin gets the admins to ask, and nothing is staged", async () => {
    cloud.canEdit = false;
    const r = await run(updateBrandTool, { scope: "workspace", changes: { colors: { accent: "#111111" } }, reason: "x" });
    expect(r.data!.type).toBe("brand_needs_admin");
    expect(r.data!.admins).toEqual([{ name: "Amir", email: "amir@x" }]);
    expect(r.data!.changeId).toBeUndefined();
  });

  it("refuses unsafe values and no-op changes", async () => {
    for (const bad of ["red;}</style><script>", "url(https://x)", "expression(alert(1))"]) {
      const r = await run(updateBrandTool, { scope: "workspace", changes: { colors: { primary: bad } }, reason: "x" });
      expect(r.success, bad).toBe(false);
    }
    expect((await run(updateBrandTool, { scope: "workspace", changes: { logo: { light: "javascript:alert(1)" } }, reason: "x" })).success).toBe(false);
    expect((await run(updateBrandTool, { scope: "workspace", changes: { colors: { primary: "#0161E0" } }, reason: "x" })).error).toMatch(/already/);
    expect((await run(updateBrandTool, { scope: "workspace", changes: {}, reason: "x" })).error).toMatch(/Nothing to change/);
  });
});

describe("update_brand, app scope", () => {
  it("writes only that app's brand.json, right away", async () => {
    const r = await run(updateBrandTool, { scope: "app", appId: "app1", changes: { colors: { accent: "#E0115F" } }, reason: "x" });
    expect(r.data!.type).toBe("brand_app_change");
    expect(JSON.parse(fs.readFileSync(path.join(root, "apps", "app1", "brand.json"), "utf8"))).toEqual({ colors: { accent: "#E0115F" } });
    expect(puts).toHaveLength(0);
    expect((await run(updateBrandTool, { scope: "app", appId: "../workspace", changes: { name: "x" }, reason: "x" })).success).toBe(false);
    expect((await run(updateBrandTool, { scope: "app", appId: "nope", changes: { name: "x" }, reason: "x" })).success).toBe(false);
  });
});

describe("suggest_brand_change (sleep-cycle steward)", () => {
  it("leaves a suggestion, never writes the brand, and ignores a dismissed repeat", async () => {
    const args = { changes: { colors: { accent: "#0F766E" } }, reason: "3 apps use teal", evidence: ["Deck: --accent #0F766E", "CRM: --accent #0f766e"] };
    const r = await run(suggestBrandChangeTool, args);
    expect(r.data!.added).toBe(true);
    expect(puts).toHaveLength(0);
    const open = await svc.listBrandSuggestions(TEAM);
    expect(open[0].diff).toEqual([{ field: "colors.accent", label: "Accent color", before: "#F59E0B", after: "#0F766E" }]);
    await svc.resolveBrandSuggestion(open[0].id, "dismiss");
    const again = await run(suggestBrandChangeTool, { ...args, changes: { colors: { accent: "#0f766e" } } });
    expect(again.data!.added).toBe(false);
    expect(await svc.listBrandSuggestions(TEAM)).toHaveLength(0);
  });

  it("applying a suggestion saves it for the workspace", async () => {
    await run(suggestBrandChangeTool, { changes: { fonts: { body: "Inter, sans-serif" } }, reason: "x", evidence: ["a"] });
    const [s] = await svc.listBrandSuggestions(TEAM);
    await svc.resolveBrandSuggestion(s.id, "apply");
    expect(puts).toHaveLength(1);
    expect(readBrand().fonts).toEqual({ heading: "Georgia, serif", body: "Inter, sans-serif" });
  });
});

describe("agent guidance", () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, "../..", p), "utf8");
  it("the prompt sends brand changes through update_brand, never hand edits", () => {
    const prompt = read("src/core/agents/SystemPrompt.ts");
    expect(prompt).toMatch(/call \\`update_brand\\`/);
    expect(prompt).toMatch(/Never hand-edit \\`brand\.json\\`/);
    expect(prompt).not.toMatch(/For the workspace, edit \\`brand\.json\\` only/);
  });
  it("the sleep cycle only suggests, and the old promote rule is gone", () => {
    const sleep = read("src/resources/workspace-templates/SLEEP.md");
    expect(sleep).toMatch(/sleep-prompt-version: 27/);
    expect(sleep).toMatch(/suggest_brand_change/);
    expect(sleep).toMatch(/Never write `brand\.json` or `BRAND\.md`/);
    expect(sleep).not.toMatch(/update `brand\.json` using the \*\*canonical schema\*\*/);
  });
});
