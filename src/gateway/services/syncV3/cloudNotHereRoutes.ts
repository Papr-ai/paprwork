/** HTTP for "In your cloud" in Apps (cloudNotHere.ts). Install only on request. */
import type { Express } from "express";

export function registerCloudNotHereRoutes(app: Express): void {
  app.get("/api/cloud-not-here", async (_req, res) => {
    try {
      const { getCloudNotHereView } = await import("./cloudNotHereRun.js");
      const view = await getCloudNotHereView();
      res.json(view ?? { apps: [], jobs: [], pausedJobs: [], signedOut: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/cloud-not-here/apps/:appId/install", async (req, res) => {
    try {
      const { installCloudApp } = await import("./cloudNotHereRun.js");
      const result = await installCloudApp(req.params.appId);
      res.status(result.ok ? 200 : 404).json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post("/api/cloud-not-here/jobs/:jobId/install", async (req, res) => {
    try {
      const { installCloudJob } = await import("./cloudNotHereRun.js");
      const result = await installCloudJob(req.params.jobId);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post("/api/cloud-not-here/jobs/:jobId/turn-on", async (req, res) => {
    try {
      const { turnOnHeldJob } = await import("./cloudNotHereRun.js");
      res.json({ ok: await turnOnHeldJob(req.params.jobId) });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });
}
