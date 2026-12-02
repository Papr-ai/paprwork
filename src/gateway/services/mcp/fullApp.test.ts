/** The full app view (dist/cards/app.html): built at publish, listed in cards.json, opaque-frame safe. */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { existsSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAppCards } from "./cardBuild.js";
import { parseCardsManifest } from "./catalog.js";
import { ensureStorage } from "../../../resources/mini-app-sdk/papr-app-frame.js";

describe("full app view", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "papr-full-"));
    await writeFile(path.join(dir, "index.html"), `<!doctype html><html><head><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="https://cdn.example/x.css"></head><body><main id="root"></main><script type="module" src="dist/app.js"></script></body></html>`);
    await writeFile(path.join(dir, "style.css"), "main{color:red}");
    await writeFile(path.join(dir, "app.ts"), `const r = await fetch("/api/db/query", { method: "POST", body: "{}" }); document.getElementById("root")!.textContent = String(r.status) + "</script>";`);
    await writeFile(path.join(dir, "metadata.json"), JSON.stringify({ title: "Careers" }));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("builds app.html for apps without Claude cards", async () => {
    const r = await buildAppCards(dir);
    expect(r.success).toBe(true);
    expect(r.cards.map((c) => c.view)).toEqual(["app"]);
    const html = await readFile(path.join(dir, "dist/cards/app.html"), "utf8");
    expect(html).toContain("main{color:red}");
    expect(html).toContain("https://cdn.example/x.css");
    expect(html).not.toContain('src="dist/app.js"');
    expect(html).not.toContain("/__papr__/");
    expect(html).toContain("ui/initialize");
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    const m = parseCardsManifest(JSON.parse(await readFile(path.join(dir, "dist/cards/cards.json"), "utf8")));
    expect(m?.app).toEqual({ file: "app.html", bytes: expect.any(Number) });
    expect(Object.keys(m!.views)).toEqual([]);
  });

  it("is skipped for legacy apps with no TS entry", async () => {
    await rm(path.join(dir, "app.ts"));
    const r = await buildAppCards(dir);
    expect(r.cards).toEqual([]);
    expect(existsSync(path.join(dir, "dist/cards"))).toBe(false);
  });

  it("an author view named app wins", async () => {
    await mkdir(path.join(dir, "backend"), { recursive: true });
    await writeFile(path.join(dir, "backend/manifest.json"), JSON.stringify({ version: 1, actions: { s: { handler: "s.py", runtime: "python", effect: "read" } } }));
    await writeFile(path.join(dir, "metadata.json"), JSON.stringify({ title: "C", claude: { enabled: true, views: { app: { kind: "status", from: "s" } } } }));
    const r = await buildAppCards(dir);
    expect(r.success).toBe(true);
    expect(r.warnings.join()).toMatch(/already named "app"/);
    const m = JSON.parse(await readFile(path.join(dir, "dist/cards/cards.json"), "utf8"));
    expect(m.app).toBeUndefined();
  });

  it("rejects a manifest app entry that points elsewhere", () => {
    expect(parseCardsManifest({ version: 1, views: {}, app: { file: "../x.html" } })).toBeNull();
  });

  it("gives opaque frames working storage", () => {
    const win = {} as typeof globalThis;
    Object.defineProperty(win, "localStorage", { get() { throw new Error("SecurityError"); }, configurable: true });
    ensureStorage(win);
    win.localStorage.setItem("k", "v");
    expect(win.localStorage.getItem("k")).toBe("v");
  });
});
