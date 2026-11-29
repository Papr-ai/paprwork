/** Reads an app's declared notification kinds from its metadata.json (the file is the source of truth). */
import fs from "node:fs/promises";
import path from "node:path";
import { getAppService } from "../AppService.js";
import { parseAppKinds, type AppNoticeKind } from "../../../core/notifications/appKinds.js";

export async function readAppKinds(appId: string): Promise<AppNoticeKind[]> {
  const dir = await getAppService().getAppPath(appId);
  if (!dir) throw new Error(`Unknown app ${appId}`);
  try {
    return parseAppKinds(JSON.parse(await fs.readFile(path.join(dir, "metadata.json"), "utf8")));
  } catch {
    return [];
  }
}
