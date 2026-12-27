/**
 * Cloud App Host — orchestrates git-backed app files + Turso DB proxy.
 * Deploy standalone via cloud-app-host.ts (apps.papr.ai).
 */

import { appExists, missingApp } from "./hostResponsePolicy.js";
import { isPrivateAppPath } from "./privateAppPaths.js";
import { randomUUID } from "node:crypto";
import { proxyOAuthCallback } from "./oauthCallbackProxy.js";
import type { Express, Request, Response } from "express";
import path from "path";
import type {
  AppAccessContext,
  AppPublishResolver,
  AppRuntimeRouteAuth,
  TursoCredentialsProvider,
  ClientTokenScope,
} from "./types.js";
import type { AppFileRow } from "../appFiles/appFilesSchema.js";
import type { FilesDb } from "../appFiles/AppFilesService.js";
import { splitSqlStatements } from "../jobs/migrationSqlHelpers.js";
import { TursoDbAdapter } from "./TursoDbAdapter.js";
import { getJobEventHub } from "../JobEventHub.js";
import { publishDbChanged } from "../../utils/publishJobRunEvents.js";
import { bindRuntimeAudit } from "../mcp/connectorAudit.js";
import { registerJobEventsSseRoutes } from "../registerJobEventsSse.js";
import {
  startJobEventsSubscriber,
  type JobEventsSubscriberHandle,
} from "./jobEventsPubSubSubscriber.js";
import { registerAppAgentChatRoutes } from "../appAgentChat/registerAppAgentChatRoutes.js";
import { getMemoryAppAgentChatSessionStore } from "../appAgentChat/AppAgentChatSessionStore.js";
import {
  injectSdkImportMap,
  registerPaprMiniAppSdkRoutes,
  versionedSdkUrl,
} from "../../utils/registerPaprMiniAppSdkRoutes.js";
import {
  publishJobOutputProgress,
  publishJobStatusChanged,
} from "../../utils/publishJobRunEvents.js";
import {
  assertExecSql,
  assertMigrateSql,
  canMigrateSchema,
  canPublishJobs,
  canReadJobCode,
  canRunJobs,
  assertReadOnlySql,
  assertWriteSql,
} from "./sqlValidation.js";
import {
  coalesceBatchSourceId,
  resolveAppDataSource,
  type AppDataSourcesFile,
} from "../appDataSources.js";
import { resolveDbEventTarget } from "../../utils/resolveDbEventTarget.js";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import {
  getPublishedBrandStyleTag,
  injectBrandStyleTag,
} from "./cloudAppBrand.js";
import {
  fetchRuntimeDbToken,
  fetchRuntimeFileUrl,
  fetchRuntimeFileUpload,
  fetchRuntimeFileCommit,
  RuntimeFilesError,
  getCloudAppHostKey,
  getRuntimeJobStatus,
  createDesktopHandoff,
  RuntimeDesktopRequiredError,
  listRuntimeJobs,
  getRuntimeJob,
  saveRuntimeJob,
  migrateRuntimeDb,
  RuntimeJobAuthoringError,
  type RuntimeJobSpec,
  recordRuntimeTursoDbChanged,
  runRuntimeJob,
  runtimeFetch,
} from "./memoryRuntimeClient.js";
import { CloudAppBackendService } from "./CloudAppBackendService.js";
import {
  isRuntimeWaitTimeout,
  trackRuntimeJobUntilDone,
} from "./trackRuntimeJob.js";
import {
  createCloudBackendDbProxyRouter,
  type BackendDbProxySession,
} from "./backendDbProxy.js";
import {
  MINI_APP_BASH_DISABLED_CODE,
  MINI_APP_BASH_DISABLED_MESSAGE,
} from "./miniAppApiPolicy.js";
import {
  cacheControlForAppAsset,
  fetchCachedRuntimeRepoFile,
  getCachedTranspiledTypeScript,
  invalidateAccessCacheForPublishedApp,
  invalidateRepoCacheForPublishedApp,
  pinPublishedAppCommit,
  lookupCachedSlugForApp,
  resolveAppServedCommit,
  invalidateRepoCacheForNamespace,
  validateCachedAccess,
} from "./cloudAppHostCache.js";
import { shouldBypassRepoFileCache } from "./cloudAppHostRequestCache.js";
import {
  cloudContextCookieHeaders,
  injectPaprCloudContextMeta,
  isPlausibleCloudAppPath,
  resolveCloudRouteContext,
} from "./cloudAppHostContext.js";
import { enrichRuntimeAuthWithPaprApiKey } from "./resolveCloudSessionPaprApiKey.js";
import { CloudAppHostAuthService } from "./CloudAppHostAuthService.js";
import { CloudAppHostCredentialService } from "./CloudAppHostCredentialService.js";
import {
  buildShareTokenCookie,
  readShareTokenFromCookie,
  resolveCloudAuthReturnToFromRequest,
} from "./cloudAppHostCookies.js";
import { respondIfCookieSessionDead, respondIfSessionEnded } from "./cloudAppHostSessionEnded.js";
import {
  ensurePublishedAppRootTrailingSlash,
  injectPublishedAppBaseHref,
  isPublishedAppRootPath,
  publishedAppBaseHref,
} from "../../../core/utils/cloudAppPath.js";
import {
  resolvePublishedApp,
  visibilityRequiresPaprLogin,
  visibilityRequiresShareToken,
} from "./cloudAppPublishClient.js";
import { getMiniAppContentType } from "../../utils/miniAppStaticAssets.js";
import {
  buildMiniAppAccessResponse,
  isTeamAccessMode,
  mergeVerifiedCallerJobParams,
  normalizeAppRole,
} from "./miniAppAccess.js";
import { configHasPerUserLinkedSources } from "./cloudAppPerUserAccess.js";
import { applyPeopleAllowlist } from "./cloudAppPeopleAccess.js";
import {
  invalidateMemoryShareAllowlistCache,
  invalidateRuntimeShareAllowlistCache,
  loadSharePeopleAllowlistForCloudHost,
} from "./cloudAppSharePeopleAllowlistLoader.js";
import {
  setSharePeopleAllowlistPush,
  shareAllowlistFromPushBody,
} from "./cloudAppHostShareAllowlistPushStore.js";
import {
  assertMiniAppMembersAccess,
  listMiniAppMembers,
  MiniAppMembersError,
} from "./miniAppMembers.js";
import {
  buildDbCacheKey,
  checkDbRateLimit,
  dbRateLimitKey,
  getCachedDbResult,
  invalidateDbCacheForApp,
  setCachedDbResult,
} from "./dbRequestGuard.js";
import { admitBackendAction, backendActionKey } from "./backendActionGuard.js";
import { isMiniAppTypeScriptFile } from "../../utils/miniAppTranspile.js";
import {
  buildCloudAuthLoginUrl,
  buildWebAppManifest,
  CLOUD_APP_MANIFEST_PATH,
  isLinkPreviewCrawler,
} from "../../../core/utils/cloudAppPreview.js";
import {
  buildShareGateLandingHtml,
  resolveShareGatePresentation,
  getCloudAppPublicBaseUrl,
  injectCloudAppPreviewIntoHtml,
  resolveCloudAppPreviewMeta,
  resolvePreviewIconSource,
  resolvePreviewIconSvg,
} from "./CloudAppPreviewService.js";
import { rasterizePreviewIconForOpenGraph } from "../../utils/openGraphIconRaster.js";
import { registerDiscoverRoutes } from "./cloudAppDiscoverPage.js";
import {
  registerNotifyRoutes,
  type NotifyCaller,
} from "./cloudAppNotifyRoutes.js";
import { registerWebhookRoutes } from "./cloudAppWebhookRoutes.js";
import {
  PAPR_APP_META_RELATIVE_PATH,
  readCloudAppMetaFromContent,
} from "../cloudSync/cloudAppMeta.js";
import { normalizeRequiredSchemaVersion } from "../jobs/migrationLedgerPolicy.js";
import {
  evaluateCloudAppSchemaGateCached,
  toAppRevisionSchemaPayload,
  warmCloudAppSchemaGate,
} from "./cloudAppSchemaGate.js";
import {
  injectPaprAppRevisionMeta,
  prefetchIndexHtmlRepoFiles,
  resolvePublishedAppRevision,
} from "./publishedAppRevision.js";
import { loadAppDataSourcesConfig } from "./cloudDatabaseRegistry.js";
import { AclReadError, type AclReadRequest } from "./aclRead.js";
import { getServiceSecret } from "../../../core/utils/serviceSecrets.js";
import {
  checkInternalCaller,
  internalIdTokenMode,
} from "../../utils/googleIdToken.js";

export interface CloudAppHostDeps {
  tursoCredentials: TursoCredentialsProvider;
  publishResolver: AppPublishResolver;
}

export class MemoryServerTursoCredentials implements TursoCredentialsProvider {
  async getUserDatabaseToken(
    _orgId: string,
    _namespaceId: string,
    _userId: string,
    runtimeAuth: AppRuntimeRouteAuth,
    database: string,
    clientScope?: ClientTokenScope,
  ): Promise<{ tursoUrl: string; authToken: string; expiresAt?: string }> {
    return fetchRuntimeDbToken(runtimeAuth, database, clientScope);
  }
}

export class MemoryServerPublishResolver implements AppPublishResolver {
  async validateAccess(input: {
    namespaceId: string;
    slug: string;
    paprApiKey?: string;
    sessionToken?: string;
    shareToken?: string;
    externalUserId?: string;
    callerEmail?: string;
  }): Promise<AppAccessContext | null> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      // Ask for a denial as 200 {allowed:false}: the check worked, the answer is no.
      "X-Papr-Access-Answer": "1",
    };
    if (input.paprApiKey) {
      headers["X-API-Key"] = input.paprApiKey;
    }
    if (input.sessionToken) {
      headers["X-Session-Token"] = input.sessionToken;
    }

    const res = await runtimeFetch(
      `${getMemoryServerBaseUrl()}/v1/cloud/apps/access/validate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          namespaceId: input.namespaceId,
          slug: input.slug,
          paprApiKey: input.paprApiKey,
          shareToken: input.shareToken,
          ...(input.sessionToken ? { sessionToken: input.sessionToken } : {}),
          ...(input.externalUserId
            ? {
                external_user_id: input.externalUserId,
                user_id: input.externalUserId,
              }
            : {}),
          ...(input.callerEmail ? { callerEmail: input.callerEmail } : {}),
        }),
      },
    );
    if (
      res.status === 401 ||
      res.status === 403 ||
      res.status === 404 ||
      res.status === 422
    ) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`Access validate failed: ${res.status}`);
    }
    const json = (await res.json()) as {
      allowed?: boolean;
      ownerKey?: string;
      orgId: string;
      namespaceId: string;
      userId: string;
      appId: string;
      mode: AppAccessContext["mode"];
      canRead: boolean;
      canWrite: boolean;
      role?: string;
      callerUserId?: string;
    };
    // Fail closed: older memory omits `allowed` on grants (and 403s denials);
    // newer memory sends allowed:false. Anything but an explicit grant with an
    // owner is a denial.
    if (json.allowed !== undefined && json.allowed !== true) {
      return null;
    }
    if (!json.orgId || !json.userId || !json.appId) {
      return null;
    }
    return {
      orgId: json.orgId,
      namespaceId: json.namespaceId,
      userId: json.userId,
      appId: json.appId,
      mode: json.mode,
      canRead: json.canRead,
      canWrite: json.canWrite,
      ...(json.role ? { role: json.role } : {}),
      ...(json.callerUserId ? { callerUserId: json.callerUserId } : {}),
      ...(json.ownerKey ? { ownerKey: json.ownerKey } : {}),
    };
  }
}

function getShareToken(
  req: Request,
  namespaceId?: string,
  slug?: string,
): string | undefined {
  const header = req.headers["x-papr-share-token"];
  if (typeof header === "string" && header.length > 0) return header;
  if (namespaceId && slug) {
    const fromCookie = readShareTokenFromCookie(
      req.headers.cookie,
      namespaceId,
      slug,
    );
    if (fromCookie) return fromCookie;
  }
  const query = req.query["t"];
  return typeof query === "string" ? query : undefined;
}

function getRequestPaprApiKey(req: Request): string | undefined {
  const header = req.headers["x-api-key"];
  if (typeof header === "string") return header;
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  return undefined;
}

/** Per-process id so write timings show which Cloud Run instance served them. */
const HOST_INSTANCE_ID = `${process.env.K_REVISION?.split("-").pop() ?? "local"}.${randomUUID().slice(0, 6)}`;

/** Exposed as Server-Timing for E2E / browser devtools (Phase 1 perf tracking). */
function setCloudDbServerTiming(
  res: Response,
  parts: Record<string, number | string>,
): void {
  const header = Object.entries(parts)
    .map(([name, value]) =>
      typeof value === "number"
        ? `${name};dur=${Math.round(value)}`
        : `${name};desc="${String(value).replace(/"/g, "")}"`,
    )
    .join(", ");
  if (header) {
    res.setHeader("Server-Timing", header);
  }
}

function cloudHostCacheTimingParts(perf: {
  accessCacheHit: boolean;
  configCacheHit: boolean;
}): Record<string, string> {
  return {
    accessCache: perf.accessCacheHit ? "hit" : "miss",
    configCache: perf.configCacheHit ? "hit" : "miss",
  };
}

/**
 * Ceiling for uploads from a published app when memory is too old to apply
 * the app's own cap (it answers 404 for /runtime/file-upload). Current memory
 * enforces a per-app limit (50 MB default, Admin-adjustable) itself.
 */
const LEGACY_CLOUD_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Upload tickets/commits for a published app. Memory decides under the APP's
 * sharing rules (canWrite), so a signed-out visitor of a writable public app
 * can upload without a key in the publisher's workspace. Falls back to the
 * caller's own key only when memory predates the runtime endpoints.
 */
function cloudFilesTransport(
  runtimeAuth: AppRuntimeRouteAuth,
): import("../appFiles/AppFilesService.js").FilesTransport {
  const legacy = async <T>(err: unknown, run: () => Promise<T>): Promise<T> => {
    if (!(err instanceof RuntimeFilesError) || err.status !== 404) throw err;
    if (!runtimeAuth.paprApiKey) {
      throw new RuntimeFilesError(
        "Sign in to Papr to upload files from this app.",
        401,
      );
    }
    return run();
  };
  return {
    async ticket(a) {
      try {
        const t = await fetchRuntimeFileUpload(runtimeAuth, {
          sha256: a.sha256,
          sizeBytes: a.sizeBytes,
          mime: a.mime,
          scope: a.scope,
        });
        return {
          object_key: t.objectKey,
          upload_url: t.uploadUrl,
          already_exists: t.alreadyExists,
        };
      } catch (err) {
        return legacy(err, async () => {
          if (a.sizeBytes > LEGACY_CLOUD_UPLOAD_MAX_BYTES) {
            throw new RuntimeFilesError(
              "File is larger than this app's 50 MB upload limit",
              413,
            );
          }
          const { requestUploadTicket } =
            await import("../appFiles/appFilesClient.js");
          return requestUploadTicket({
            ...a,
            memoryApiKey: runtimeAuth.paprApiKey,
          });
        });
      }
    },
    async commit(appId, objectKey, sizeBytes) {
      try {
        return await fetchRuntimeFileCommit(runtimeAuth, objectKey, sizeBytes);
      } catch (err) {
        return legacy(err, async () => {
          const { commitUpload } =
            await import("../appFiles/appFilesClient.js");
          return commitUpload(
            appId,
            objectKey,
            sizeBytes,
            runtimeAuth.paprApiKey,
          );
        });
      }
    },
  };
}

/** Pass memory's 4xx (403 not allowed, 413 too big) through instead of a 500. */
function fileErrorStatus(err: unknown): number {
  const status = err instanceof RuntimeFilesError ? err.status : 0;
  return status >= 400 && status < 500 ? status : 500;
}

export class CloudAppHostService {
  private readonly turso: TursoDbAdapter;
  private readonly auth = new CloudAppHostAuthService();
  private readonly credentials = new CloudAppHostCredentialService((req) =>
    this.buildRuntimeAuth(req),
  );

  constructor(private readonly deps: CloudAppHostDeps) {
    this.turso = new TursoDbAdapter(deps.tursoCredentials);
  }

  private jobEventsPush: JobEventsSubscriberHandle | null = null;

  /** Start receiving pushed job events (Pub/Sub). No-op without PAPR_JOB_EVENTS_TOPIC. */
  async startJobEventsPush(): Promise<void> {
    this.jobEventsPush = await startJobEventsSubscriber(getJobEventHub());
  }

  async stopJobEventsPush(): Promise<void> {
    await this.jobEventsPush?.stop();
    this.jobEventsPush = null;
  }

  /**
   * Signed webhooks (POST /hooks/{ns}/{slug}/{action}). Must be registered
   * BEFORE the global JSON body parser: signatures cover the raw bytes.
   */
  registerWebhookRoutes(app: Express): void {
    registerWebhookRoutes(app, {
      run: async ({ auth, verified, action, webhook }) => {
        const [dataSources, manifestFile] = await Promise.all([
          this.loadDataSources(auth),
          fetchCachedRuntimeRepoFile(auth, "backend/manifest.json"),
        ]);
        if (!manifestFile) {
          throw Object.assign(new Error("Webhook not found"), { status: 404 });
        }
        return new CloudAppBackendService().runAction(auth, {
          appId: verified.appId,
          action,
          dataSources,
          manifestContent: manifestFile.content,
          // No caller: owner-backend access to shared data only. Per-user
          // databases, user-scoped keys and :caller_id all refuse.
          loggedIn: false,
          cloudAccess: {
            orgId: verified.orgId,
            namespaceId: verified.namespaceId,
            userId: verified.userId,
            canRead: true,
            canWrite: true,
            mode: "owner",
          },
          webhook,
        });
      },
    });
  }

  registerRoutes(app: Express): void {
    app.use("/api", bindRuntimeAudit);
    this.auth.registerRoutes(app);
    this.credentials.registerRoutes(app);

    registerPaprMiniAppSdkRoutes(app);
    registerAppAgentChatRoutes(app, {
      mode: "cloud",
      sessionStore: getMemoryAppAgentChatSessionStore(),
      buildRuntimeAuth: (req) => this.buildRuntimeAuth(req),
      jobRunRequiresSignIn: (auth) => this.jobRunRequiresSignIn(auth),
      respondJobRunSignInRequired: (req, res) =>
        this.respondJobRunSignInRequired(req, res),
    });
    registerJobEventsSseRoutes(app, {
      hub: getJobEventHub(),
      // Pub/Sub subscriber live → status arrives pushed; polling only as a safety net.
      pushActive: () => this.jobEventsPush?.isActive() === true,
      // A workspace match alone is not enough. Require a positive read for each job.
      cloudStatusOnly: true,
      pollJobStatus: async (jobId, req) => {
        // Same credentials as the page itself (session → namespace key), or
        // team/private apps 403 every poll.
        const runtimeAuth = await this.memoryRuntimeAuth(req);
        if (!runtimeAuth) {
          return null;
        }
        try {
          const job = await getRuntimeJobStatus(runtimeAuth, jobId);
          if (!job) {
            // 404: this job does not exist for this app. Final, not "try again in 5s".
            throw Object.assign(new Error("job not found"), { notFound: true });
          }
          const access = await this.resolveAccess(req).catch(() => null);
          const withOutput = this.mayReadJobOutput(req, runtimeAuth, access);
          const { lastOutput, error } = job as { lastOutput?: string; error?: string };
          return {
            jobId: job.id,
            name: job.name,
            status: job.status ?? "unknown",
            completedAt: job.completedAt,
            ownerKey: job.ownerKey,
            includeOutput: withOutput,
            ...(withOutput ? { lastOutput, error } : {}),
          };
        } catch (err) {
          if ((err as { notFound?: boolean }).notFound) throw err;
          // Denied won't change mid-connection — tell the stream to stop asking.
          if (/\((401|403)\)/.test((err as Error).message ?? "")) {
            throw Object.assign(new Error("job status forbidden"), {
              forbidden: true,
            });
          }
          return null;
        }
      },
    });

    app.get("/health", (_req, res) => {
      res.json({ status: "ok", service: "cloud-app-host" });
    });

    // Homepage: Community Discover (+ per-app pages, My apps, sitemap). Before /:ns/:slug.
    registerDiscoverRoutes(app, this.auth);

    // Connections sign-in: providers redirect here; the memory server does the exchange.
    app.get("/oauth/callback", (req, res) => void proxyOAuthCallback(req, res));

    app.post(
      "/internal/app-revision-updated",
      (req, res) => void this.handleInternalAppRevisionUpdated(req, res),
    );

    app.post(
      "/internal/app-access-updated",
      (req, res) => void this.handleInternalAppAccessUpdated(req, res),
    );

    app.post(
      "/internal/app-repo-committed",
      (req, res) => void this.handleInternalAppRepoCommitted(req, res),
    );

    app.post(
      "/internal/db-changed",
      (req, res) => void this.handleInternalDbChanged(req, res),
    );

    app.use(
      "/internal/backend-db",
      createCloudBackendDbProxyRouter({
        query: async (session, sql, params, sourceId) =>
          this.runBackendDbProxyQuery(session, sql, params, sourceId),
        write: async (session, sql, params, sourceId) =>
          this.runBackendDbProxyWrite(session, sql, params, sourceId),
      }),
    );

    app.get("/api/access", (req, res) => void this.handleAccess(req, res));
    app.get("/api/members", (req, res) => void this.handleMembers(req, res));
    // papr.notify in the published app: the signed-in visitor's notifications for this app.
    registerNotifyRoutes(app, {
      caller: (req) => this.notifyCaller(req),
      people: (c) => this.notifyPeople(c),
    });
    app.get("/api/db/schema", (req, res) => this.handleSchema(req, res));
    app.post("/api/db/query", (req, res) => this.handleQuery(req, res));
    app.post(
      "/api/db/acl-read",
      (req, res) => void this.handleAclRead(req, res),
    );
    const handleBatchQueryRoute = (req: Request, res: Response): void => {
      void this.handleBatchQuery(req, res);
    };
    app.post("/api/db/batch", handleBatchQueryRoute);
    app.post("/api/db/query-batch", handleBatchQueryRoute);
    app.post("/api/db/read-batch", handleBatchQueryRoute);
    app.post("/api/db/write", (req, res) => this.handleWrite(req, res));
    app.post("/api/db/write-batch", (req, res) =>
      this.handleWriteBatch(req, res),
    );
    app.post("/api/db/exec", (req, res) => this.handleExec(req, res));
    app.post(
      "/api/db/migrate",
      (req, res) => void this.handleMigrate(req, res),
    );
    app.post("/api/bash/run", (req, res) => void this.handleBashRun(req, res));
    app.post(
      "/api/app/backend/:action",
      (req, res) => void this.handleBackendAction(req, res),
    );
    app.get("/api/jobs/list", (req, res) => void this.handleJobsList(req, res));
    app.get(
      "/api/jobs/status/:jobId",
      (req, res) => void this.handleJobStatus(req, res),
    );
    app.post("/api/jobs/run", (req, res) => void this.handleJobRun(req, res));
    app.get(
      "/api/jobs/get/:jobId",
      (req, res) => void this.handleJobAuthoring(req, res, "get"),
    );
    app.post(
      "/api/jobs/save",
      (req, res) => void this.handleJobAuthoring(req, res, "save"),
    );
    app.post(
      "/api/desktop-handoff",
      (req, res) => void this.handleDesktopHandoff(req, res),
    );
    app.post(
      "/api/credentials/client-keys",
      (req, res) => void this.handleClientKeys(req, res),
    );
    // Same path and body as the desktop gateway, so `papr.files.url(id)` is one
    // call that works in both runtimes. Without this a published app that
    // references a file 404s on apps.papr.ai.
    app.post("/api/files/url", (req, res) => void this.handleFileUrl(req, res));
    app.get("/api/files", (req, res) => void this.handleFileList(req, res));
    // Writes are gated by access.canWrite — the same check /api/db/write uses —
    // so a read-only link still cannot upload while a team member can.
    app.post(
      "/api/files/ticket",
      (req, res) => void this.handleFileTicket(req, res),
    );
    app.post(
      "/api/files/commit",
      (req, res) => void this.handleFileCommit(req, res),
    );

    app.get("/:namespaceId/:slug/__papr__/app-revision.json", (req, res) => {
      if (!isPlausibleCloudAppPath(req.params.namespaceId, req.params.slug)) {
        res.status(404).send("Not found");
        return;
      }
      this.setCloudContextCookies(req, res);
      void this.handleAppRevision(req, res);
    });

    app.get("/:namespaceId/:slug", (req, res) => {
      if (!isPlausibleCloudAppPath(req.params.namespaceId, req.params.slug)) {
        res.status(404).send("Not found");
        return;
      }
      this.setCloudContextCookies(req, res);
      void this.handlePublishedAppFile(req, res, "index.html");
    });

    app.get("/:namespaceId/:slug/*splat", (req, res) => {
      if (!isPlausibleCloudAppPath(req.params.namespaceId, req.params.slug)) {
        res.status(404).send("Not found");
        return;
      }
      this.setCloudContextCookies(req, res);
      const splatParam = (req.params as { splat?: string | string[] }).splat;
      const splat = Array.isArray(splatParam)
        ? splatParam.join("/")
        : splatParam;
      const requestedPath =
        typeof splat === "string" && splat.length > 0 ? splat : "index.html";
      void this.handlePublishedAppFile(req, res, requestedPath);
    });

    app.get(/^\/apps\/([^/]+)\/?(.*)$/, (req, res) =>
      this.handleAppFile(req, res),
    );
  }

  private setCloudContextCookies(req: Request, res: Response): void {
    const ctx = resolveCloudRouteContext({
      params: req.params,
      query: req.query as Record<string, unknown>,
    });
    if (!ctx) return;
    const secure =
      req.protocol === "https" || req.headers["x-forwarded-proto"] === "https";
    for (const cookie of cloudContextCookieHeaders(
      ctx.namespaceId,
      ctx.slug,
      secure,
    )) {
      res.append("Set-Cookie", cookie);
    }
  }

  private getCloudRouteContext(
    req: Request,
  ): ReturnType<typeof resolveCloudRouteContext> {
    return resolveCloudRouteContext({
      params: req.params,
      query: req.query as Record<string, unknown>,
      cookieHeader: req.headers.cookie,
      headers: req.headers,
    });
  }

  /** Runtime auth for memory-server calls: cookie session upgraded to the namespace key. */
  private async memoryRuntimeAuth(
    req: Request,
  ): Promise<AppRuntimeRouteAuth | null> {
    const base = this.buildRuntimeAuth(req);
    if (!base) return null;
    return (await enrichRuntimeAuthWithPaprApiKey(base)) ?? base;
  }

  private buildRuntimeAuth(req: Request): AppRuntimeRouteAuth | null {
    const ctx = this.getCloudRouteContext(req);
    if (!ctx) return null;
    return {
      namespaceId: ctx.namespaceId,
      slug: ctx.slug,
      paprApiKey: getRequestPaprApiKey(req),
      sessionToken: this.auth.getSessionToken(req),
      shareToken: getShareToken(req, ctx.namespaceId, ctx.slug),
      externalUserId:
        this.auth.getExternalUserId(req) ?? this.auth.getApiKeyUserClaim(req),
    };
  }

  /**
   * Who is calling, for backend actions / jobs / /api/access. Session callers:
   * the verified session id. API-key callers: the id memory resolved and echoed
   * back (never the raw header claim).
   */
  /** Job error/output: a signed-in caller the app can be read by. Never anonymous share links. */
  private mayReadJobOutput(
    req: Request,
    runtimeAuth: AppRuntimeRouteAuth,
    access: AppAccessContext | null,
  ): boolean {
    return Boolean(access?.canRead) && this.callerFor(req, runtimeAuth, access).loggedIn;
  }

  private callerFor(
    req: Request,
    runtimeAuth: AppRuntimeRouteAuth,
    access: AppAccessContext | null,
  ): { loggedIn: boolean; userId?: string } {
    if (this.auth.getSessionToken(req)) {
      return { loggedIn: true, userId: this.auth.getExternalUserId(req) };
    }
    if (runtimeAuth.paprApiKey && access?.callerUserId) {
      return { loggedIn: true, userId: access.callerUserId };
    }
    return { loggedIn: false };
  }

  /**
   * Turso replica actors: publisher (shared DBs) + session caller (per-user DBs).
   */
  private tursoDbRequest(
    access: AppAccessContext,
    runtimeAuth: AppRuntimeRouteAuth,
  ): { userId: string; callerUserId?: string } {
    return {
      userId: access.userId,
      callerUserId: runtimeAuth.externalUserId,
    };
  }

  /**
   * Result-cache scope: per-user databases return different rows per caller,
   * so their cache entries must never be shared across callers.
   */
  private dbCacheCaller(
    config: AppDataSourcesFile,
    runtimeAuth: AppRuntimeRouteAuth,
    access: AppAccessContext,
  ): string {
    return configHasPerUserLinkedSources(config)
      ? `u:${access.callerUserId ?? runtimeAuth.externalUserId ?? "anon"}`
      : "";
  }

  private backendDbProxyAccess(
    session: BackendDbProxySession,
  ): AppAccessContext {
    const cloud = session.cloud;
    if (!cloud) {
      throw Object.assign(new Error("Invalid cloud backend DB proxy session"), {
        status: 401,
      });
    }
    return {
      orgId: cloud.orgId,
      namespaceId: cloud.namespaceId,
      userId: cloud.userId,
      appId: session.appId,
      mode: "owner",
      canRead: cloud.canRead,
      canWrite: cloud.canWrite,
    };
  }

  private async runBackendDbProxyQuery(
    session: BackendDbProxySession,
    sql: string,
    params: unknown[] | undefined,
    sourceId: string | undefined,
  ): Promise<{ rows: Record<string, unknown>[]; count: number }> {
    const cloud = session.cloud;
    if (!cloud) {
      throw Object.assign(new Error("Invalid cloud backend DB proxy session"), {
        status: 401,
      });
    }
    if (!cloud.canRead) {
      throw Object.assign(new Error("Read not allowed for this link"), {
        status: 403,
      });
    }
    const access = this.backendDbProxyAccess(session);
    const config = await this.loadDataSources(cloud.runtimeAuth);
    return this.turso.query({
      orgId: cloud.orgId,
      namespaceId: cloud.namespaceId,
      ...this.tursoDbRequest(access, cloud.runtimeAuth),
      runtimeAuth: cloud.runtimeAuth,
      config,
      sourceId,
      sql,
      params,
    });
  }

  private async runBackendDbProxyWrite(
    session: BackendDbProxySession,
    sql: string,
    params: unknown[] | undefined,
    sourceId: string | undefined,
  ): Promise<{ changes: number; lastInsertRowid: number }> {
    const cloud = session.cloud;
    if (!cloud) {
      throw Object.assign(new Error("Invalid cloud backend DB proxy session"), {
        status: 401,
      });
    }
    if (!cloud.canWrite) {
      throw Object.assign(new Error("Write not allowed for this link"), {
        status: 403,
      });
    }
    const access = this.backendDbProxyAccess(session);
    const config = await this.loadDataSources(cloud.runtimeAuth);
    const result = await this.turso.write({
      orgId: cloud.orgId,
      namespaceId: cloud.namespaceId,
      ...this.tursoDbRequest(access, cloud.runtimeAuth),
      runtimeAuth: cloud.runtimeAuth,
      config,
      appId: session.appId,
      sourceId,
      sql,
      params,
    });
    invalidateDbCacheForApp(
      cloud.runtimeAuth.namespaceId,
      cloud.runtimeAuth.slug,
    );
    this.publishDbChangedForSource(
      config,
      sourceId,
      session.appId,
      cloud.runtimeAuth,
    );
    return result;
  }

  private callerIsSignedIn(runtimeAuth: AppRuntimeRouteAuth): boolean {
    return Boolean(
      runtimeAuth.sessionToken?.trim() || runtimeAuth.externalUserId?.trim(),
    );
  }

  private async accessBlockedForAnonymousPerUserData(
    runtimeAuth: AppRuntimeRouteAuth,
  ): Promise<boolean> {
    if (this.callerIsSignedIn(runtimeAuth)) {
      return false;
    }
    try {
      const config = await this.loadDataSources(runtimeAuth);
      return configHasPerUserLinkedSources(config);
    } catch {
      return false;
    }
  }

  /**
   * Rate-limit guard for /api/db/* endpoints. Returns true when the request
   * may proceed; otherwise responds 429 with Retry-After.
   */
  private enforceDbRateLimit(
    req: Request,
    res: Response,
    kind: "read" | "write",
    weight = 1,
  ): boolean {
    const runtimeAuth = this.buildRuntimeAuth(req);
    const key = dbRateLimitKey({
      sessionToken: runtimeAuth?.sessionToken,
      shareToken: runtimeAuth?.shareToken,
      paprApiKey: runtimeAuth?.paprApiKey,
      ip: req.ip,
    });
    const check = checkDbRateLimit(key, kind, weight);
    if (!check.allowed) {
      res.setHeader("Retry-After", String(check.retryAfterSec));
      res.status(429).json({
        error:
          "Too many database requests — slow down or use subscribeJobEvents({ onDbChanged }) instead of polling.",
        retryAfterSec: check.retryAfterSec,
      });
      return false;
    }
    return true;
  }

  private requestIsSecure(req: Request): boolean {
    return (
      req.protocol === "https" || req.headers["x-forwarded-proto"] === "https"
    );
  }

  private maybeTrailingSlashRedirect(
    req: Request,
    res: Response,
    requestedPath: string,
  ): boolean {
    if (requestedPath !== "index.html") {
      return false;
    }
    const path = req.path;
    if (path.endsWith("/") || !isPublishedAppRootPath(path)) {
      return false;
    }
    const queryIndex = req.url.indexOf("?");
    const query = queryIndex === -1 ? "" : req.url.slice(queryIndex);
    res.redirect(308, `${ensurePublishedAppRootTrailingSlash(path)}${query}`);
    return true;
  }

  private maybeExchangeShareToken(req: Request, res: Response): boolean {
    const queryToken = req.query["t"];
    if (typeof queryToken !== "string" || queryToken.length === 0) {
      return false;
    }

    const userAgent = req.headers["user-agent"];
    if (
      isLinkPreviewCrawler(
        typeof userAgent === "string" ? userAgent : undefined,
      )
    ) {
      // Crawlers need ?t= on the URL for unfurl validation; they won't store cookies.
      return false;
    }

    const ctx = this.getCloudRouteContext(req);
    if (!ctx) return false;

    const secure = this.requestIsSecure(req);
    // Persist token for /api/* sub-requests, but keep ?t= in the URL so users can
    // copy, refresh, and embed (e.g. Paprwork Web preview iframe) without losing access.
    res.append(
      "Set-Cookie",
      buildShareTokenCookie(queryToken, ctx.namespaceId, ctx.slug, secure),
    );
    return false;
  }

  private async respondAccessDenied(
    req: Request,
    res: Response,
    runtimeAuth: AppRuntimeRouteAuth,
    options: { html?: boolean } = {},
  ): Promise<void> {
    const sessionToken = runtimeAuth.sessionToken;
    if (sessionToken) {
      if (options.html) {
        await this.sendShareGatePreview(req, res, runtimeAuth);
        return;
      }
      res.status(403).json({
        error: "access_denied",
        authenticated: true,
        message:
          "You are signed in, but this Papr account does not have access to this app.",
      });
      return;
    }

    const resolved = await resolvePublishedApp(
      runtimeAuth.namespaceId,
      runtimeAuth.slug,
      sessionToken,
    );

    const returnTo = resolveCloudAuthReturnToFromRequest(req, {
      namespaceId: runtimeAuth.namespaceId,
      slug: runtimeAuth.slug,
    });
    const loginUrl = `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;

    if (
      !resolved ||
      visibilityRequiresPaprLogin(resolved.visibility, resolved.requireSignIn)
    ) {
      if (options.html) {
        await this.sendShareGatePreview(req, res, runtimeAuth);
        return;
      }
      res.status(401).json({
        error: "authentication_required",
        authenticated: false,
        loginUrl,
        message:
          "You are not signed in. Sign in at apps.papr.ai to access this app.",
      });
      return;
    }

    if (resolved && visibilityRequiresShareToken(resolved.visibility)) {
      if (
        options.html &&
        (req.path.endsWith("/") || isPublishedAppRootPath(req.path))
      ) {
        await this.sendShareGatePreview(req, res, runtimeAuth);
        return;
      }
      const message = "This app requires a valid external share link.";
      if (options.html) {
        res.status(403).send(message);
      } else {
        res.status(403).json({ error: message });
      }
      return;
    }

    if (options.html) {
      res.status(403).send("Forbidden");
    } else {
      res.status(403).json({ error: "Forbidden" });
    }
  }

  /**
   * POST /api/files/url — resolve one App Files id to a URL a browser can use.
   *
   * Mirrors the desktop route so mini-app code is identical in both runtimes.
   * The difference is what can be returned: the desktop may hand back a local
   * path, whereas the cloud has no filesystem and must answer with a CDN URL
   * (published, app-scoped) or a short-lived signed URL (everything else).
   *
   * All of the judgement lives in `resolveCloudFileUrl`, which is pure and
   * tested exhaustively; this method only fetches the row and acts.
   */
  private async handleFileUrl(req: Request, res: Response): Promise<void> {
    try {
      const {
        appId: requestedAppId,
        sourceId,
        id,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        id?: string;
      };
      if (!id) {
        res.status(400).json({ error: "id is required" });
        return;
      }

      if (!this.enforceDbRateLimit(req, res, "read")) return;

      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      const config = await this.loadDataSources(runtimeAuth);
      const result = await this.turso.query({
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        runtimeAuth,
        config,
        sourceId,
        sql: "SELECT * FROM app_files WHERE id = ? LIMIT 1",
        params: [id],
      });

      // Turso hands back untyped rows; app_files is our own schema, so the
      // shape is known even though the adapter cannot express it.
      let row = (result?.rows?.[0] ?? null) as unknown as AppFileRow | null;

      const { resolveCloudFileUrl, buildCdnUrl } =
        await import("../appFiles/cloudFileUrl.js");

      if (row && row.upload_state !== "verified") {
        const { tryFinalizeBrowserUpload } =
          await import("../appFiles/AppFilesService.js");
        const filesDb = this.cloudFilesDb(
          access,
          runtimeAuth,
          appId,
          config,
          sourceId,
        );
        row =
          (await tryFinalizeBrowserUpload(filesDb, row, {
            appId,
            memoryApiKey: runtimeAuth.paprApiKey,
            transport: cloudFilesTransport(runtimeAuth),
          }).catch(() => null)) ?? row;
      }

      const decision = resolveCloudFileUrl(row, {
        requestedAppId: appId,
        canRead: access.canRead,
        userId: runtimeAuth.externalUserId || null,
        isPublished: true,
      });

      if (decision.kind === "deny") {
        res.status(decision.status).json({ error: decision.reason });
        return;
      }

      // Memory signs the link under the app's own access rules (like db-token),
      // so logged-out and Community visitors work without a public bucket.
      // Falls through to the old paths only if an older memory server lacks it.
      try {
        const { url } = await fetchRuntimeFileUrl(
          runtimeAuth,
          decision.objectKey,
        );
        res.json({ location: { kind: "cloud" }, url });
        return;
      } catch (err) {
        if (decision.kind !== "cdn" && !runtimeAuth.paprApiKey) throw err;
      }

      if (decision.kind === "cdn") {
        res.json({
          location: { kind: "cloud" },
          url: buildCdnUrl(decision.objectKey),
        });
        return;
      }

      const { createReadUrl } = await import("../appFiles/appFilesClient.js");
      const { url } = await createReadUrl(decision.appId, decision.objectKey, {
        memoryApiKey: runtimeAuth.paprApiKey,
      });
      res.json({ location: { kind: "cloud" }, url });
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  }

  /**
   * GET /api/files — list this app's files.
   *
   * Read-only on purpose. Uploading from a published cloud app would need the
   * visitor to hold write access to the owner's storage, which is a different
   * trust decision than viewing published assets; until that is designed,
   * cloud is read-only and the desktop remains the write path.
   */
  private async handleFileList(req: Request, res: Response): Promise<void> {
    try {
      const requestedAppId = req.query["appId"] as string | undefined;
      const sourceId = req.query["sourceId"] as string | undefined;
      if (!this.enforceDbRateLimit(req, res, "read")) return;

      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      if (!access.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }

      const config = await this.loadDataSources(runtimeAuth);
      const result = await this.turso.query({
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        runtimeAuth,
        config,
        sourceId,
        sql: `SELECT * FROM app_files WHERE app_id = ? ORDER BY created_at DESC`,
        params: [appId],
      });

      const rows = (result?.rows ?? []) as unknown as AppFileRow[];
      // User-scoped files belong to their uploader — a listing must not reveal
      // one visitor's files to another, even though both can reach the app.
      const visible = rows.filter(
        (row) =>
          !row.object_key.includes("/users/") ||
          (runtimeAuth.externalUserId &&
            row.object_key.includes(`/users/${runtimeAuth.externalUserId}/`)),
      );
      res.json({ files: visible });
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  }

  /**
   * Back AppFilesService with Turso instead of a local SQLite handle.
   *
   * Every statement goes through the same adapter `/api/db/*` uses, so per-user
   * database isolation is inherited rather than reimplemented: `tursoDbRequest`
   * supplies both the publisher and the calling user, and the routing layer
   * picks the shared or the per-user database off the registry record. The
   * files layer never has to know which mode a database is in.
   */
  private cloudFilesDb(
    access: AppAccessContext,
    runtimeAuth: AppRuntimeRouteAuth,
    appId: string,
    config: AppDataSourcesFile,
    sourceId: string | undefined,
  ): FilesDb {
    const base = {
      orgId: access.orgId,
      namespaceId: access.namespaceId,
      ...this.tursoDbRequest(access, runtimeAuth),
      runtimeAuth,
      config,
      sourceId,
    };
    return {
      exec: async (sql: string) => {
        // ensureSchema ships multi-statement DDL; Turso rejects more than one.
        for (const statement of splitSqlStatements(sql)) {
          await this.turso.exec({ ...base, appId, sql: statement });
        }
      },
      run: async (sql: string, params?: unknown[]) => {
        const result = await this.turso.write({ ...base, appId, sql, params });
        return { changes: result.changes ?? 0 };
      },
      all: async <T>(sql: string, params?: unknown[]) => {
        const result = await this.turso.query({ ...base, sql, params });
        return (result?.rows ?? []) as unknown as T[];
      },
    };
  }

  /**
   * Shared preamble for cloud file writes: authorize, rate-limit, and build a
   * Turso-backed FilesDb. Returns null when it has already answered the request.
   */
  private async resolveFileWriteContext(
    req: Request,
    res: Response,
    requestedAppId: string | undefined,
    sourceId: string | undefined,
  ): Promise<{
    db: FilesDb;
    appId: string;
    memoryApiKey?: string;
    transport: import("../appFiles/AppFilesService.js").FilesTransport;
  } | null> {
    if (!this.enforceDbRateLimit(req, res, "write")) return null;

    const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
    if (!ctx) return null;
    const { runtimeAuth, access, appId } = ctx;

    if (!access.canWrite) {
      if (!access.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
      } else {
        res.status(403).json({ error: "Write not allowed for this link" });
      }
      return null;
    }

    const config = await this.loadDataSources(runtimeAuth);
    return {
      db: this.cloudFilesDb(access, runtimeAuth, appId, config, sourceId),
      appId,
      memoryApiKey: runtimeAuth.paprApiKey,
      transport: cloudFilesTransport(runtimeAuth),
    };
  }

  /**
   * POST /api/files/ticket — mint a resumable upload ticket from a published app.
   *
   * The bytes never transit this process: the browser PUTs straight to object
   * storage, exactly as on desktop. What differs is only who is allowed to ask,
   * which `resolveFileWriteContext` settles before any storage call is made.
   *
   * The size ceiling exists because the ticket is minted with the publisher's
   * credential — an authorized team member uploads into the owner's quota, so
   * "who" (canWrite) is not by itself a sufficient answer.
   */
  private async handleFileTicket(req: Request, res: Response): Promise<void> {
    try {
      const {
        appId: requestedAppId,
        sourceId,
        fileName,
        sizeBytes,
        mime,
        scope,
        fingerprint,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        fileName?: string;
        sizeBytes?: number;
        mime?: string | null;
        scope?: "app" | "user";
        fingerprint?: string;
      };

      if (!fileName || typeof sizeBytes !== "number" || !fingerprint) {
        res
          .status(400)
          .json({ error: "fileName, sizeBytes and fingerprint are required" });
        return;
      }
      const ctx = await this.resolveFileWriteContext(
        req,
        res,
        requestedAppId,
        sourceId,
      );
      if (!ctx) return;

      const { ensureSchema, createBrowserTicket } =
        await import("../appFiles/AppFilesService.js");
      await ensureSchema(ctx.db);
      res.json(
        await createBrowserTicket(ctx.db, {
          appId: ctx.appId,
          fileName,
          sizeBytes,
          mime,
          scope,
          fingerprint,
          memoryApiKey: ctx.memoryApiKey,
          transport: ctx.transport,
        }),
      );
    } catch (err) {
      res.status(fileErrorStatus(err)).json({ error: (err as Error).message });
    }
  }

  /** POST /api/files/commit — verify a published-app upload once bytes land. */
  private async handleFileCommit(req: Request, res: Response): Promise<void> {
    try {
      const {
        appId: requestedAppId,
        sourceId,
        id,
        objectKey,
        sizeBytes,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        id?: string;
        objectKey?: string;
        sizeBytes?: number;
      };

      if (!id || !objectKey || typeof sizeBytes !== "number") {
        res
          .status(400)
          .json({ error: "id, objectKey and sizeBytes are required" });
        return;
      }

      const ctx = await this.resolveFileWriteContext(
        req,
        res,
        requestedAppId,
        sourceId,
      );
      if (!ctx) return;

      const { commitBrowserUpload } =
        await import("../appFiles/AppFilesService.js");
      res.json(
        await commitBrowserUpload(ctx.db, {
          appId: ctx.appId,
          id,
          objectKey,
          sizeBytes,
          memoryApiKey: ctx.memoryApiKey,
          transport: ctx.transport,
        }),
      );
    } catch (err) {
      res.status(fileErrorStatus(err)).json({ error: (err as Error).message });
    }
  }

  private async resolveAccess(
    req: Request,
    appId?: string,
    enrichedAuth?: AppRuntimeRouteAuth,
    perf?: { accessCacheHit?: boolean },
  ): Promise<AppAccessContext | null> {
    const baseAuth = enrichedAuth ?? this.buildRuntimeAuth(req);
    if (!baseAuth) {
      return null;
    }

    const runtimeAuth =
      enrichedAuth ??
      (await enrichRuntimeAuthWithPaprApiKey(baseAuth)) ??
      baseAuth;
    const accessStats = { cacheHit: false as boolean | undefined };
    const callerEmail = this.auth.getSessionEmail(req);
    const access = await validateCachedAccess(
      this.deps.publishResolver,
      runtimeAuth,
      accessStats,
      callerEmail,
    );
    if (perf && accessStats.cacheHit !== undefined) {
      perf.accessCacheHit = accessStats.cacheHit;
    }
    if (!access) return null;

    if (access.mode === "public_read" && !runtimeAuth.sessionToken) {
      const resolved = await resolvePublishedApp(
        runtimeAuth.namespaceId,
        runtimeAuth.slug,
        runtimeAuth.sessionToken,
      );
      if (
        resolved &&
        visibilityRequiresPaprLogin(resolved.visibility, resolved.requireSignIn)
      ) {
        return null;
      }
    }

    if (appId && access.appId !== appId) {
      return null;
    }

    if (await this.accessBlockedForAnonymousPerUserData(runtimeAuth)) {
      return null;
    }

    // Audience "people" is published with the *team* ACL, so `access` above has
    // already said yes to every member of the workspace. Narrowing happens here
    // — inside the one chokepoint all nine resolveAccess() call sites share —
    // so /api/access, /api/db/query, /api/db/write, jobs and files are all
    // covered by a single check instead of nine that can drift apart.
    const peopleDecision = applyPeopleAllowlist(
      access,
      await loadSharePeopleAllowlistForCloudHost(runtimeAuth, access.appId),
      runtimeAuth.externalUserId,
      this.auth.getSessionEmail(req),
    );
    if (peopleDecision.denied) {
      // null is the established "no access" result for every caller, and it
      // yields canRead/canWrite false from buildMiniAppAccessResponse. Handing
      // back a zeroed context instead would let a caller that only inspects
      // `mode` believe it still had a session.
      return null;
    }

    return peopleDecision.access;
  }

  /**
   * Resolves auth + appId for /api/db/* and backend actions.
   * When the client omits appId (team/community installs must not hardcode UUIDs),
   * uses the published app's id from namespace/slug route context — same as
   * cloudDesktopPreviewProxy injects for desktop cloud-preview.
   */
  private async resolveDbAppContext(
    req: Request,
    res: Response,
    requestedAppId?: string,
    perf?: { accessCacheHit?: boolean },
  ): Promise<{
    runtimeAuth: AppRuntimeRouteAuth;
    access: AppAccessContext;
    appId: string;
  } | null> {
    const baseAuth = this.buildRuntimeAuth(req);
    if (!baseAuth) {
      res.status(403).json({ error: "Forbidden" });
      return null;
    }

    const runtimeAuth =
      (await enrichRuntimeAuthWithPaprApiKey(baseAuth)) ?? baseAuth;

    const trimmedAppId = requestedAppId?.trim() || undefined;
    const access = await this.resolveAccess(
      req,
      trimmedAppId,
      runtimeAuth,
      perf,
    );
    if (!access) {
      await this.respondAccessDenied(req, res, runtimeAuth);
      return null;
    }

    const appId = trimmedAppId ?? access.appId;
    if (!appId) {
      res
        .status(400)
        .json({ error: "appId could not be resolved from request context" });
      return null;
    }

    return { runtimeAuth, access, appId };
  }

  private async loadDataSources(
    runtimeAuth: AppRuntimeRouteAuth,
    requestedPath = "data-sources.json",
    stats?: { cacheHit?: boolean },
  ): Promise<AppDataSourcesFile> {
    return loadAppDataSourcesConfig(runtimeAuth, requestedPath, stats);
  }

  /** Fire-and-forget Turso client warm on app open (reads + legacy write paths). */
  private async warmLinkedTursoSources(
    runtimeAuth: AppRuntimeRouteAuth,
    access: AppAccessContext,
  ): Promise<void> {
    const config = await this.loadDataSources(runtimeAuth);
    if (config.sources.length === 0) {
      return;
    }
    await this.turso.warmLinkedSources({
      orgId: access.orgId,
      namespaceId: access.namespaceId,
      ...this.tursoDbRequest(access, runtimeAuth),
      runtimeAuth,
      config,
      warmRemoteChangeLog: access.canWrite,
      scopes: access.canWrite ? ["read", "write"] : ["read"],
    });
  }

  private warmSchemaGateInBackground(
    runtimeAuth: AppRuntimeRouteAuth,
    access: AppAccessContext,
    revision: string | null,
  ): void {
    void this.loadDataSources(runtimeAuth)
      .then((config) => {
        warmCloudAppSchemaGate({
          turso: this.turso,
          runtimeAuth,
          orgId: access.orgId,
          namespaceId: access.namespaceId,
          userId: access.userId,
          callerUserId: runtimeAuth.externalUserId,
          config,
          currentRevision: revision,
        });
      })
      .catch(() => {});
  }

  private publishDbChangedForSource(
    config: AppDataSourcesFile,
    sourceId: string | undefined,
    appId: string,
    runtimeAuth: AppRuntimeRouteAuth,
  ): void {
    const target = resolveDbEventTarget(config, sourceId, appId);
    if (target.jobId || target.dbId) {
      publishDbChanged(target);
      void recordRuntimeTursoDbChanged(runtimeAuth, {
        ...(target.jobId ? { jobId: target.jobId } : {}),
        ...(target.dbId ? { dbId: target.dbId } : {}),
        source: "cloud_app_host",
      }).catch((err) => {
        console.warn(
          "[CloudAppHost] turso-db-changed record failed:",
          (err as Error).message.slice(0, 120),
        );
      });
    }
  }

  private async handleAccess(req: Request, res: Response): Promise<void> {
    try {
      const requestedAppId = req.query["appId"] as string | undefined;
      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      const trimmedAppId = requestedAppId?.trim() || undefined;
      const access = await this.resolveAccess(req, trimmedAppId);
      // A dead session reads as "no access"; tell the app to sign in again instead.
      if (!access?.canRead && (await respondIfCookieSessionDead(req, res))) return;
      const caller = this.callerFor(req, runtimeAuth, access);
      const loggedIn = caller.loggedIn;
      const appId = trimmedAppId ?? access?.appId;
      const callerUserId = caller.userId;
      const email = loggedIn ? this.auth.getSessionEmail(req) : undefined;

      res.json(
        buildMiniAppAccessResponse(access, loggedIn, appId, {
          userId: callerUserId,
          email,
        }),
      );
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  }

  /** papr.notify on the web: who is asking, for which app, and its published metadata.json (declared kinds). */
  private async notifyCaller(
    req: Request,
  ): Promise<NotifyCaller | "signed-out" | null> {
    const runtimeAuth = this.buildRuntimeAuth(req);
    const token = this.auth.getSessionToken(req);
    if (!runtimeAuth) return null;
    if (!token) return "signed-out";
    const access = await this.resolveAccess(req);
    if (!access?.canRead || !access.appId) return null;
    const meta = await fetchCachedRuntimeRepoFile(
      runtimeAuth,
      "metadata.json",
    ).catch(() => null);
    let appName = runtimeAuth.slug;
    try {
      const t = (JSON.parse(meta?.content ?? "{}") as { title?: unknown })
        .title;
      if (typeof t === "string" && t.trim()) appName = t.trim();
    } catch {
      /* keep slug */
    }
    // The app's workspace key, so the notice lands in the app's org (the one its Papr Work pulls).
    const apiKey = (
      await enrichRuntimeAuthWithPaprApiKey(runtimeAuth).catch(() => null)
    )?.paprApiKey;
    return {
      token,
      userId: this.auth.getExternalUserId(req),
      appId: access.appId,
      appName,
      metadata: meta?.content ?? null,
      namespaceId: access.namespaceId ?? runtimeAuth.namespaceId,
      ...(apiKey ? { apiKey } : {}),
    };
  }

  private async notifyPeople(
    c: NotifyCaller,
  ): Promise<{ userId: string; name: string; email: string }[]> {
    const r = await listMiniAppMembers({
      sessionToken: c.token,
      namespaceId: c.namespaceId,
    });
    return r.members.map((m) => ({
      userId: m.userId,
      name: m.displayName ?? m.email ?? m.userId,
      email: m.email ?? "",
    }));
  }

  private async handleMembers(req: Request, res: Response): Promise<void> {
    try {
      const requestedAppId = req.query["appId"] as string | undefined;
      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      const trimmedAppId = requestedAppId?.trim() || undefined;
      const access = await this.resolveAccess(req, trimmedAppId);
      const loggedIn = Boolean(this.auth.getSessionToken(req));
      const sessionToken = this.auth.getSessionToken(req);

      try {
        assertMiniAppMembersAccess(loggedIn, access);
      } catch (err) {
        if (err instanceof MiniAppMembersError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }

      if (!sessionToken) {
        res
          .status(401)
          .json({ error: "Sign in with Papr to list workspace members." });
        return;
      }

      const namespaceId = access?.namespaceId ?? runtimeAuth.namespaceId;
      const result = await listMiniAppMembers({
        sessionToken,
        namespaceId,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof MiniAppMembersError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: (err as Error).message });
    }
  }

  private async handleSchema(req: Request, res: Response): Promise<void> {
    try {
      const requestedAppId = req.query["appId"] as string | undefined;
      if (!this.enforceDbRateLimit(req, res, "read")) return;

      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      if (!ctx) return;
      const { runtimeAuth, access } = ctx;

      if (!access.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }

      const config = await this.loadDataSources(runtimeAuth);
      const sources = await this.turso.schema({
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        runtimeAuth,
        config,
      });
      res.json({ sources });
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  }

  /**
   * Signed-in row-level read (Claude/ChatGPT papr_db_read, cards, apps): one table,
   * filtered by `_acl` for the caller exactly like a backend action's
   * acl_read_filter(). Publisher and app Admins read every row (desktop parity).
   */
  private async handleAclRead(req: Request, res: Response): Promise<void> {
    try {
      if (!this.enforceDbRateLimit(req, res, "read")) return;
      const body = (req.body ?? {}) as {
        appId?: string;
        sourceId?: string;
      } & Partial<AclReadRequest>;
      const ctx = await this.resolveDbAppContext(req, res, body.appId);
      if (!ctx) return;
      const { runtimeAuth, access } = ctx;
      if (!access.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }
      const caller = this.callerFor(req, runtimeAuth, access);
      if (!caller.loggedIn || !caller.userId) {
        res
          .status(401)
          .json({
            error: "Sign in to read private data.",
            code: "sign_in_required",
          });
        return;
      }
      const role = normalizeAppRole(access.role);
      const isPublisher = caller.userId === access.userId;
      const config = await this.loadDataSources(runtimeAuth);
      const result = await this.turso.aclRead({
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        runtimeAuth,
        config,
        sourceId: body.sourceId,
        request: {
          table: String(body.table ?? ""),
          columns: body.columns,
          where: body.where,
          orderBy: body.orderBy,
          limit: body.limit,
        },
        caller: {
          userId: caller.userId,
          role,
          teamMember: isTeamAccessMode(access.mode),
          fullAccess: isPublisher || role === "admin",
        },
      });
      console.log(
        `[CloudAppHost] acl-read ns=${runtimeAuth.namespaceId} slug=${runtimeAuth.slug} table=${String(body.table)} ` +
          `caller=${caller.userId} role=${role ?? "-"} full=${isPublisher || role === "admin"} rows=${result.count} via=${req.get("x-papr-via") ?? "web"}`,
      );
      res.json(result);
    } catch (err) {
      const e = err as Error & { status?: number; code?: string };
      res
        .status(e instanceof AclReadError ? e.status : (e.status ?? 500))
        .json({
          error: e.message,
          ...(e.code ? { code: e.code } : {}),
        });
    }
  }

  private async handleQuery(req: Request, res: Response): Promise<void> {
    const queryStarted = performance.now();
    let accessMs = 0;
    let configMs = 0;
    let tursoQueryMs = 0;
    let cacheHit = false;
    const perf = { accessCacheHit: false, configCacheHit: false };

    try {
      const {
        appId: requestedAppId,
        sourceId,
        sql,
        params,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        sql?: string;
        params?: unknown[];
      };
      if (!sql) {
        res.status(400).json({ error: "sql is required" });
        return;
      }

      assertReadOnlySql(sql);

      if (!this.enforceDbRateLimit(req, res, "read")) return;

      const ctxStarted = performance.now();
      const ctx = await this.resolveDbAppContext(
        req,
        res,
        requestedAppId,
        perf,
      );
      accessMs = performance.now() - ctxStarted;
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      if (!access.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }

      const configStarted = performance.now();
      const configStats = { cacheHit: false as boolean | undefined };
      const config = await this.loadDataSources(
        runtimeAuth,
        "data-sources.json",
        configStats,
      );
      configMs = performance.now() - configStarted;
      if (configStats.cacheHit !== undefined) {
        perf.configCacheHit = configStats.cacheHit;
      }

      // Micro-cache: collapse polling apps and concurrent viewers into
      // ~1 Turso read per TTL window. Only rows a client token could read
      // are ever cached here (private tables fail at Turso, never cached).
      const cacheKey = buildDbCacheKey({
        namespaceId: runtimeAuth.namespaceId,
        slug: runtimeAuth.slug,
        appId: appId + this.dbCacheCaller(config, runtimeAuth, access),
        sourceId,
        sql,
        params,
      });
      let cached = getCachedDbResult(cacheKey);
      if (cached !== undefined) {
        // Version gate: desktop boundary-sync pushes bump _papr_sync_meta on
        // Turso directly (they never call this host). A memoized single-row
        // version check bounds cache staleness for those writes to ~2.5s.
        const versionStarted = performance.now();
        const changed = await this.turso.hasRemoteChanged({
          orgId: access.orgId,
          namespaceId: access.namespaceId,
          ...this.tursoDbRequest(access, runtimeAuth),
          runtimeAuth,
          config,
          sourceId,
        });
        tursoQueryMs += performance.now() - versionStarted;
        if (changed) {
          invalidateDbCacheForApp(runtimeAuth.namespaceId, runtimeAuth.slug);
          this.publishDbChangedForSource(config, sourceId, appId, runtimeAuth);
          cached = undefined;
        } else {
          cacheHit = true;
          res.setHeader("X-Papr-Db-Cache", "hit");
          setCloudDbServerTiming(res, {
            access: accessMs,
            config: configMs,
            turso: tursoQueryMs,
            total: performance.now() - queryStarted,
            cache: "hit",
            ...cloudHostCacheTimingParts(perf),
          });
          res.json(cached);
          return;
        }
      }

      const queryExecStarted = performance.now();
      const result = await this.turso.query({
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        clientScope: "read",
        runtimeAuth,
        config,
        sourceId,
        sql,
        params,
      });
      tursoQueryMs += performance.now() - queryExecStarted;
      setCachedDbResult(cacheKey, result, {
        namespaceId: runtimeAuth.namespaceId,
        slug: runtimeAuth.slug,
      });
      setCloudDbServerTiming(res, {
        access: accessMs,
        config: configMs,
        turso: tursoQueryMs,
        total: performance.now() - queryStarted,
        cache: "miss",
        ...cloudHostCacheTimingParts(perf),
      });
      res.json(result);
    } catch (err) {
      const e = err as Error & {
        status?: number;
        code?: string;
        table?: string;
      };
      res.status(e.status ?? 500).json({
        error: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.table ? { table: e.table } : {}),
      });
    } finally {
      const totalMs = Math.round(performance.now() - queryStarted);
      if (process.env.CLOUD_DB_QUERY_TIMING !== "0") {
        console.log(
          `[CloudAppHost] /api/db/query timing accessMs=${Math.round(accessMs)} ` +
            `configMs=${Math.round(configMs)} tursoQueryMs=${Math.round(tursoQueryMs)} ` +
            `totalMs=${totalMs} cache=${cacheHit ? "hit" : "miss"}`,
        );
      }
    }
  }

  /**
   * Batch read endpoint — runs multiple read-only statements in one HTTP
   * round trip. Auth, access, and data-source config are resolved once for
   * the whole batch instead of per statement, and the browser pays one
   * network round trip instead of N. Statements execute sequentially;
   * per-statement errors are returned in-place without failing the batch.
   */
  private async handleBatchQuery(req: Request, res: Response): Promise<void> {
    const queryStarted = performance.now();
    let accessMs = 0;
    let configMs = 0;
    let tursoQueryMs = 0;

    try {
      const {
        appId: requestedAppId,
        sourceId: batchSourceId,
        statements,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        statements?: Array<{
          sourceId?: string;
          sql?: string;
          params?: unknown[];
        }>;
      };
      if (!Array.isArray(statements) || statements.length === 0) {
        res.status(400).json({ error: "non-empty statements[] is required" });
        return;
      }
      if (statements.length > 25) {
        res.status(400).json({ error: "Batch limited to 25 statements" });
        return;
      }
      for (const stmt of statements) {
        if (!stmt?.sql) {
          res.status(400).json({ error: "Every statement requires sql" });
          return;
        }
        assertReadOnlySql(stmt.sql);
      }

      if (!this.enforceDbRateLimit(req, res, "read", statements.length)) return;

      const ctxStarted = performance.now();
      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      accessMs = performance.now() - ctxStarted;
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      if (!access.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }

      const configStarted = performance.now();
      const config = await this.loadDataSources(runtimeAuth);
      configMs = performance.now() - configStarted;

      // Version gate (see handleQuery): one memoized check per distinct
      // source in the batch; any change busts the app's cache up front.
      const distinctSourceIds = [
        ...new Set(
          statements.map((s) =>
            coalesceBatchSourceId(s.sourceId, batchSourceId),
          ),
        ),
      ];
      const versionStarted = performance.now();
      for (const gateSourceId of distinctSourceIds) {
        const changed = await this.turso.hasRemoteChanged({
          orgId: access.orgId,
          namespaceId: access.namespaceId,
          ...this.tursoDbRequest(access, runtimeAuth),
          runtimeAuth,
          config,
          sourceId: gateSourceId,
        });
        if (changed) {
          invalidateDbCacheForApp(runtimeAuth.namespaceId, runtimeAuth.slug);
          this.publishDbChangedForSource(
            config,
            gateSourceId,
            appId,
            runtimeAuth,
          );
          break;
        }
      }
      tursoQueryMs += performance.now() - versionStarted;

      const results: Array<Record<string, unknown>> = [];
      for (const stmt of statements) {
        try {
          const effectiveSourceId = coalesceBatchSourceId(
            stmt.sourceId,
            batchSourceId,
          );
          const cacheKey = buildDbCacheKey({
            namespaceId: runtimeAuth.namespaceId,
            slug: runtimeAuth.slug,
            appId: appId + this.dbCacheCaller(config, runtimeAuth, access),
            sourceId: effectiveSourceId,
            sql: stmt.sql as string,
            params: stmt.params,
          });
          const cached = getCachedDbResult(cacheKey);
          if (cached !== undefined) {
            results.push({ ok: true, ...(cached as Record<string, unknown>) });
            continue;
          }
          const stmtStarted = performance.now();
          const result = await this.turso.query({
            orgId: access.orgId,
            namespaceId: access.namespaceId,
            ...this.tursoDbRequest(access, runtimeAuth),
            clientScope: "read",
            runtimeAuth,
            config,
            sourceId: effectiveSourceId,
            sql: stmt.sql as string,
            params: stmt.params,
          });
          tursoQueryMs += performance.now() - stmtStarted;
          setCachedDbResult(cacheKey, result, {
            namespaceId: runtimeAuth.namespaceId,
            slug: runtimeAuth.slug,
          });
          results.push({ ok: true, ...result });
        } catch (stmtErr) {
          results.push({ ok: false, error: (stmtErr as Error).message });
        }
      }
      res.json({ results });
    } catch (err) {
      const e = err as Error & {
        status?: number;
        code?: string;
        table?: string;
      };
      res.status(e.status ?? 500).json({
        error: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.table ? { table: e.table } : {}),
      });
    } finally {
      const totalMs = Math.round(performance.now() - queryStarted);
      if (process.env.CLOUD_DB_QUERY_TIMING !== "0") {
        console.log(
          `[CloudAppHost] /api/db/query-batch timing accessMs=${Math.round(accessMs)} ` +
            `configMs=${Math.round(configMs)} tursoQueryMs=${Math.round(tursoQueryMs)} ` +
            `totalMs=${totalMs}`,
        );
      }
    }
  }

  private async handleWrite(req: Request, res: Response): Promise<void> {
    const writeStarted = performance.now();
    let accessMs = 0;
    let configMs = 0;
    let tursoWriteMs = 0;
    const tursoPerf: NonNullable<
      Parameters<TursoDbAdapter["write"]>[0]["perf"]
    > = {};

    try {
      const {
        appId: requestedAppId,
        sourceId,
        sql,
        params,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        sql?: string;
        params?: unknown[];
      };
      if (!sql) {
        res.status(400).json({ error: "sql is required" });
        return;
      }

      assertWriteSql(sql);

      if (!this.enforceDbRateLimit(req, res, "write")) return;

      const ctxStarted = performance.now();
      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      accessMs = performance.now() - ctxStarted;
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      if (!access.canWrite) {
        if (!access.canRead) {
          await this.respondAccessDenied(req, res, runtimeAuth);
        } else {
          res.status(403).json({ error: "Write not allowed for this link" });
        }
        return;
      }

      const configStarted = performance.now();
      const config = await this.loadDataSources(runtimeAuth);
      configMs = performance.now() - configStarted;
      const writeStartedMs = performance.now();
      const result = await this.turso.write({
        perf: tursoPerf,
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        clientScope: "write",
        runtimeAuth,
        config,
        appId,
        sourceId,
        sql,
        params,
      });
      tursoWriteMs = performance.now() - writeStartedMs;

      // Bust read micro-cache and emit db-changed so UIs refresh
      invalidateDbCacheForApp(runtimeAuth.namespaceId, runtimeAuth.slug);
      this.publishDbChangedForSource(config, sourceId, appId, runtimeAuth);
      setCloudDbServerTiming(res, {
        access: accessMs,
        config: configMs,
        turso: tursoWriteMs,
        ...(tursoPerf.execMs !== undefined
          ? {
              tclient: tursoPerf.clientMs ?? 0,
              texec: tursoPerf.execMs,
              tbump: tursoPerf.bumpMs ?? 0,
            }
          : {}),
        inst: HOST_INSTANCE_ID,
        ...(tursoPerf.clientReused !== undefined
          ? {
              reuse: tursoPerf.clientReused ? "1" : "0",
              idle: tursoPerf.idleMs ?? -1,
              ping: tursoPerf.sincePingMs ?? -1,
            }
          : {}),
        ...(tursoPerf.preflightMs !== undefined
          ? { tpre: tursoPerf.preflightMs, tappend: tursoPerf.appendMs ?? -1 }
          : {}),
        total: performance.now() - writeStarted,
      });
      res.json(result);
    } catch (err) {
      const e = err as Error & {
        status?: number;
        code?: string;
        table?: string;
      };
      res.status(e.status ?? 500).json({
        error: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.table ? { table: e.table } : {}),
      });
    } finally {
      const totalMs = Math.round(performance.now() - writeStarted);
      if (process.env.CLOUD_DB_WRITE_TIMING !== "0") {
        console.log(
          `[CloudAppHost] /api/db/write timing accessMs=${Math.round(accessMs)} ` +
            `configMs=${Math.round(configMs)} tursoWriteMs=${Math.round(tursoWriteMs)} ` +
            `clientMs=${Math.round(tursoPerf.clientMs ?? -1)} execMs=${Math.round(tursoPerf.execMs ?? -1)} ` +
            `bumpMs=${Math.round(tursoPerf.bumpMs ?? -1)} totalMs=${totalMs} ` +
            `inst=${HOST_INSTANCE_ID} reused=${tursoPerf.clientReused ?? "na"} ` +
            `idleMs=${tursoPerf.idleMs ?? -1} sincePingMs=${tursoPerf.sincePingMs ?? -1} ` +
            `preflightMs=${Math.round(tursoPerf.preflightMs ?? -1)} appendMs=${Math.round(tursoPerf.appendMs ?? -1)}`,
        );
      }
    }
  }

  private async handleWriteBatch(req: Request, res: Response): Promise<void> {
    const writeStarted = performance.now();
    let accessMs = 0;
    let configMs = 0;
    let tursoWriteMs = 0;

    try {
      const {
        appId: requestedAppId,
        sourceId: batchSourceId,
        statements,
        atomic,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        statements?: Array<{
          sourceId?: string;
          sql?: string;
          params?: unknown[];
        }>;
        atomic?: boolean;
      };
      if (!Array.isArray(statements) || statements.length === 0) {
        res.status(400).json({ error: "non-empty statements[] is required" });
        return;
      }
      if (statements.length > TursoDbAdapter.MAX_WRITE_BATCH) {
        res
          .status(400)
          .json({
            error: `Batch limited to ${TursoDbAdapter.MAX_WRITE_BATCH} statements`,
          });
        return;
      }
      for (const stmt of statements) {
        if (!stmt?.sql) {
          res.status(400).json({ error: "Every statement requires sql" });
          return;
        }
        assertWriteSql(stmt.sql);
      }

      if (!this.enforceDbRateLimit(req, res, "write", statements.length))
        return;

      const ctxStarted = performance.now();
      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      accessMs = performance.now() - ctxStarted;
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      if (!access.canWrite) {
        if (!access.canRead) {
          await this.respondAccessDenied(req, res, runtimeAuth);
        } else {
          res.status(403).json({ error: "Write not allowed for this link" });
        }
        return;
      }

      const configStarted = performance.now();
      const config = await this.loadDataSources(runtimeAuth);
      configMs = performance.now() - configStarted;
      const writeStartedMs = performance.now();
      const batchResult = await this.turso.writeBatch({
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        clientScope: "write",
        runtimeAuth,
        config,
        appId,
        atomic: atomic === true,
        statements: statements.map((stmt) => ({
          sourceId: coalesceBatchSourceId(stmt.sourceId, batchSourceId),
          sql: stmt.sql as string,
          params: stmt.params,
        })),
      });
      tursoWriteMs = performance.now() - writeStartedMs;

      invalidateDbCacheForApp(runtimeAuth.namespaceId, runtimeAuth.slug);
      const distinctSourceIds = [
        ...new Set(statements.map((stmt) => stmt.sourceId)),
      ];
      for (const sourceId of distinctSourceIds) {
        this.publishDbChangedForSource(config, sourceId, appId, runtimeAuth);
      }
      setCloudDbServerTiming(res, {
        access: accessMs,
        config: configMs,
        turso: tursoWriteMs,
        total: performance.now() - writeStarted,
      });
      res.json({ atomic: atomic === true, ...batchResult });
    } catch (err) {
      const e = err as Error & {
        status?: number;
        code?: string;
        table?: string;
      };
      res.status(e.status ?? 500).json({
        error: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.table ? { table: e.table } : {}),
      });
    } finally {
      const totalMs = Math.round(performance.now() - writeStarted);
      if (process.env.CLOUD_DB_WRITE_TIMING !== "0") {
        console.log(
          `[CloudAppHost] /api/db/write-batch timing accessMs=${Math.round(accessMs)} ` +
            `configMs=${Math.round(configMs)} tursoWriteMs=${Math.round(tursoWriteMs)} ` +
            `totalMs=${totalMs}`,
        );
      }
    }
  }

  private async handleExec(req: Request, res: Response): Promise<void> {
    try {
      const {
        appId: requestedAppId,
        sourceId,
        sql,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        sql?: string;
      };
      if (!sql) {
        res.status(400).json({ error: "sql is required" });
        return;
      }

      assertExecSql(sql);

      if (!this.enforceDbRateLimit(req, res, "write")) return;

      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      if (!access.canWrite) {
        if (!access.canRead) {
          await this.respondAccessDenied(req, res, runtimeAuth);
        } else {
          res.status(403).json({ error: "Write not allowed for this link" });
        }
        return;
      }

      const config = await this.loadDataSources(runtimeAuth);
      const result = await this.turso.exec({
        orgId: access.orgId,
        namespaceId: access.namespaceId,
        ...this.tursoDbRequest(access, runtimeAuth),
        clientScope: "ddl",
        runtimeAuth,
        config,
        appId,
        sourceId,
        sql,
      });
      // Bust read micro-cache and emit db-changed so UIs refresh
      invalidateDbCacheForApp(runtimeAuth.namespaceId, runtimeAuth.slug);
      this.publishDbChangedForSource(config, sourceId, appId, runtimeAuth);
      res.json(result);
    } catch (err) {
      const e = err as Error & {
        status?: number;
        code?: string;
        table?: string;
      };
      res.status(e.status ?? 500).json({
        error: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.table ? { table: e.table } : {}),
      });
    }
  }

  /** Additive schema change (MCP papr_db_migrate). Publisher, team or contributor+ only; never a share link. */
  /**
   * MCP papr_db_migrate. Not a direct DDL exec: memory writes it as a migration
   * file on main (app-repo-writer) and applies it with its ledger row, like Pen's
   * papr_db_create_migration, so no copy of the database drifts from the code.
   */
  private async handleMigrate(req: Request, res: Response): Promise<void> {
    try {
      const {
        appId: requestedAppId,
        sourceId,
        sql,
        name,
      } = req.body as {
        appId?: string;
        sourceId?: string;
        sql?: string;
        name?: string;
      };
      if (!sql) {
        res.status(400).json({ error: "sql is required" });
        return;
      }
      assertMigrateSql(sql);
      if (!this.enforceDbRateLimit(req, res, "write")) return;
      const ctx = await this.resolveDbAppContext(req, res, requestedAppId);
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;
      if (!canMigrateSchema(access)) {
        if (!access.canRead)
          await this.respondAccessDenied(req, res, runtimeAuth);
        else
          res
            .status(403)
            .json({
              error:
                "Only people who can change the live app (owner, team, maintainers) can change its schema. Contributors propose the change instead.",
              code: "role_cannot_migrate",
            });
        return;
      }
      const config = await this.loadDataSources(runtimeAuth);
      const source = await resolveAppDataSource(config, {
        sourceId,
        sql,
        operation: "write",
      });
      if (!source.dbId) {
        res
          .status(409)
          .json({
            error:
              "This app keeps its data in an older job database; change its schema in Papr Work.",
            code: "legacy_job_database",
          });
        return;
      }
      const result = await migrateRuntimeDb(runtimeAuth, {
        dbId: source.dbId,
        sql,
        ...(typeof name === "string" && name.trim()
          ? { name: name.trim().slice(0, 80) }
          : {}),
      });
      console.info(
        JSON.stringify({
          message: "[CloudAppHost] schema migrate",
          namespaceId: runtimeAuth.namespaceId,
          slug: runtimeAuth.slug,
          dbId: source.dbId,
          migrationId: result.migrationId ?? null,
        }),
      );
      invalidateDbCacheForApp(runtimeAuth.namespaceId, runtimeAuth.slug);
      this.publishDbChangedForSource(config, sourceId, appId, runtimeAuth);
      res.json(result);
    } catch (err) {
      const e = err as Error & { status?: number; code?: string };
      const status =
        err instanceof RuntimeJobAuthoringError
          ? err.status
          : (e.status ?? 500);
      res
        .status(status)
        .json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
    }
  }

  private async handleClientKeys(req: Request, res: Response): Promise<void> {
    try {
      const body = req.body as { names?: string[] };
      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res.status(403).json({
          error: "Forbidden — open the app in this browser tab first",
        });
        return;
      }

      const appId =
        typeof body === "object" &&
        body !== null &&
        "appId" in body &&
        typeof (body as { appId?: string }).appId === "string"
          ? (body as { appId: string }).appId
          : undefined;

      if (appId) {
        const access = await this.resolveAccess(req, appId);
        if (!access?.canRead) {
          await this.respondAccessDenied(req, res, runtimeAuth);
          return;
        }
      }

      const { resolveRuntimeVaultClientKeys } =
        await import("./memoryRuntimeClient.js");
      const result = await resolveRuntimeVaultClientKeys(runtimeAuth, {
        keyNames: body.names,
      });
      res.json(result);
    } catch (err) {
      const message = (err as Error).message;
      if (message.includes("(401)")) {
        res.status(401).json({ error: "authentication_required" });
        return;
      }
      if (message.includes("(403)")) {
        res.status(403).json({ error: message });
        return;
      }
      res.status(500).json({ error: message });
    }
  }

  private async handleBashRun(_req: Request, res: Response): Promise<void> {
    res.status(403).json({
      error: MINI_APP_BASH_DISABLED_CODE,
      message: MINI_APP_BASH_DISABLED_MESSAGE,
    });
  }

  private async handleBackendAction(
    req: Request,
    res: Response,
  ): Promise<void> {
    let releaseSlot: () => void = () => {};
    try {
      const action = req.params.action;
      if (!action || typeof action !== "string" || !action.trim()) {
        res.status(400).json({ error: "action name is required" });
        return;
      }

      const body = req.body as {
        appId?: string;
        params?: Record<string, string>;
        timeoutMs?: number;
      };

      const ctx = await this.resolveDbAppContext(req, res, body.appId);
      if (!ctx) return;
      const { runtimeAuth, access, appId } = ctx;

      if (!access.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }

      const credentialsOk = await this.credentials.ensureCredentialsForApi(
        req,
        res,
        runtimeAuth,
      );
      if (!credentialsOk) {
        return;
      }

      const bypassFresh = shouldBypassRepoFileCache(req.headers);
      const cacheOpts = bypassFresh
        ? { bypassFresh: true as const }
        : undefined;

      const [dataSources, manifestFile] = await Promise.all([
        this.loadDataSources(runtimeAuth),
        fetchCachedRuntimeRepoFile(
          runtimeAuth,
          "backend/manifest.json",
          cacheOpts,
        ),
      ]);

      if (!manifestFile) {
        res.status(404).json({ error: "Backend manifest not found" });
        return;
      }

      const backend = new CloudAppBackendService();

      const caller = this.callerFor(req, runtimeAuth, access);
      // Per caller+app rate limit and in-flight cap (backendActionGuard.ts).
      const admit = admitBackendAction(
        backendActionKey({
          appId,
          userId: caller.loggedIn ? caller.userId : undefined,
          sessionToken: runtimeAuth?.sessionToken,
          shareToken: runtimeAuth?.shareToken,
          paprApiKey: runtimeAuth?.paprApiKey,
          ip: req.ip,
        }),
      );
      releaseSlot = admit.release;
      if (admit.overLimit) {
        console.warn(
          `[CloudAppHost] backend action limit ${admit.allowed ? "would block" : "blocked"} ` +
            `${appId}/${action.trim()} reason=${admit.reason}`,
        );
        if (!admit.allowed) {
          res.setHeader("Retry-After", String(admit.retryAfterSec));
          res.status(429).json({
            error:
              admit.reason === "in_flight"
                ? "Too many backend actions running at once for this app — wait for earlier calls to finish (save on idle/blur, one save in flight)."
                : "Too many backend actions — slow down (don't call backend actions on every keystroke or on a short timer).",
            reason: admit.reason,
            retryAfterSec: admit.retryAfterSec,
          });
          return;
        }
      }
      const loggedIn = caller.loggedIn;
      const callerEmail = loggedIn ? this.auth.getSessionEmail(req) : undefined;
      const callerIdentity = loggedIn
        ? {
            userId: caller.userId,
            ...(callerEmail ? { email: callerEmail } : {}),
          }
        : undefined;

      const result = await backend.runAction(runtimeAuth, {
        appId,
        action: action.trim(),
        params: body.params,
        timeoutMs: body.timeoutMs,
        bypassFresh,
        callerIdentity,
        loggedIn,
        dataSources,
        manifestContent: manifestFile?.content,
        cloudAccess: {
          orgId: access.orgId,
          namespaceId: access.namespaceId,
          userId: access.userId,
          canRead: access.canRead,
          canWrite: access.canWrite,
          mode: access.mode,
          role: access.role,
        },
      });

      res.json(result);
    } catch (err) {
      const message = (err as Error).message;
      const status = (err as { status?: number }).status;
      const ref = `${String((req.body as { appId?: unknown })?.appId ?? "?")}/${String(req.params.action ?? "")}`;
      // App setup problems (unknown action, missing keys, ACL) are the
      // publisher's to fix: return 4xx so they don't count as platform 5xx.
      if (status === 403 || status === 404 || status === 424) {
        console.warn(
          `[CloudAppHost] backend action ${ref} -> ${status}: ${message}`,
        );
        res.status(status).json({ error: message });
        return;
      }
      if (message.includes("(404)")) {
        res.status(404).json({ error: message });
        return;
      }
      if (message.includes("(422)")) {
        res.status(422).json({ error: message });
        return;
      }
      if (message.includes("(408)")) {
        res.status(408).json({ error: message });
        return;
      }
      console.error(`[CloudAppHost] backend action ${ref} failed: ${message}`);
      res.status(500).json({ error: message });
    } finally {
      releaseSlot();
    }
  }

  private async handleJobsList(req: Request, res: Response): Promise<void> {
    try {
      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res
          .status(403)
          .json({
            error: "Forbidden — open the app in this browser tab first",
          });
        return;
      }

      const access = await this.resolveAccess(req);
      if (!access?.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }

      const { jobs, count } = await listRuntimeJobs(runtimeAuth);
      res.json({ jobs, count });
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  }

  /**
   * Read a job's code, or create / change a job (MCP papr_get_job, papr_create_job, papr_update_job).
   * Owner or workspace team only: jobs run as the publisher with the publisher's keys.
   * Memory checks the same rule again and writes the job's files and record.
   */
  private async handleJobAuthoring(
    req: Request,
    res: Response,
    op: "get" | "save",
  ): Promise<void> {
    try {
      const runtimeAuth = await this.memoryRuntimeAuth(req);
      if (!runtimeAuth) {
        res
          .status(403)
          .json({
            error: "Forbidden — open the app in this browser tab first",
          });
        return;
      }
      const access = await this.resolveAccess(req);
      if (!access?.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }
      const allowed = op === "get" ? canReadJobCode(access) : canPublishJobs(access);
      if (!allowed) {
        res
          .status(403)
          .json({
            error:
              op === "get"
                ? "Only the app's owner, team, contributors and maintainers can see job code."
                : "Only the owner, team or a maintainer can change jobs on the live app. Contributors change them in Papr Work and propose them.",
            code: op === "get" ? "role_cannot_read_jobs" : "role_cannot_author_jobs",
          });
        return;
      }
      if (op === "get") {
        const jobId = String(req.params.jobId ?? "");
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(jobId)) {
          res.status(400).json({ error: "Invalid job id" });
          return;
        }
        res.json(await getRuntimeJob(runtimeAuth, jobId));
        return;
      }
      const { jobId, ...spec } = (req.body ?? {}) as RuntimeJobSpec & {
        jobId?: string;
      };
      if (jobId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(String(jobId))) {
        res.status(400).json({ error: "Invalid job id" });
        return;
      }
      const result = await saveRuntimeJob(runtimeAuth, jobId, spec);
      console.info(
        JSON.stringify({
          message: "[CloudAppHost] job saved",
          namespaceId: runtimeAuth.namespaceId,
          slug: runtimeAuth.slug,
          jobId:
            (result.job as { id?: string } | undefined)?.id ?? jobId ?? null,
          created: result.created === true,
        }),
      );
      res.json(result);
    } catch (err) {
      const status = err instanceof RuntimeJobAuthoringError ? err.status : 500;
      res.status(status).json({ error: (err as Error).message });
    }
  }

  private async handleJobStatus(req: Request, res: Response): Promise<void> {
    try {
      const jobId = req.params.jobId;
      if (!jobId || typeof jobId !== "string" || !jobId.trim()) {
        res.status(400).json({ error: "jobId is required" });
        return;
      }

      const runtimeAuth = await this.memoryRuntimeAuth(req);
      if (!runtimeAuth) {
        res
          .status(403)
          .json({
            error: "Forbidden — open the app in this browser tab first",
          });
        return;
      }

      const job = await getRuntimeJobStatus(runtimeAuth, jobId);
      if (!job) {
        res.status(404).json({ error: `Job not found: ${jobId}` });
        return;
      }
      const { id, name, type, status, lastRunAt, completedAt, executionCapability } = job;
      res.setHeader("Cache-Control", "no-store");
      // The memory read above is the per-job check. Signed-in callers who pass it get the
      // result (error + output); anonymous link visitors get state only.
      const access = await this.resolveAccess(req).catch(() => null);
      const withOutput = this.mayReadJobOutput(req, runtimeAuth, access);
      const { lastOutput, error } = job as { lastOutput?: string; error?: string };
      res.json({
        id, name, type, status, lastRunAt, completedAt, executionCapability,
        ...(withOutput && error ? { error } : {}),
        ...(withOutput && lastOutput ? { lastOutput } : {}),
      });
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      const denied = /\((401|403)\)/.test((err as Error).message);
      res.status(denied ? 403 : 502).json({ error: "Job status unavailable" });
    }
  }

  private publishRuntimeJobResult(result: {
    jobId: string;
    name?: string;
    status: string;
    error?: string | null;
    lastOutput?: string;
    stdout?: string;
  }): void {
    // With Pub/Sub push live, memory announces the result itself (with completedAt
    // and recordedAt). Publishing it here too sent every tab "completed" twice.
    if (this.jobEventsPush?.isActive() === true) {
      publishJobOutputProgress(result.jobId, result.stdout);
      return;
    }
    publishJobStatusChanged({
      jobId: result.jobId,
      name: result.name,
      status: result.status,
      error: result.error ?? undefined,
      lastOutput: result.lastOutput,
    });
    publishJobOutputProgress(result.jobId, result.stdout);
  }

  /** Memory server rejects job-run when only a share token is present (no Papr session). */
  private jobRunRequiresSignIn(runtimeAuth: AppRuntimeRouteAuth): boolean {
    return Boolean(
      runtimeAuth.shareToken &&
      !runtimeAuth.sessionToken &&
      !runtimeAuth.paprApiKey,
    );
  }

  private respondJobRunSignInRequired(req: Request, res: Response): void {
    const runtimeAuth = this.buildRuntimeAuth(req);
    const returnTo = resolveCloudAuthReturnToFromRequest(
      req,
      runtimeAuth
        ? { namespaceId: runtimeAuth.namespaceId, slug: runtimeAuth.slug }
        : undefined,
    );
    res.status(403).json({
      error:
        "Sign in to Papr to run agent jobs from this app. Invite links can use the app UI and backend actions, but AI jobs require a Papr account.",
      code: "job_run_sign_in_required",
      loginUrl: `/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
    });
  }

  /** "Open in Papr Work": one-time papr:// link for a signed-in visitor (null → download page). */
  private async handleDesktopHandoff(
    req: Request,
    res: Response,
  ): Promise<void> {
    const downloadUrl = "https://papr.ai/download";
    try {
      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res
          .status(403)
          .json({
            error: "Forbidden — open the app in this browser tab first",
          });
        return;
      }
      const view =
        typeof req.body?.view === "string"
          ? req.body.view.slice(0, 120)
          : undefined;
      const link = await createDesktopHandoff(runtimeAuth, view);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        url: link?.url ?? null,
        expiresAt: link?.expiresAt ?? null,
        downloadUrl,
      });
    } catch {
      res.json({ url: null, downloadUrl });
    }
  }

  private runRuntimeJobInBackground(
    runtimeAuth: AppRuntimeRouteAuth,
    input: {
      jobId: string;
      params?: Record<string, string>;
      timeoutMs?: number;
    },
  ): void {
    const startedAt = new Date().toISOString();
    void runRuntimeJob(runtimeAuth, {
      jobId: input.jobId,
      params: input.params,
      timeoutMs: input.timeoutMs,
      tier: "sandbox",
    })
      .then((result) => {
        this.publishRuntimeJobResult(result);
      })
      .catch((err: unknown) => {
        if (err instanceof RuntimeDesktopRequiredError) {
          publishJobStatusChanged({
            jobId: input.jobId,
            status: "failed",
            error: err.body.message,
          });
          return;
        }
        if (isRuntimeWaitTimeout(err)) {
          // The run is still going on the memory server (e.g. a sandbox node is
          // starting). Follow it by status rather than report a false failure.
          console.warn(
            `[CloudAppHost] /api/jobs/run still running after wait, tracking ${input.jobId}`,
          );
          void trackRuntimeJobUntilDone({
            jobId: input.jobId,
            startedAt,
            getStatus: async () => {
              const job = await getRuntimeJobStatus(runtimeAuth, input.jobId);
              return job
                ? { ...job, error: (job as { error?: string | null }).error }
                : null;
            },
            onDone: (job) => {
              // Memory publishes the result itself when push is live.
              if (this.jobEventsPush?.isActive() === true) return;
              publishJobStatusChanged({
                jobId: input.jobId,
                name: job.name,
                status: String(job.status),
                error: job.error ?? undefined,
                lastOutput: job.lastOutput,
              });
            },
            onGiveUp: () => {
              console.warn(
                `[CloudAppHost] stopped tracking ${input.jobId}: no final status`,
              );
            },
          });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `[CloudAppHost] /api/jobs/run background error for ${input.jobId}:`,
          message,
        );
        const needsSignIn =
          message.includes("Sign in required") ||
          message.includes("not available on share links");
        publishJobStatusChanged({
          jobId: input.jobId,
          status: "failed",
          error: needsSignIn
            ? "Sign in to Papr to run agent jobs from this app."
            : message,
        });
      });
  }

  private async handleJobRun(req: Request, res: Response): Promise<void> {
    try {
      const body = req.body as {
        jobId?: string;
        wait?: boolean;
        params?: Record<string, string>;
        timeoutMs?: number;
      };
      if (!body.jobId) {
        res.status(400).json({ error: "jobId is required" });
        return;
      }

      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res
          .status(403)
          .json({
            error: "Forbidden — open the app in this browser tab first",
          });
        return;
      }

      const access = await this.resolveAccess(req);
      if (!access?.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth);
        return;
      }

      if (!canRunJobs(access)) {
        res.status(403).json({ error: "Job run not allowed" });
        return;
      }

      const credentialsOk = await this.credentials.ensureCredentialsForApi(
        req,
        res,
        runtimeAuth,
      );
      if (!credentialsOk) {
        return;
      }

      const jobInput = {
        jobId: body.jobId,
        params: mergeVerifiedCallerJobParams(
          body.params,
          this.callerFor(req, runtimeAuth, access).loggedIn,
          {
            userId: this.callerFor(req, runtimeAuth, access).userId,
            email: this.auth.getSessionEmail(req),
          },
        ),
        timeoutMs: body.timeoutMs,
      };

      // Fail synchronously so papr-auth-guard can show login (fire-and-forget
      // would return 200 before memory server rejects share-link-only callers).
      if (this.jobRunRequiresSignIn(runtimeAuth)) {
        this.respondJobRunSignInRequired(req, res);
        return;
      }

      // Default: fire-and-forget (matches desktop gateway). Agent jobs can run
      // many minutes — Cloud Run request timeout is 60s, so blocking here 504s.
      if (body.wait !== true) {
        // Fire-and-forget would return "running" before memory's 409, so check
        // placement first and answer "needs Papr Work desktop" synchronously.
        const summary = await getRuntimeJobStatus(
          runtimeAuth,
          body.jobId,
        );
        if (!summary) {
          res.status(404).json({ error: "Job not found" });
          return;
        }
        if (summary.executionCapability === "local-only") {
          // Memory answers fast either way: it queues the run on the owner's Mac when
          // Papr Work is open there, or refuses with "needs Papr Work desktop" (409, caught below).
          const queued = await runRuntimeJob(runtimeAuth, {
            ...jobInput,
            tier: "sandbox",
          });
          res.json({
            jobId: queued.jobId,
            status: queued.status,
            lastOutput: queued.lastOutput,
            backend: queued.backend,
          });
          return;
        }
        this.runRuntimeJobInBackground(runtimeAuth, jobInput);
        res.json({ jobId: body.jobId, status: "running" });
        return;
      }

      const result = await runRuntimeJob(runtimeAuth, {
        ...jobInput,
        tier: "sandbox",
      });

      this.publishRuntimeJobResult(result);

      res.json({
        jobId: result.jobId,
        status: result.status,
        exitCode: result.exitCode,
        error: result.error,
        lastOutput: result.lastOutput,
        backend: result.backend,
        tier: result.tier,
      });
    } catch (err) {
      if (err instanceof RuntimeDesktopRequiredError) {
        res.status(409).json(err.body);
        return;
      }
      const message = (err as Error).message;
      if (message.includes("(422)")) {
        res.status(422).json({ error: message });
        return;
      }
      if (message.includes("(403)")) {
        const needsSignInForJobs =
          message.includes("Sign in required") ||
          message.includes("not available on share links");
        if (needsSignInForJobs) {
          this.respondJobRunSignInRequired(req, res);
          return;
        }
        res.status(403).json({ error: message });
        return;
      }
      if (message.includes("(408)")) {
        res.status(408).json({ error: message });
        return;
      }
      res.status(500).json({ error: message });
    }
  }

  private async handleInternalAppRepoCommitted(
    req: Request,
    res: Response,
  ): Promise<void> {
    if (!(await this.verifyCloudAppHostInternalKey(req, res))) {
      return;
    }

    const { parseAppRepoCommittedPayload } =
      await import("../syncV3/appRepoCommittedInbound.js");
    const event = parseAppRepoCommittedPayload(req.body);
    if (!event) {
      res.status(400).json({ error: "Invalid app-repo-committed payload" });
      return;
    }

    try {
      const { receiveAppRepoCommittedEvent } =
        await import("../syncV3/appRepoRevisionSubscriber.js");
      await receiveAppRepoCommittedEvent(event);

      // Learned from this instance's own access checks; the memory lookup is
      // only needed for an app this instance hasn't served yet.
      const slug =
        lookupCachedSlugForApp(event.namespaceId, event.appId) ??
        (await this.resolvePublishSlugForApp(event.appId));
      if (slug) {
        invalidateRepoCacheForPublishedApp(event.namespaceId, slug);
        // The event carries the new commit: serve it by SHA right away instead of
        // asking GitHub for the branch head (that lookup 403s from Cloud Run, and
        // the branch-name fallback is CDN-cached for ~5 min).
        pinPublishedAppCommit(event.namespaceId, slug, event.commitSha);
        res.json({ ok: true, appId: event.appId, cacheInvalidated: true });
        return;
      }

      invalidateRepoCacheForNamespace(event.namespaceId);
      res.json({ ok: true, appId: event.appId, cacheInvalidated: true });
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  }

  private async resolvePublishSlugForApp(
    appId: string,
  ): Promise<string | null> {
    try {
      const resp = await runtimeFetch(
        `${getMemoryServerBaseUrl()}/v1/cloud/apps/publish/${encodeURIComponent(appId)}`,
        {
          method: "GET",
          headers: {
            "X-Cloud-App-Host-Key": getCloudAppHostKey(),
          },
        },
      );
      if (!resp.ok) {
        return null;
      }
      const payload = (await resp.json()) as {
        slug?: string;
        enabled?: boolean;
      };
      if (payload.enabled === false) {
        return null;
      }
      const slug = payload.slug?.trim();
      return slug && slug.length > 0 ? slug : null;
    } catch {
      return null;
    }
  }

  private async handleInternalAppAccessUpdated(
    req: Request,
    res: Response,
  ): Promise<void> {
    if (!(await this.verifyCloudAppHostInternalKey(req, res))) {
      return;
    }

    const body = req.body as {
      namespaceId?: string;
      slug?: string;
      appId?: string;
      allowedUserIds?: string[];
      allowedEmails?: string[];
      allowedEmailDomains?: string[];
      shareAllowlist?: {
        allowedUserIds?: string[];
        allowedEmails?: string[];
        allowedEmailDomains?: string[];
      };
    };
    const namespaceId = body.namespaceId?.trim();
    const slug = body.slug?.trim();
    if (!namespaceId || !slug) {
      res.status(400).json({ error: "namespaceId and slug are required" });
      return;
    }

    const allowlist = shareAllowlistFromPushBody(body);
    setSharePeopleAllowlistPush({
      namespaceId,
      slug,
      appId: body.appId?.trim(),
      allowlist,
    });

    invalidateAccessCacheForPublishedApp(namespaceId, slug);
    invalidateRuntimeShareAllowlistCache();
    if (body.appId?.trim()) {
      invalidateMemoryShareAllowlistCache(body.appId.trim());
    } else {
      invalidateMemoryShareAllowlistCache();
    }
    res.json({
      ok: true,
      cacheInvalidated: true,
      scope: "access",
      allowlistStored: allowlist !== undefined,
    });
  }

  private async handleInternalAppRevisionUpdated(
    req: Request,
    res: Response,
  ): Promise<void> {
    if (!(await this.verifyCloudAppHostInternalKey(req, res))) {
      return;
    }

    const body = req.body as {
      namespaceId?: string;
      slug?: string;
      commitSha?: string;
    };
    const namespaceId = body.namespaceId?.trim();
    const slug = body.slug?.trim();
    if (!namespaceId || !slug) {
      res.status(400).json({ error: "namespaceId and slug are required" });
      return;
    }

    invalidateRepoCacheForPublishedApp(namespaceId, slug);
    if (typeof body.commitSha === "string") {
      pinPublishedAppCommit(namespaceId, slug, body.commitSha);
    }

    const runtimeAuth: AppRuntimeRouteAuth = { namespaceId, slug };
    void import("./warmDeploySnapshot.js")
      .then(({ warmDeploySnapshotForPublishedApp }) =>
        warmDeploySnapshotForPublishedApp(runtimeAuth),
      )
      .then((result) => {
        if (result.warmed > 0) {
          console.log(
            `[CloudAppHost] Deploy snapshot warmed ${result.warmed} file(s) ` +
              `for ${namespaceId}/${slug} @ ${result.revision}`,
          );
        }
      })
      .catch((err: Error) => {
        console.warn(
          `[CloudAppHost] Deploy snapshot warm failed for ${namespaceId}/${slug}:`,
          err.message.slice(0, 120),
        );
      });

    res.json({ ok: true, cacheInvalidated: true });
  }

  /** Shared key, plus a Google identity token from our service accounts (googleIdToken.ts). */
  private async verifyCloudAppHostInternalKey(
    req: Request,
    res: Response,
  ): Promise<boolean> {
    if (!this.verifyCloudAppHostInternalKeyOnly(req, res)) {
      return false;
    }
    const mode = internalIdTokenMode();
    if (mode === "off") {
      return true;
    }
    const check = await checkInternalCaller(req.header("authorization"));
    if (check.ok) {
      return true;
    }
    console.warn(
      JSON.stringify({
        event: "internal_id_token_rejected",
        mode,
        path: req.path,
        reason: check.reason,
      }),
    );
    if (mode === "enforce") {
      res.status(401).json({ error: "Unauthorized" });
      return false;
    }
    return true;
  }

  private verifyCloudAppHostInternalKeyOnly(
    req: Request,
    res: Response,
  ): boolean {
    // _PREVIOUS is set only during a key rotation (see docs/security/host-key-rotation.md).
    const accepted = [
      getServiceSecret("PAPR_CLOUD_APP_HOST_KEY"),
      process.env.PAPR_CLOUD_APP_HOST_KEY_PREVIOUS?.trim(),
    ].filter((k): k is string => Boolean(k));
    const providedKey = String(
      req.headers["x-cloud-app-host-key"] ?? "",
    ).trim();
    if (
      accepted.length === 0 ||
      !providedKey ||
      !accepted.includes(providedKey)
    ) {
      res.status(401).json({ error: "Unauthorized" });
      return false;
    }
    return true;
  }

  private async handleInternalDbChanged(
    req: Request,
    res: Response,
  ): Promise<void> {
    if (!(await this.verifyCloudAppHostInternalKey(req, res))) {
      return;
    }

    const body = req.body as {
      jobId?: string;
      dbId?: string;
      tables?: string[];
    };
    const jobId = body.jobId?.trim();
    const dbId = body.dbId?.trim();
    if (!jobId && !dbId) {
      res.status(400).json({ error: "jobId or dbId is required" });
      return;
    }

    publishDbChanged({
      ...(jobId ? { jobId } : {}),
      ...(dbId ? { dbId } : {}),
      tables: Array.isArray(body.tables) ? body.tables : [],
    });
    res.json({ ok: true });
  }

  private async handleAppRevision(req: Request, res: Response): Promise<void> {
    try {
      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      const access = await this.resolveAccess(req);
      if (!access?.canRead) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      const bypassFresh = shouldBypassRepoFileCache(req.headers);
      const revision = await resolvePublishedAppRevision(runtimeAuth, {
        bypassFresh,
      });
      if (!revision) {
        res.status(404).json({ error: "Revision unavailable" });
        return;
      }

      res.setHeader("Cache-Control", "no-cache, must-revalidate");
      const metaFile = await fetchCachedRuntimeRepoFile(
        runtimeAuth,
        PAPR_APP_META_RELATIVE_PATH,
        { bypassFresh },
      );
      const meta = metaFile
        ? readCloudAppMetaFromContent(metaFile.content)
        : null;
      const requiredSchemaVersion = normalizeRequiredSchemaVersion(
        meta?.requiredSchemaVersion,
      );

      let schemaPayload: ReturnType<typeof toAppRevisionSchemaPayload>;
      if (requiredSchemaVersion) {
        const config = await this.loadDataSources(runtimeAuth);
        const gate = await evaluateCloudAppSchemaGateCached({
          turso: this.turso,
          runtimeAuth,
          orgId: access.orgId,
          namespaceId: access.namespaceId,
          userId: access.userId,
          callerUserId: runtimeAuth.externalUserId,
          config,
          currentRevision: revision,
        });
        schemaPayload = toAppRevisionSchemaPayload(revision, gate);
      } else {
        schemaPayload = {
          revision,
          requiredSchemaVersion: null,
          remoteSchemaVersion: null,
          schemaReady: true,
          schemaSyncing: false,
        };
      }

      const commit = await resolveAppServedCommit(runtimeAuth);
      res.json(commit ? { ...schemaPayload, commit } : schemaPayload);
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err)) return;
      res.status(500).json({ error: (err as Error).message });
    }
  }

  private async handlePublishedAppFile(
    req: Request,
    res: Response,
    requestedPath: string,
  ): Promise<void> {
    try {
      if (this.maybeExchangeShareToken(req, res)) {
        return;
      }

      if (this.maybeTrailingSlashRedirect(req, res, requestedPath)) {
        return;
      }

      if (requestedPath.includes("..")) {
        res.status(400).send("Invalid app path");
        return;
      }

      if (isPrivateAppPath(requestedPath)) {
        res.status(404).send("Not found");
        return;
      }

      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res.status(403).send("Forbidden");
        return;
      }

      const access = await this.resolveAccess(req);
      const previewAsset = requestedPath === "opengraph-icon" ||
        requestedPath === "opengraph-image" || requestedPath === CLOUD_APP_MANIFEST_PATH;
      if (previewAsset && !access?.canRead &&
          !(await appExists(runtimeAuth.namespaceId, runtimeAuth.slug))) {
        missingApp(res);
        return;
      }
      if (previewAsset) res.locals.responseKind = "app_preview";
      if (
        requestedPath === "opengraph-icon" ||
        requestedPath === "opengraph-image"
      ) {
        await this.handleOpenGraphIcon(
          req,
          res,
          runtimeAuth,
          access?.canRead === true,
          requestedPath === "opengraph-image" ? "card" : "icon",
        );
        return;
      }

      if (requestedPath === CLOUD_APP_MANIFEST_PATH) {
        await this.handleWebAppManifest(
          req,
          res,
          runtimeAuth,
          access?.canRead === true,
        );
        return;
      }

      if (
        requestedPath === "papr-cover" ||
        requestedPath === "papr-cover-video"
      ) {
        await this.handleSharedCover(
          res,
          runtimeAuth,
          access?.canRead === true,
          requestedPath === "papr-cover-video",
        );
        return;
      }

      if (!access?.canRead) {
        if (requestedPath === "index.html") {
          await this.sendShareGatePreview(req, res, runtimeAuth);
          return;
        }
        // Only page loads get the sign-in page. A .js/.css answered with that HTML at
        // 200 looked like a working asset and broke the app with a MIME error.
        await this.respondAccessDenied(req, res, runtimeAuth, {
          html: isPublishedPageRequest(requestedPath),
        });
        return;
      }

      if (requestedPath === "credentials/setup") {
        await this.credentials.serveCredentialSetupPage(req, res, runtimeAuth);
        return;
      }

      const credentialsOk = await this.credentials.ensureCredentialsForApp(
        req,
        res,
        runtimeAuth,
        requestedPath,
        true,
      );
      if (!credentialsOk) {
        return;
      }

      if (access) {
        void this.warmLinkedTursoSources(runtimeAuth, access).catch(() => {});
      }

      await this.sendAppFile(req, res, runtimeAuth, requestedPath, access);
    } catch (err) {
      if (await respondIfSessionEnded(req, res, err, { html: isPublishedPageRequest(requestedPath) })) return;
      res.status(500).send("Could not load app");
    }
  }

  private async sendShareGatePreview(
    req: Request,
    res: Response,
    runtimeAuth: AppRuntimeRouteAuth,
  ): Promise<void> {
    const publicBaseUrl = getCloudAppPublicBaseUrl(req);
    const hasSession = Boolean(runtimeAuth.sessionToken);
    // Prefer publish-catalog branding for unsigned visitors; repo metadata when signed in.
    const canReadRepo = hasSession;
    const published = await resolvePublishedApp(
      runtimeAuth.namespaceId,
      runtimeAuth.slug,
      runtimeAuth.sessionToken,
    );
    // Nothing published here at all (scanner paths like /_profiler/phpinfo/): 404.
    // A private app the visitor can't resolve still gets its named sign-in page.
    if (!published && !(await appExists(runtimeAuth.namespaceId, runtimeAuth.slug))) {
      missingApp(res);
      return;
    }
    const meta = await resolveCloudAppPreviewMeta({
      runtimeAuth,
      publicBaseUrl,
      canReadRepo,
      publishedApp: published,
    });
    const iconSvg = await resolvePreviewIconSvg(
      runtimeAuth,
      canReadRepo,
      published,
    );
    const returnTo = resolveCloudAuthReturnToFromRequest(req, {
      namespaceId: runtimeAuth.namespaceId,
      slug: runtimeAuth.slug,
    });
    const loginUrl = buildCloudAuthLoginUrl(returnTo, "login");
    const signupUrl = buildCloudAuthLoginUrl(returnTo, "signup");
    const presentation = resolveShareGatePresentation({
      hasSession,
      hasShareToken: Boolean(runtimeAuth.shareToken),
      visibility: published?.visibility,
    });
    // Workspace brand: the gate's accent (Continue button, links) follows --brand-primary.
    const brandTag = await getPublishedBrandStyleTag(
      runtimeAuth.namespaceId,
    ).catch(() => "");
    res.locals.responseKind = "access_gate";
    res
      .status(200)
      .setHeader("Content-Type", "text/html; charset=utf-8")
      .send(
        injectBrandStyleTag(
          buildShareGateLandingHtml(
            meta,
            loginUrl,
            presentation,
            iconSvg,
            signupUrl,
          ),
          brandTag,
        ),
      );
  }

  /**
   * Owner-approved cover for Community/Team catalog cards: papr-cover.json points at a
   * CDN-public App File (redirect); papr-cover.txt is the inline fallback.
   */
  private async handleSharedCover(
    res: Response,
    runtimeAuth: AppRuntimeRouteAuth,
    canReadRepo: boolean,
    video = false,
  ): Promise<void> {
    if (!canReadRepo) {
      res.status(404).send("Not found");
      return;
    }
    const pointerFile = await fetchCachedRuntimeRepoFile(
      runtimeAuth,
      "papr-cover.json",
    ).catch(() => null);
    if (pointerFile) {
      try {
        const pointer = JSON.parse(pointerFile.content) as {
          url?: unknown;
          videoUrl?: unknown;
        };
        // papr-cover-video: the owner-shared preview loop (MP4), when there is one.
        if (video) {
          if (
            typeof pointer.videoUrl === "string" &&
            /^https:\/\//.test(pointer.videoUrl)
          ) {
            res.setHeader("Cache-Control", "public, max-age=300");
            res.redirect(302, pointer.videoUrl);
          } else {
            res.status(404).send("Not found");
          }
          return;
        }
        if (
          typeof pointer.url === "string" &&
          /^https:\/\//.test(pointer.url)
        ) {
          res.setHeader("Cache-Control", "public, max-age=300");
          res.redirect(302, pointer.url);
          return;
        }
      } catch {
        // fall through to the inline cover
      }
    }
    if (video) {
      res.status(404).send("Not found");
      return;
    }
    const file = await fetchCachedRuntimeRepoFile(
      runtimeAuth,
      "papr-cover.txt",
    ).catch(() => null);
    const m = file
      ? /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/s.exec(
          file.content.trim(),
        )
      : null;
    if (!m) {
      res.status(404).send("Not found");
      return;
    }
    res.setHeader("Content-Type", m[1]!);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(Buffer.from(m[2]!, "base64"));
  }

  private async handleOpenGraphIcon(
    _req: Request,
    res: Response,
    runtimeAuth: AppRuntimeRouteAuth,
    canReadRepo: boolean,
    shape: "icon" | "card" = "icon",
  ): Promise<void> {
    const iconSource = await resolvePreviewIconSource(runtimeAuth, canReadRepo);
    let { body, contentType } = await rasterizePreviewIconForOpenGraph(
      iconSource,
      shape,
    );
    // Web App Manifest asks for a true 192×192 alongside the 512×512.
    if (
      shape === "icon" &&
      _req.query["size"] === "192" &&
      contentType === "image/png"
    ) {
      try {
        const sharp = (await import("sharp")).default;
        body = await sharp(body).resize(192, 192).png().toBuffer();
      } catch {
        // sharp missing → serve the 512 as-is
      }
    }
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(body);
  }

  /**
   * Per-app Web App Manifest → Chrome/Edge show "Install" for this app.
   * Served like opengraph-icon: no access gate (same title/description the
   * share-gate page already exposes); signed-in readers get repo metadata.
   */
  private async handleWebAppManifest(
    req: Request,
    res: Response,
    runtimeAuth: AppRuntimeRouteAuth,
    canReadRepo: boolean,
  ): Promise<void> {
    const meta = await resolveCloudAppPreviewMeta({
      runtimeAuth,
      publicBaseUrl: getCloudAppPublicBaseUrl(req),
      canReadRepo,
    });
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(JSON.stringify(buildWebAppManifest(meta)));
  }

  private async sendAppFile(
    req: Request,
    res: Response,
    runtimeAuth: AppRuntimeRouteAuth,
    requestedPath: string,
    access: AppAccessContext | null = null,
  ): Promise<void> {
    // Browser reload (F5 / hard reload) bypasses SWR so synced changes appear immediately.
    const bypassFresh = shouldBypassRepoFileCache(req.headers);

    if (requestedPath === "index.html") {
      await this.sendPublishedIndexHtml(
        req,
        res,
        runtimeAuth,
        access,
        bypassFresh,
      );
      return;
    }

    const file = await fetchCachedRuntimeRepoFile(runtimeAuth, requestedPath, {
      bypassFresh,
    });
    if (!file) {
      res.status(404).send("Not found");
      return;
    }

    const ext = path.extname(requestedPath).toLowerCase();
    let content = file.content;
    let contentType = getMiniAppContentType(ext) || file.contentType;
    let transpiled = false;

    const isDistAsset = requestedPath.startsWith("dist/");
    if (!isDistAsset && isMiniAppTypeScriptFile(requestedPath)) {
      const transpileResult = await getCachedTranspiledTypeScript(
        runtimeAuth,
        requestedPath,
        content,
      );
      if (!transpileResult.success) {
        const location =
          transpileResult.line !== undefined
            ? ` at line ${transpileResult.line}`
            : "";
        res
          .status(500)
          .send(
            `TypeScript compilation error${location}: ${transpileResult.message ?? "Unknown error"}`,
          );
        return;
      }
      content = transpileResult.code ?? content;
      contentType = "text/javascript; charset=utf-8";
      transpiled = true;
    }

    const versioned =
      typeof req.query?.v === "string" && req.query.v.length > 0;
    const cachePolicy = cacheControlForAppAsset(requestedPath, {
      transpiled,
      versioned,
    });
    if (cachePolicy) {
      res.setHeader("Cache-Control", cachePolicy.cacheControl);
      if (cachePolicy.cdnCacheControl) {
        res.setHeader("CDN-Cache-Control", cachePolicy.cdnCacheControl);
      }
    }

    res.setHeader("Content-Type", contentType);
    res.send(content);
  }

  private async sendPublishedIndexHtml(
    req: Request,
    res: Response,
    runtimeAuth: AppRuntimeRouteAuth,
    access: AppAccessContext | null,
    bypassFresh: boolean,
  ): Promise<void> {
    const publicBaseUrl = getCloudAppPublicBaseUrl(req);
    // Workspace brand: same --brand-* tag the desktop adds. Fetched alongside the
    // bundle so it adds no wait; a failed lookup just means no brand tag.
    const brandTagPromise = getPublishedBrandStyleTag(
      runtimeAuth.namespaceId,
    ).catch(() => "");
    const [bundle, previewMeta] = await Promise.all([
      prefetchIndexHtmlRepoFiles(runtimeAuth, { bypassFresh }),
      resolveCloudAppPreviewMeta({
        runtimeAuth,
        publicBaseUrl,
        canReadRepo: true,
      }),
    ]);
    if (!bundle.indexHtml) {
      res.status(404).send("Not found");
      return;
    }

    let content = bundle.indexHtml.content;
    const revision = bundle.revision;
    const distBundle = bundle.distJs;
    const distCss = bundle.distCss;

    if (distBundle) {
      const { rewriteHtmlForBundledDist, appendDistAssetCacheBusters } =
        await import("../../utils/miniAppBuild.js");
      const { createHash } = await import("node:crypto");
      content = rewriteHtmlForBundledDist(content, {
        hasDistCss: distCss !== null,
      });
      const appJsHash = createHash("sha256")
        .update(distBundle.content)
        .digest("hex")
        .slice(0, 16);
      content = appendDistAssetCacheBusters(content, {
        appJs: appJsHash,
        ...(distCss
          ? {
              appCss: createHash("sha256")
                .update(distCss.content)
                .digest("hex")
                .slice(0, 16),
            }
          : {}),
      });

      if (revision) {
        content = injectPaprAppRevisionMeta(content, revision);
      }
    } else if (revision) {
      const { appendLegacyTypeScriptCacheBusters } =
        await import("../../utils/miniAppBuild.js");
      content = appendLegacyTypeScriptCacheBusters(content, revision);
      content = injectPaprAppRevisionMeta(content, revision);
    }

    if (revision) {
      // Everything else the page links (plain .css/.js/.svg) gets the publish
      // revision too, so a new publish is a new URL — no stale hour-long cache.
      const { appendStaticAssetCacheBusters } =
        await import("../../utils/miniAppBuild.js");
      content = appendStaticAssetCacheBusters(
        content,
        revision,
        bundle.fileVersion ?? undefined,
      );
    }

    if (access) {
      this.warmSchemaGateInBackground(runtimeAuth, access, revision ?? null);
    }

    content = injectCloudAppPreviewIntoHtml(
      injectPublishedAppBaseHref(
        injectPaprCloudContextMeta(
          content,
          runtimeAuth.namespaceId,
          runtimeAuth.slug,
        ),
        publishedAppBaseHref(runtimeAuth.namespaceId, runtimeAuth.slug),
      ),
      previewMeta,
      runtimeAuth.namespaceId,
      runtimeAuth.slug,
    );

    content = injectBrandStyleTag(content, await brandTagPromise);

    const platformScripts = [
      `<script src="${versionedSdkUrl("/__papr__/papr-native-dialog-shim.js")}"></script>`,
      `<script src="${versionedSdkUrl("/__papr__/papr-auth-guard.js")}" defer></script>`,
      `<script src="${versionedSdkUrl("/__papr__/papr-version-check.js")}" defer></script>`,
    ].join("\n");
    if (content.includes("</head>")) {
      content = content.replace("</head>", `${platformScripts}\n</head>`);
    } else {
      content = platformScripts + "\n" + content;
    }

    // The app's own "/__papr__/…" module imports go to a URL that changes with the SDK.
    content = injectSdkImportMap(content);

    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(content);
  }

  private async handleAppFile(req: Request, res: Response): Promise<void> {
    try {
      const appId = req.params[0];
      const wildcard = req.params[1];
      const requestedPath =
        typeof wildcard === "string" && wildcard.length > 0
          ? wildcard
          : "index.html";

      if (requestedPath.includes("..")) {
        res.status(400).send("Invalid app path");
        return;
      }

      const runtimeAuth = this.buildRuntimeAuth(req);
      if (!runtimeAuth) {
        res.status(403).send("Forbidden");
        return;
      }

      const access = await this.resolveAccess(req, appId);
      if (!access?.canRead) {
        await this.respondAccessDenied(req, res, runtimeAuth, { html: true });
        return;
      }

      void this.warmLinkedTursoSources(runtimeAuth, access).catch(() => {});

      await this.sendAppFile(req, res, runtimeAuth, requestedPath, access);
    } catch (err) {
      res.status(500).send((err as Error).message);
    }
  }
}

/** Navigations (no extension, or .html) — everything else is an asset or API call. */
export function isPublishedPageRequest(requestedPath: string): boolean {
  const last = requestedPath.split("/").pop() ?? "";
  if (!last.includes(".")) return true;
  return /\.html?$/i.test(last);
}
