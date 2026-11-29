import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let root = "";
vi.mock("../../src/core/utils/paprRoot.js", async (orig) => ({
  ...(await orig<object>()),
  getPaprAppsRoot: () => root,
}));
const { findBrandDrift, formatBrandDriftForSleep } = await import("../../src/gateway/services/brandDrift.js");

const NOW = Date.parse("2026-11-29T12:00:00Z");
function app(id: string, css: string, opts: { title?: string; ageDays?: number; file?: string } = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, opts.file ?? "style.css");
  fs.writeFileSync(file, css);
  fs.writeFileSync(path.join(dir, "metadata.json"), JSON.stringify({ title: opts.title ?? id }));
  const t = (NOW - (opts.ageDays ?? 1) * 86_400_000) / 1000;
  fs.utimesSync(file, t, t);
}

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "brand-drift-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("findBrandDrift", () => {
  it("finds a value 2+ recently edited apps set themselves, case-insensitive", async () => {
    app("a1", ":root { --accent: #0F766E; }", { title: "Deck" });
    app("a2", ":root { --accent: #0f766e; --accent-2: #F59E0B; }", { title: "CRM" });
    const drift = await findBrandDrift({ colors: { primary: "#7C3AED" } }, { now: NOW });
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ field: "colors.primary", apps: [{ title: "Deck" }, { title: "CRM" }] });
    expect(formatBrandDriftForSleep(drift)).toMatch(/colors\.primary.*2 apps: Deck/);
  });

  it("ignores one app, old apps, Papr defaults, var() values and values already in the brand", async () => {
    app("one", ":root { --accent: #E0115F; }");
    app("old1", ":root { --accent: #111111; }", { ageDays: 30 });
    app("old2", ":root { --accent: #111111; }", { ageDays: 30 });
    app("d1", ":root { --accent: #0161E0; --accent-2: var(--brand-accent, #123456); }");
    app("d2", ":root { --accent: #0161e0; --accent-2: var(--brand-accent, #123456); }");
    app("b1", ":root { --accent-2: #F59E0B; }");
    app("b2", ":root { --accent-2: #f59e0b; }");
    expect(await findBrandDrift({ colors: { accent: "#F59E0B" } }, { now: NOW })).toEqual([]);
    expect(formatBrandDriftForSleep([])).toMatch(/No brand drift/);
  });

  it("finds a shared font but not system stacks, and skips dist/ and comments", async () => {
    app("f1", ":root { --font-heading: Georgia, serif; --font-sans: -apple-system, sans-serif; }");
    app("f2", "/* --font-heading: Comic Sans */ :root { --font-heading: Georgia,  serif; }");
    fs.mkdirSync(path.join(root, "f3", "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "f3", "dist", "app.css"), ":root { --font-heading: Georgia, serif; }");
    const drift = await findBrandDrift(null, { now: NOW });
    expect(drift.map((d) => [d.field, d.apps.length])).toEqual([["fonts.heading", 2]]);
  });
});
