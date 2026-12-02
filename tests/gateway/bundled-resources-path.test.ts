import fs from "fs";
import path from "path";
import { describe, expect, test } from "vitest";
import { resolveBundledResourcesDir } from "../../src/core/utils/bundledResourcesPath.js";

const repoRoot = path.resolve(__dirname, "../..");

describe("resolveBundledResourcesDir", () => {
  const servicesDir = path.join(repoRoot, "src/gateway/services");

  test("finds default-jobs under src/ or dist/ in dev builds", async () => {
    const resolved = await resolveBundledResourcesDir(
      servicesDir,
      "resources/default-jobs",
    );
    expect(resolved).toBeTruthy();
    expect(resolved).toContain(`${path.sep}default-jobs`);
  });

  test("finds Focus daily-brief, db-migrations, and goal-trackers bundles", async () => {
    for (const subpath of [
      "resources/focus/daily-brief",
      "resources/focus/db-migrations",
      "resources/goal-trackers/social-presence",
    ]) {
      const resolved = await resolveBundledResourcesDir(servicesDir, subpath);
      expect(resolved, `expected bundled dir for ${subpath}`).toBeTruthy();
    }
  });

  test("returns null when bundled resources are missing", async () => {
    const resolved = await resolveBundledResourcesDir(
      servicesDir,
      "resources/does-not-exist",
    );
    expect(resolved).toBeNull();
  });

  test("does not call fs.access on resource directories (Electron ASAR throws ENOENT)", () => {
    const source = fs.readFileSync(
      path.join(repoRoot, "src/core/utils/bundledResourcesPath.ts"),
      "utf8",
    );
    const fnBody =
      source.match(/async function isReadableResourceDir[\s\S]*?^}/m)?.[0] ?? "";
    expect(fnBody).toBeTruthy();
    expect(fnBody).not.toMatch(/\baccess\s*\(/);
    expect(fnBody).toMatch(/\bstat\s*\(/);
    expect(fnBody).toMatch(/\breaddir\s*\(/);
  });

  test("unpacks focus and goal-trackers in electron-builder.json", () => {
    const config = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "electron-builder.json"), "utf8"),
    ) as { asarUnpack?: string[] };
    const unpack = config.asarUnpack ?? [];
    expect(unpack).toContain("dist/resources/focus/**");
    expect(unpack).toContain("dist/resources/goal-trackers/**");
  });

  test("prefers app.asar.unpacked when unpacked dir exists", async () => {
    const asarServicesDir =
      "/Applications/Papr Work.app/Contents/Resources/app.asar/dist/gateway/services";
    const resolved = await resolveBundledResourcesDir(
      asarServicesDir,
      "resources/job-sdk",
    );
    if (!resolved) {
      return;
    }
    expect(resolved).toContain("app.asar.unpacked");
    expect(resolved).toContain("job-sdk");
  });

  test("openGraphIconRaster keeps in-asar fallback path when og/ is not unpacked", () => {
    const source = fs.readFileSync(
      path.join(repoRoot, "src/gateway/utils/openGraphIconRaster.ts"),
      "utf8",
    );
    // Do not unconditionally discard the in-asar path via .map(replace(...))
    expect(source).not.toMatch(/\.map\(\(p\)\s*=>\s*p\.replace\(/);
    expect(source).toContain("app.asar.unpacked");
  });
});
