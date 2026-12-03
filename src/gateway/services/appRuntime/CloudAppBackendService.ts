/**
 * Cloud App Host backend executor — runs handlers at the edge from cached repo files.
 *
 * Handlers are bundled at publish time (backend/bundle.json) and served from git
 * via fetchCachedRuntimeRepoFile. Vault keys are resolved via memory vault-resolve
 * only (secrets never stored on the edge).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AppBackendRunResult,
  AppBackendWebhookVerify,
} from "../../../core/types/appBackend.js";
import { sanitizeError } from "../../../core/tools/security.js";
import {
  filterVaultKeyNames,
  PAPR_GATEWAY_URL_ENV,
} from "../../../core/utils/platformInjectedEnvKeys.js";
import {
  loadBackendHandlerContent,
  loadBackendRevisionArtifacts,
  loadBackendModuleContent,
} from "./backendArtifactCache.js";
import { isTeamAccessMode } from "./miniAppAccess.js";
import {
  buildBackendActionEnv,
  resolveActionTimeoutMs,
  runBackendHandler,
  type MiniAppCallerIdentity,
} from "./appBackendRunner.js";
import { fetchCachedRuntimeRepoFile } from "./cloudAppHostCache.js";
import { resolveBackendPythonModules } from "./backendPythonImports.js";
import {
  fetchRuntimeDbToken,
  resolveRuntimeVaultEnv,
  type RuntimeVaultResolveResult,
} from "./memoryRuntimeClient.js";
import type { AppAccessContext, AppRuntimeRouteAuth } from "./types.js";
import { assertActionAclAllowed } from "./actionAcl.js";
import {
  collectBackendDatabaseSecrets,
  resolveCloudAppBackendDatabaseEnv,
} from "./appBackendDatabase.js";
import {
  mintBackendDbProxyEnv,
  revokeBackendDbProxyToken,
} from "./backendDbProxy.js";
import { parseDataSourcesFile, type AppDataSourcesFile } from "../appDataSources.js";
import { hydrateCloudDatabaseRegistry } from "./cloudDatabaseRegistry.js";

const CLOUD_APP_HOST_PORT = Number(
  process.env.PORT ?? process.env.CLOUD_APP_HOST_PORT ?? 8787,
);

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Actions that declare `effect: "write"` or `"external"` change data or reach
 * outside Papr — refuse them up front for callers without write access (same
 * rule as /api/db/write). Undeclared actions are still safe: every DB write
 * they make goes through the backend DB proxy, which enforces canWrite.
 */
export function assertActionEffectAllowed(
  actionName: string,
  effect: string | undefined,
  access: { canWrite: boolean } | undefined,
): void {
  if (!access || access.canWrite) return;
  if (effect === "write" || effect === "external") {
    throw Object.assign(
      new Error(
        `Action "${actionName}" ${effect === "write" ? "changes data" : "acts outside Papr"}; ` +
          "this link is read-only.",
      ),
      { status: 403 },
    );
  }
}

/**
 * Cloud backend handlers get the backend DB proxy only — for every caller,
 * including the publisher. The proxy enforces canWrite, :caller_id binding,
 * read-only probe sessions and engine-table guards; a direct Turso URL/token
 * would let a handler go around all of them.
 */
export function stripDirectDbCredentials(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === "PAPR_DB_URL" || key === "PAPR_DB_AUTH_TOKEN") continue;
    if (key.startsWith("PAPR_DB_") && (key.endsWith("_URL") || key.endsWith("_AUTH_TOKEN"))) continue;
    if (key === "PAPR_DB_MODE" && value === "turso") continue;
    if (key.startsWith("PAPR_DB_") && key.endsWith("_MODE") && value === "turso") continue;
    out[key] = value;
  }
  return out;
}

/**
 * Compare a handler against its backend/bundle.json fingerprint.
 *
 * Both files come from the same commit of the same repo, so a mismatch means
 * the bundle is stale — e.g. an accepted proposal changed the handler (proposals
 * never carry build outputs) and the publisher has not rebuilt yet. It is not a
 * tamper signal: anyone who can commit the handler can commit bundle.json.
 * Refusing to run turned every accepted backend change into a broken action
 * until the publisher's desktop republished, so this only reports staleness.
 */
export function checkBundleFingerprint(
  actionName: string,
  handlerContent: string,
  bundle: { actions?: Record<string, { sha256: string }> } | null,
): { stale: false } | { stale: true; expected: string; actual: string } {
  const expected = bundle?.actions?.[actionName]?.sha256;
  if (!expected) return { stale: false };
  const actual = sha256(handlerContent);
  return actual === expected ? { stale: false } : { stale: true, expected, actual };
}

/** Verified webhook request, as handed to the handler. */
export interface WebhookRunInput {
  method: string;
  /** Lower-cased, credentials already stripped. */
  headers: Record<string, string>;
  query: Record<string, string>;
  body: Buffer;
  deliveryId?: string;
}

/** Bodies up to this size are also inlined as PAPR_WEBHOOK_BODY (Linux caps one env string at 128 KiB). */
export const WEBHOOK_INLINE_BODY_MAX = 64 * 1024;

/**
 * Webhook actions run only from a verified /hooks request, and /hooks runs
 * only webhook actions. Either mix-up is a 403.
 */
export function assertWebhookEntryAllowed(
  actionName: string,
  isWebhookAction: boolean,
  viaWebhook: boolean,
): void {
  if (isWebhookAction && !viaWebhook) {
    throw Object.assign(
      new Error(`"${actionName}" is a webhook: it only runs from a signed request to /hooks/…`),
      { status: 403 },
    );
  }
  if (!isWebhookAction && viaWebhook) {
    throw Object.assign(new Error("Webhook not found"), { status: 404 });
  }
}

export const WEBHOOK_MAX_TIMEOUT_MS = 240_000;

/** The token-auth secret travels in a header/query param: never hand it to the handler. */
export function withoutWebhookSecret(
  hook: WebhookRunInput,
  verify: AppBackendWebhookVerify,
): WebhookRunInput {
  if (verify.type !== "token") return hook;
  const headers = { ...hook.headers };
  const query = { ...hook.query };
  if (verify.header) delete headers[verify.header.toLowerCase()];
  if (verify.query) delete query[verify.query];
  return { ...hook, headers, query };
}

/** Adds PAPR_WEBHOOK_* to env. Returns the private temp dir holding the body (caller removes it). */
export async function writeWebhookEnv(
  env: Record<string, string>,
  hook: WebhookRunInput,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "papr-hook-"));
  const bodyFile = path.join(dir, "body");
  await fs.writeFile(bodyFile, hook.body, { mode: 0o600 });
  env.PAPR_WEBHOOK = "1";
  env.PAPR_WEBHOOK_METHOD = hook.method;
  env.PAPR_WEBHOOK_HEADERS = JSON.stringify(hook.headers);
  env.PAPR_WEBHOOK_QUERY = JSON.stringify(hook.query);
  env.PAPR_WEBHOOK_BODY_FILE = bodyFile;
  env.PAPR_WEBHOOK_BODY_BYTES = String(hook.body.length);
  if (hook.body.length <= WEBHOOK_INLINE_BODY_MAX) {
    env.PAPR_WEBHOOK_BODY = hook.body.toString("utf8");
  }
  if (hook.deliveryId) env.PAPR_WEBHOOK_DELIVERY_ID = hook.deliveryId;
  return dir;
}

export class CloudAppBackendService {
  async runAction(
    auth: AppRuntimeRouteAuth,
    input: {
      appId: string;
      action: string;
      params?: Record<string, string>;
      timeoutMs?: number;
      bypassFresh?: boolean;
      callerIdentity?: MiniAppCallerIdentity;
      loggedIn?: boolean;
      /** Preloaded by schema gate — skips duplicate repo fetches + registry hydrate. */
      dataSources?: AppDataSourcesFile;
      /** Preloaded in parallel with data-sources — skips manifest repo fetch. */
      manifestContent?: string;
      cloudAccess?: {
        orgId: string;
        namespaceId: string;
        userId: string;
        canRead: boolean;
        canWrite: boolean;
        /** Access mode (team / people / link …) for `members` action ACLs. */
        mode?: AppAccessContext["mode"];
        /** Caller's app share role from memory validate_access (newer servers). */
        role?: string;
      };
      /**
       * Set only by the /hooks route after memory verified the signature. Without
       * it, webhook actions are refused: calling one through /api/app/backend
       * would skip the signature check.
       */
      webhook?: WebhookRunInput;
    },
  ): Promise<AppBackendRunResult & { action: string }> {
    const actionName = input.action.trim();
    const cacheOpts = input.bypassFresh ? { bypassFresh: true } : undefined;

    const artifacts = await loadBackendRevisionArtifacts(auth, cacheOpts);
    const manifest = artifacts.manifest;
    const spec = manifest.actions[actionName];
    if (!spec) {
      throw Object.assign(new Error(`Unknown backend action: ${actionName}`), { status: 404 });
    }
    assertWebhookEntryAllowed(actionName, Boolean(spec.webhook), Boolean(input.webhook));
    assertActionEffectAllowed(actionName, spec.effect, input.cloudAccess);
    if (input.cloudAccess) {
      assertActionAclAllowed(
        actionName,
        spec.acl,
        { mode: input.cloudAccess.mode ?? "link_read", userId: input.cloudAccess.userId },
        input.loggedIn ? input.callerIdentity?.userId : undefined,
      );
    }

    const handlerPath = `backend/${spec.handler}`;
    const vaultKeyNames = filterVaultKeyNames(spec.keys ?? []);
    const preloadedDataSources = input.dataSources;

    const [handlerContent, dsFile, vaultResult] = await Promise.all([
      loadBackendHandlerContent(auth, handlerPath, artifacts, cacheOpts),
      preloadedDataSources
        ? Promise.resolve(null)
        : fetchCachedRuntimeRepoFile(auth, "data-sources.json", cacheOpts),
      vaultKeyNames.length > 0
        ? resolveRuntimeVaultEnv(auth, { keyNames: vaultKeyNames })
        : Promise.resolve({ env: {}, missing: [] } satisfies RuntimeVaultResolveResult),
    ]);

    const fingerprint = checkBundleFingerprint(actionName, handlerContent, artifacts.bundle);
    if (fingerprint.stale) {
      console.warn(
        `[CloudAppBackend] ${auth.namespaceId}/${auth.slug}: backend/bundle.json is stale for ` +
          `${actionName} (bundle ${fingerprint.expected.slice(0, 12)}, handler ${fingerprint.actual.slice(0, 12)}) — ` +
          "running the committed handler; the next publish rebuilds bundle.json.",
      );
    }

    const { env: vaultEnv, missing } = vaultResult;
    if (vaultKeyNames.length && missing.length > 0) {
      throw Object.assign(
        new Error(
          `Missing vault keys for action ${actionName}: ${missing.join(", ")}. ` +
            "Ensure the key exists in Settings → Integration Keys, is declared in backend/manifest.json " +
            `"keys", and appears in requirements.json (cloud catalog). Republish the app after updating requirements.`,
        ),
        { status: 424 },
      );
    }

    // A webhook run's grant lives 5 minutes; keep the handler well inside it.
    const timeoutMs = input.webhook
      ? Math.min(resolveActionTimeoutMs(spec), WEBHOOK_MAX_TIMEOUT_MS)
      : resolveActionTimeoutMs(spec, input.timeoutMs);

    const dataSources =
      preloadedDataSources ??
      (dsFile?.content
        ? parseDataSourcesFile(dsFile.content)
        : { sources: [] });
    if (!preloadedDataSources) {
      await hydrateCloudDatabaseRegistry(auth, dataSources);
    }
    const sourceId = input.params?.sourceId ?? spec.sourceId;
    const databaseEnv = await resolveCloudAppBackendDatabaseEnv({
      appId: input.appId,
      config: dataSources,
      fetchTursoToken: (database) => fetchRuntimeDbToken(auth, database),
      sourceId,
    });
    const proxyEnv = mintBackendDbProxyEnv({
      appId: input.appId,
      sourceId,
      proxyBaseUrl: `http://127.0.0.1:${CLOUD_APP_HOST_PORT}`,
      cloud: input.cloudAccess
        ? {
            runtimeAuth: auth,
            orgId: input.cloudAccess.orgId,
            namespaceId: input.cloudAccess.namespaceId,
            userId: input.cloudAccess.userId,
            callerUserId: input.callerIdentity?.userId,
            canRead: input.cloudAccess.canRead,
            canWrite: input.cloudAccess.canWrite,
          }
        : undefined,
    });

    const runEnv = buildBackendActionEnv({
      appId: input.appId,
      action: actionName,
      params: input.params,
      vaultEnv,
      databaseEnv: {
        // Every caller — owner, admin, maintainer, visitor — reaches the
        // database only through the proxy. Direct Turso credentials would let
        // a handler skip the proxy's ACL, caller binding, read-only probe
        // sessions and engine-table guards. Write access is enforced there.
        ...stripDirectDbCredentials(databaseEnv),
        ...proxyEnv,
      },
      callerIdentity: input.callerIdentity,
      callerAccess: input.cloudAccess
        ? {
            role: input.cloudAccess.role,
            teamMember: isTeamAccessMode(input.cloudAccess.mode),
          }
        : undefined,
      loggedIn: input.loggedIn,
    });
    runEnv[PAPR_GATEWAY_URL_ENV] =
      `http://127.0.0.1:${CLOUD_APP_HOST_PORT}`;
    const webhookTmp =
      input.webhook && spec.webhook
        ? await writeWebhookEnv(runEnv, withoutWebhookSecret(input.webhook, spec.webhook.verify))
        : null;

    // Handlers run from a temp dir in the cloud — bring along the local modules they
    // import (backend/X.py, backend/lib/X.py) so `from caller import ...` resolves
    // like it does on the desktop.
    const extraFiles =
      spec.runtime === "python"
        ? await resolveBackendPythonModules(
            handlerContent,
            (repoPath) => loadBackendModuleContent(auth, repoPath, artifacts, cacheOpts),
            spec.handler,
          )
        : undefined;

    try {
      const result = await runBackendHandler({
        spec,
        handlerSource: handlerContent,
        extraFiles,
        env: runEnv,
        timeoutMs,
      });

      const secretValues = [
        ...Object.values(vaultEnv).filter((v) => v.length > 0),
        ...collectBackendDatabaseSecrets(databaseEnv),
      ];
      return {
        action: actionName,
        stdout: sanitizeError(result.stdout, secretValues),
        stderr: sanitizeError(result.stderr, secretValues),
        exitCode: result.exitCode,
      };
    } finally {
      revokeBackendDbProxyToken(proxyEnv.PAPR_DB_PROXY_TOKEN);
      if (webhookTmp) await fs.rm(webhookTmp, { recursive: true, force: true }).catch(() => {});
    }
  }
}
