/**
 * Regression: publish rewrote papr-cloud-dependencies.json on every run only to
 * bump updatedAt, so each publish left an "Edited" file behind and the app
 * never looked published.
 */
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeCloudAppDependenciesFile } from "./cloudAppResourceIntegrity.js";
import { isExcludedFromFolderContentHash } from "./cloudSync/syncState.js";

const APP = "0cbb63df-6c39-44a4-8762-b31d73ada7a8";
let dir: string;
const file = () => path.join(dir, "apps", APP, "papr-cloud-dependencies.json");
const deps = (updatedAt: string) => ({
  schemaVersion: "1.0.0",
  updatedAt,
  apps: [{ appId: "a", required: false, enables: ["x"] }],
  databases: [],
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "deps-"));
  await mkdir(path.join(dir, "apps", APP), { recursive: true });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("writeCloudAppDependenciesFile", () => {
  it("leaves the file untouched when only updatedAt would change", async () => {
    await writeCloudAppDependenciesFile(dir, APP, deps("2026-01-01T00:00:00.000Z") as never);
    const before = await readFile(file(), "utf8");
    const mtime = (await stat(file())).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await writeCloudAppDependenciesFile(dir, APP, deps("2026-12-16T01:01:07.000Z") as never);
    expect(await readFile(file(), "utf8")).toBe(before);
    expect((await stat(file())).mtimeMs).toBe(mtime);
  });

  it("rewrites when the dependencies themselves change", async () => {
    await writeCloudAppDependenciesFile(dir, APP, deps("2026-01-01T00:00:00.000Z") as never);
    const next = { ...deps("2026-12-16T00:00:00.000Z"), apps: [] , databases: [{ dbId: "d", alias: "x", ownerAppId: "o", required: false, enables: [] }] };
    await writeCloudAppDependenciesFile(dir, APP, next as never);
    expect(JSON.parse(await readFile(file(), "utf8")).databases).toHaveLength(1);
  });

  it("writes over an unreadable file", async () => {
    await writeFile(file(), "{not json", "utf8");
    await writeCloudAppDependenciesFile(dir, APP, deps("2026-01-01T00:00:00.000Z") as never);
    expect(JSON.parse(await readFile(file(), "utf8")).apps).toHaveLength(1);
  });

  it("is a platform-written file: never counts as an unpublished edit", () => {
    expect(isExcludedFromFolderContentHash(`apps/${APP}/papr-cloud-dependencies.json`)).toBe(true);
    expect(isExcludedFromFolderContentHash(`apps/${APP}/.papr-cloud-revision`)).toBe(true);
    expect(isExcludedFromFolderContentHash(`apps/${APP}/app.ts`)).toBe(false);
  });
});
