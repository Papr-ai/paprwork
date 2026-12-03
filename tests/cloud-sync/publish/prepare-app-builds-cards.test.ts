/** A metadata-prep failure (e.g. missing files in a cloud session) must not skip the builds. */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareAppForCloudGitSync } from "../../../src/gateway/services/cloudSync/prepareAppsForCloud.js";

let dir = "";
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });

describe("prepareAppForCloudGitSync", () => {
  it("still builds dist and the full-app view when metadata prep throws", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "prep-cards-"));
    const appDir = path.join(dir, "apps", "app-1");
    await fs.mkdir(appDir, { recursive: true });
    await fs.writeFile(path.join(appDir, "index.html"), '<html><head></head><body><div id="r"></div><script type="module" src="app.ts"></script></body></html>');
    await fs.writeFile(path.join(appDir, "app.ts"), 'document.getElementById("r")!.textContent = "hi";\n');
    // Malformed data-sources.json makes the metadata step throw, as the missing files did in the cloud.
    await fs.writeFile(path.join(appDir, "data-sources.json"), "{not json");
    await prepareAppForCloudGitSync(dir, "app-1");
    await expect(fs.stat(path.join(appDir, "dist", "app.js"))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(appDir, "dist", "cards", "app.html"))).resolves.toBeTruthy();
  }, 60_000);

  it("still builds the full-app view when the backend bundle throws", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "prep-cards-"));
    const appDir = path.join(dir, "apps", "app-2");
    await fs.mkdir(path.join(appDir, "backend"), { recursive: true });
    await fs.writeFile(path.join(appDir, "index.html"), '<html><head></head><body><div id="r"></div><script type="module" src="app.ts"></script></body></html>');
    await fs.writeFile(path.join(appDir, "app.ts"), 'document.getElementById("r")!.textContent = "hi";\n');
    // Manifest names a handler file that isn't there, as in a partial cloud checkout.
    await fs.writeFile(path.join(appDir, "backend", "manifest.json"), JSON.stringify({ actions: { ping: { handler: "missing.py", runtime: "python" } } }));
    await prepareAppForCloudGitSync(dir, "app-2");
    await expect(fs.stat(path.join(appDir, "dist", "cards", "app.html"))).resolves.toBeTruthy();
  }, 60_000);
});
