/**
 * A cloud session that publishes an app it never opened has no apps/{id} folder, so
 * publish prep failed (ENOENT on .papr-cloud-revision) and silently skipped dist,
 * backend and Claude cards. Load the app's published code first.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { isCloudRunSandbox } from "./cloudSandboxTursoDirect.js";

type Loader = (appsDir: string, appId: string) => Promise<boolean>;

async function hasAppSource(appDir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(appDir);
    return entries.some((e) => e === "index.html" || e === "metadata.json");
  } catch {
    return false;
  }
}

/** Returns true when the app folder has source to publish (already there or just loaded). */
export async function ensureAppFilesForCloudPublish(
  paprDir: string,
  appId: string,
  deps: { inSandbox?: boolean; load?: Loader } = {},
): Promise<boolean> {
  const appDir = path.join(paprDir, "apps", appId);
  if (await hasAppSource(appDir)) return true;
  if (!(deps.inSandbox ?? isCloudRunSandbox(paprDir))) return false;
  const load = deps.load ?? (await import("./cloudAppCatalog.js")).cloneCatalogAppIntoSandbox;
  try {
    // A leftover empty or partial folder would make the loader a no-op.
    await fs.rm(appDir, { recursive: true, force: true });
    const ok = await load(path.join(paprDir, "apps"), appId);
    if (ok) console.log(`[CloudPublish] Loaded ${appId} from its cloud repo before publish`);
    else console.warn(`[CloudPublish] ${appId} has no local files and no cloud repo to load`);
    return ok && (await hasAppSource(appDir));
  } catch (error) {
    console.warn(`[CloudPublish] Could not load ${appId} before publish: ${(error as Error).message}`);
    return false;
  }
}
