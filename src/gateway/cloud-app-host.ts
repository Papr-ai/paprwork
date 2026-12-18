// Must stay first: prefer post-quantum TLS before any connection opens.
import "./utils/postQuantumTls.js";
/**
 * Standalone Cloud App Host entry point.
 *
 * Deploy to Cloud Run as apps.papr.ai. Requires:
 * - PAPR_CLOUD_APP_HOST_KEY (shared secret with memory server)
 * - PAPR_MEMORY_SERVER_URL (default https://memory.papr.ai)
 * - AUTH0_DOMAIN / AUTH0_CLIENT_ID (same Papr Auth0 tenant as desktop)
 * - Register callback URL: https://apps.papr.ai/auth/callback
 *
 * Multi-tenant: Turso + GitHub access goes through memory runtime APIs using
 * publish ACL (namespace/slug + session cookie or share token cookie).
 */

import dotenv from "dotenv";
import { resolve } from "path";
import express from "express";
import {
  CloudAppHostService,
  MemoryServerPublishResolver,
  MemoryServerTursoCredentials,
} from "./services/appRuntime/CloudAppHostService.js";
import { shutdownBackendPythonWorker } from "./services/appRuntime/appBackendPythonWorker.js";
import { isMcpEndpointEnabled } from "./services/mcp/config.js";
import { registerMcpRoutes } from "./services/mcp/server.js";
import { logResponseKind, separateMcpRoutes } from "./services/appRuntime/hostResponsePolicy.js";
import { registerOpenPage } from "./services/mcp/openPage.js";
import { captureServiceSecrets, getServiceSecret } from "../core/utils/serviceSecrets.js";

// `.env.local` before `.env`: dotenv never overwrites an already-set
// variable, so the first file to define a key wins. Both are gitignored, so
// in Cloud Run neither exists and these calls no-op.
dotenv.config({ path: resolve(process.cwd(), ".env.local") });
dotenv.config({ path: resolve(process.cwd(), ".env") });

const PORT = Number(process.env.PORT ?? process.env.CLOUD_APP_HOST_PORT ?? 8787);

// Read once, then removed from process.env so app backends never inherit it.
captureServiceSecrets();

async function main(): Promise<void> {
  if (!getServiceSecret("PAPR_CLOUD_APP_HOST_KEY")) {
    console.error(
      "[CloudAppHost] PAPR_CLOUD_APP_HOST_KEY is required (must match memory server)",
    );
    process.exit(1);
  }

  const app = express();
  app.set("trust proxy", 1);

  const host = new CloudAppHostService({
    tursoCredentials: new MemoryServerTursoCredentials(),
    publishResolver: new MemoryServerPublishResolver(),
  });
  app.use(logResponseKind);
  // Webhooks read the raw body (signatures cover exact bytes): before any parser.
  app.use("/hooks", separateMcpRoutes);
  host.registerWebhookRoutes(app);
  app.use(express.json({ limit: "5mb" }));
  app.use(express.urlencoded({ extended: true, limit: "1mb" }));
  // Claude-facing MCP endpoint (PR 0 spike). Mounted before app routes; off unless enabled.
  if (isMcpEndpointEnabled()) {
    const mcp = registerMcpRoutes(app, { port: PORT });
    console.log(`[CloudAppHost] MCP endpoint enabled: ${mcp.resourceUrl}`);
  }
  registerOpenPage(app);
  app.use(separateMcpRoutes);
  host.registerRoutes(app);
  // Pushed job status / db-changed events from memory (Pub/Sub). Not awaited:
  // startup must never wait on Pub/Sub. Until (or unless) the subscription is
  // live, the SSE route keeps polling memory, as before.
  void host.startJobEventsPush();

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[CloudAppHost] Listening on :${PORT}`);
    console.log(
      `[CloudAppHost] Memory server: ${process.env.PAPR_MEMORY_SERVER_URL ?? "https://memory.papr.ai"}`,
    );
  });

  const shutdown = (): void => {
    shutdownBackendPythonWorker();
    const exit = (): never => process.exit(0);
    // Delete this instance's subscription (it would expire anyway after 1 day idle).
    void Promise.race([host.stopJobEventsPush(), new Promise((r) => setTimeout(r, 3000))]).then(exit, exit);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("[CloudAppHost] Fatal:", err);
  process.exit(1);
});
