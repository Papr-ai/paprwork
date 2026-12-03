/** Cloud republish of an app the session never opened loads the app's code first. */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureAppFilesForCloudPublish } from "../../../src/gateway/services/cloudAgentGateway/ensureAppFilesForPublish.js";

let dir = "";
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
const loader = vi.fn(async (appsDir: string, appId: string) => {
  await fs.mkdir(path.join(appsDir, appId), { recursive: true });
  await fs.writeFile(path.join(appsDir, appId, "index.html"), "<html></html>");
  return true;
});

describe("ensureAppFilesForCloudPublish", () => {
  it("loads a missing app in a cloud sandbox", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ensure-app-"));
    loader.mockClear();
    expect(await ensureAppFilesForCloudPublish(dir, "a1", { inSandbox: true, load: loader })).toBe(true);
    expect(loader).toHaveBeenCalledOnce();
    await expect(fs.stat(path.join(dir, "apps", "a1", "index.html"))).resolves.toBeTruthy();
  });

  it("replaces a leftover folder with no source (e.g. only .papr-cloud-revision)", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ensure-app-"));
    await fs.mkdir(path.join(dir, "apps", "a2"), { recursive: true });
    await fs.writeFile(path.join(dir, "apps", "a2", ".papr-cloud-revision"), "x\n");
    loader.mockClear();
    expect(await ensureAppFilesForCloudPublish(dir, "a2", { inSandbox: true, load: loader })).toBe(true);
    expect(loader).toHaveBeenCalledOnce();
  });

  it("leaves an app that is already there alone, and never loads on desktop", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ensure-app-"));
    await fs.mkdir(path.join(dir, "apps", "a3"), { recursive: true });
    await fs.writeFile(path.join(dir, "apps", "a3", "index.html"), "<html>local</html>");
    loader.mockClear();
    expect(await ensureAppFilesForCloudPublish(dir, "a3", { inSandbox: true, load: loader })).toBe(true);
    expect(await ensureAppFilesForCloudPublish(dir, "a4", { inSandbox: false, load: loader })).toBe(false);
    expect(loader).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(dir, "apps", "a3", "index.html"), "utf8")).toBe("<html>local</html>");
  });
});
