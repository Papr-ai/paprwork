/**
 * papr.notify for jobs and backend actions (papr_notify in Python, same contract as the page SDK):
 *
 *   POST /api/notifications/send     { kind, title, body?, key?, level?, to?, needsAction?, due?, actions?, forYou? }
 *   POST /api/notifications/resolve  { key }   the app handled an action item (you and every teammate it reached)
 *   GET  /api/notifications/people   teammates the app can send to
 *
 * Loopback only, with the run's PAPR_NOTIFY_TOKEN (X-Papr-Notify-Token): the app is the one the job or
 * action belongs to, so a script can't send as another app. Kinds come from that app's metadata.json.
 */
import type { Express, Request, Response } from "express";
import { isLoopbackRequest } from "../../utils/isLoopbackRequest.js";
import { appForNotifyToken } from "./notifyGrants.js";

async function appName(appId: string): Promise<string> {
  const { getAppService } = await import("../AppService.js");
  return (await getAppService().getApp(appId).catch(() => null))?.title || "Mini-app";
}

function caller(req: Request, res: Response): string | null {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: "Notifications from scripts are only available to jobs and backend actions on this machine." });
    return null;
  }
  const appId = appForNotifyToken(req.header("x-papr-notify-token"));
  if (!appId) {
    res.status(401).json({ error: "No notify grant: run this from a job linked to an app, or from the app's backend action (PAPR_NOTIFY_TOKEN)." });
    return null;
  }
  return appId;
}

const fail = (res: Response, e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  res.status(/not declared|needs a|needs teammate|aren't in|not a member/i.test(msg) ? 400 : 502).json({ error: msg });
};

export function registerNotifyRoutes(app: Express): void {
  app.post("/api/notifications/send", async (req, res) => {
    const appId = caller(req, res);
    if (!appId) return;
    try {
      const { sendAppNotice } = await import("./appNotify.js");
      res.json(await sendAppNotice(appId, await appName(appId), (req.body ?? {}) as Record<string, unknown>));
    } catch (e) { fail(res, e); }
  });

  app.post("/api/notifications/resolve", async (req, res) => {
    const appId = caller(req, res);
    if (!appId) return;
    const key = (req.body as { key?: unknown } | undefined)?.key;
    if (typeof key !== "string" || !key) return void res.status(400).json({ error: "key is required" });
    try {
      const { resolveAppItem } = await import("./appNotify.js");
      res.json(await resolveAppItem(appId, key.slice(0, 200)));
    } catch (e) { fail(res, e); }
  });

  app.get("/api/notifications/people", async (req, res) => {
    if (!caller(req, res)) return;
    try {
      const { team } = await import("../../../core/tools/collab.js");
      const { getPaprUserId } = await import("../../utils/paprUserId.js");
      const me = getPaprUserId();
      res.json({ people: (await team()).map((m) => ({ userId: m.userId, name: m.displayName, email: m.email, me: m.userId === me })) });
    } catch (e) { fail(res, e); }
  });
}
