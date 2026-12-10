/**
 * OAuth IPC Handlers - Handle OAuth authentication requests from renderer
 */

import { ipcMain, shell, BrowserWindow } from "electron";
import { OAuthTokenStorage } from "../../core/storage/OAuthTokenStorage.js";
import type { CustomKeysStorage } from "../../core/storage/CustomKeysStorage.js";
import { OpenAIOAuthService } from "../../core/services/OpenAIOAuthService.js";
import { ClaudeOAuthService } from "../../core/services/ClaudeOAuthService.js";
import { ClaudeSetupTokenService } from "../../core/services/ClaudeSetupTokenService.js";
import { getClaudeCLIManager } from "../services/ClaudeCLIManager.js";
import { OAuthCallbackServer } from "../../core/services/OAuthCallbackServer.js";
import { invalidateKeyCache } from "./customKeys.js";
import {
  extractChatGptAccountIdFromOAuthToken,
  sanitizeOAuthAccessToken,
} from "../../core/utils/oauthTokenSanitize.js";
import {
  claudeAccessTokenIsLive,
  claudeCredentialsToTokenLifetime,
  isUsableRefreshToken,
  type ClaudeCliCredentials,
} from "../../core/services/claudeCliCredentials.js";
import {
  isInvalidGrantError,
  RefreshRejectionLedger,
} from "../../core/services/oauthRefreshRejection.js";
import {
  getOAuthCompletedEventName,
  getOAuthFailedEventName,
  getOAuthStepEventName,
  logOAuthProviderStep,
  type OAuthProviderId,
  type OAuthProviderStep,
} from "../../core/telemetry/oauthProviderSteps.js";
import { fetchClaudeSubscriptionUsageFromCandidates } from "../../core/services/claudeOAuthUsage.js";
import { buildClaudeUsageTokenCandidates } from "../../core/services/claudeUsageLimitCandidates.js";
import { fetchCodexSubscriptionUsage } from "../../core/services/codexOAuthUsage.js";
import {
  dedupeAccessTokens,
  readClaudeAuthStatusFromCli,
} from "../../core/services/claudeCodeUsageSource.js";

type OAuthTelemetryTracker = (
  eventName: string,
  properties?: Record<string, unknown>,
) => void;

type OAuthStartTelemetryOptions = {
  source?: string;
};

/**
 * A pasted `claude setup-token` carries no expiry of its own, and Anthropic
 * issues those for about a year. Consulted only when the source told us
 * nothing: credentials read from Claude Code's own storage bring a real
 * expiresAt, and assuming a year for those is what let an access token that
 * had already died keep reporting itself as connected.
 */
const SETUP_TOKEN_ASSUMED_TTL_SECONDS = 365 * 24 * 60 * 60;

function resolveOAuthTelemetrySource(source?: string): string {
  if (source === "onboarding" || source === "settings") {
    return source;
  }
  return "unknown";
}

let oauthTokenStorage: OAuthTokenStorage | null = null;
let customKeysStorage: CustomKeysStorage | null = null;
let openaiOAuthService: OpenAIOAuthService | null = null;
let claudeSetupTokenService: ClaudeSetupTokenService | null = null;
let claudeOAuthService: ClaudeOAuthService | null = null;
let trackOAuthEvent: OAuthTelemetryTracker | undefined;
const oauthFlowStartedAt = new Map<OAuthProviderId, number>();
const refreshRejections = new RefreshRejectionLedger();

function trackOAuthStep(
  provider: OAuthProviderId,
  step: OAuthProviderStep,
  properties?: Record<string, unknown>,
): void {
  const payload: Record<string, unknown> = { step, ...properties };
  if (step === "connected" || step === "connect_failed") {
    const startedAt = oauthFlowStartedAt.get(provider);
    if (startedAt !== undefined) {
      payload.duration_ms = Date.now() - startedAt;
      oauthFlowStartedAt.delete(provider);
    }
  }
  logOAuthProviderStep(provider, step, payload);
  trackOAuthEvent?.(getOAuthStepEventName(provider), payload);
}

function trackOAuthCompleted(
  provider: OAuthProviderId,
  properties?: Record<string, unknown>,
): void {
  trackOAuthEvent?.(getOAuthCompletedEventName(provider), properties);
  trackOAuthEvent?.("paprwork_provider_configured", {
    provider,
    method: "oauth",
    ...properties,
  });
}

function trackOAuthFailed(
  provider: OAuthProviderId,
  error: string,
  properties?: Record<string, unknown>,
): void {
  trackOAuthStep(provider, "connect_failed", { error, ...properties });
  trackOAuthEvent?.(getOAuthFailedEventName(provider), { error, ...properties });
}

async function persistOAuthConnection(
  provider: OAuthProviderId,
  tokenInput: {
    provider: OAuthProviderId;
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    accountId?: string;
  },
  options?: {
    flow_source?: "keychain" | "browser" | "terminal" | "paste";
    source?: string;
    stage?: "start" | "callback" | "paste" | "provisioning";
  },
): Promise<void> {
  await oauthTokenStorage!.storeToken(tokenInput);
  // A new token is worth one fresh look at the CLI's credentials.
  cliAdoptionAttempted.delete(provider);
  trackOAuthStep(provider, "token_stored", options);

  await syncOAuthTokenToApiKeys(provider, tokenInput.accessToken);
  trackOAuthStep(provider, "key_synced", options);

  // Record the ChatGPT plan so support can see why a model is refused
  // (Free / Go only get Luna through Codex) without asking the user.
  const planType =
    provider === "openai"
      ? (await import("../../gateway/utils/chatgptPlan.js")).readChatGptPlanType(
          tokenInput.accessToken,
        )
      : null;
  const connectedProps = planType ? { ...options, plan_type: planType } : options;
  trackOAuthStep(provider, "connected", connectedProps);
  trackOAuthCompleted(provider, connectedProps);
  sendOAuthStatus(provider, "connected");
}

// Active callback servers (OpenAI and Claude PKCE flows)
const activeServers = new Map<string, OAuthCallbackServer>();

// Active OAuth flows (store PKCE data for OpenAI)
const activeFlows = new Map<
  string,
  {
    pkce: { verifier: string; state: string };
    provider: "openai" | "anthropic";
  }
>();


/**
 * Send OAuth status event to all renderer windows
 */
function sendOAuthStatus(provider: "openai" | "anthropic", status: "connected" | "error" | "timeout", error?: string) {
  const wins = BrowserWindow.getAllWindows();
  for (const win of wins) {
    if (!win.isDestroyed()) {
      win.webContents.send("oauth:status", { provider, status, error });
    }
  }
}

// Token refresh timer
let refreshTimer: NodeJS.Timeout | null = null;
const REFRESH_CHECK_INTERVAL = 2 * 60 * 1000; // Check every 2 minutes
const REFRESH_BUFFER = 15 * 60; // Refresh 15 minutes before expiry

/**
 * Providers whose stored token we have already tried to upgrade from the CLI's
 * own credentials this session.
 *
 * Cleared whenever the stored token changes, since a fresh sign-in is exactly
 * the event that makes another look worthwhile.
 */
const cliAdoptionAttempted = new Set<"openai" | "anthropic">();

/**
 * Sync OAuth token to CustomKeysStorage as an API key
 * This makes the OAuth token available to jobs, bash, and agents
 */
async function syncOAuthTokenToApiKeys(
  provider: "openai" | "anthropic",
  accessToken: string,
): Promise<void> {
  if (!customKeysStorage) {
    console.error("[OAuth IPC] CustomKeysStorage not initialized");
    return;
  }

  const cleanToken = sanitizeOAuthAccessToken(provider, accessToken);

  const keyName =
    provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  const description =
    provider === "openai"
      ? "ChatGPT Plus/Pro OAuth Token (Auto-managed)"
      : "Claude Pro/Max OAuth Token (Auto-managed)";

  try {
    const existingKeyMetadata =
      await customKeysStorage.getKeyMetadataByName(keyName);

    const oauthKeyFields = {
      description,
      permission: "always" as const,
      source: "oauth" as const,
      managedBy: "oauth" as const,
      oauthProvider: provider,
    };

    if (
      existingKeyMetadata &&
      existingKeyMetadata.managedBy !== "oauth" &&
      existingKeyMetadata.source !== "oauth"
    ) {
      // The user saved their own API key here (Settings → API key mode). A token
      // refresh must not overwrite it; scripts get the live OAuth token at run
      // time instead (scriptProviderCredential), so nothing needs this slot.
      invalidateKeyCache(keyName, true);
      console.log(`[OAuth IPC] Kept user-saved ${keyName}; OAuth token not copied over it`);
    } else if (existingKeyMetadata) {
      await customKeysStorage.updateKey(existingKeyMetadata.id, {
        value: cleanToken,
        ...oauthKeyFields,
      });
      invalidateKeyCache(keyName, true);
      console.log(`[OAuth IPC] Updated ${keyName} with OAuth token`);
    } else {
      await customKeysStorage.addKey({
        name: keyName,
        value: cleanToken,
        orgScope: "all",
        ...oauthKeyFields,
      });
      invalidateKeyCache(keyName, true);
      console.log(`[OAuth IPC] Created ${keyName} with OAuth token`);
    }
  } catch (error) {
    console.error(`[OAuth IPC] Failed to sync ${keyName}:`, error);
    throw error;
  }
}

/**
 * Remove OAuth-managed API key from CustomKeysStorage
 */
async function removeOAuthManagedApiKey(
  provider: "openai" | "anthropic",
): Promise<void> {
  const keyName =
    provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";

  if (!customKeysStorage) {
    console.error("[OAuth IPC] CustomKeysStorage not initialized");
    invalidateKeyCache(keyName, true);
    return;
  }

  try {
    const existingKeyMetadata =
      await customKeysStorage.getKeyMetadataByName(keyName);
    if (existingKeyMetadata) {
      // Only delete if it's OAuth-managed
      if (
        existingKeyMetadata.source === "oauth" ||
        existingKeyMetadata.managedBy === "oauth"
      ) {
        await customKeysStorage.deleteKey(existingKeyMetadata.id);
        console.log(`[OAuth IPC] Removed OAuth-managed ${keyName}`);
      } else {
        console.log(
          `[OAuth IPC] Skipping ${keyName} - not OAuth-managed (user added manually)`,
        );
      }
    }
    // Token was removed from OAuthTokenStorage even when a user-owned key remains.
    // Gateway must drop oauthTokenCache + bump authEpoch or stale OAuth wins on next turn.
    invalidateKeyCache(keyName, true);
  } catch (error) {
    console.error(`[OAuth IPC] Failed to remove ${keyName}:`, error);
    invalidateKeyCache(keyName, true);
  }
}

/**
 * Replace our stored Claude token with a fresh read of Claude Code's own
 * credentials. Claude Code keeps its access token renewed, so adopting its
 * record recovers both a redeemable refresh token and a truthful expiry.
 *
 * Returns whether anything was adopted.
 */
/**
 * Whether the stored token can actually mint a new access token.
 *
 * Well-formedness is necessary but not sufficient: a grant the provider has
 * already answered `invalid_grant` to renews nothing, however valid it looks.
 * Reporting it as renewable is what let the card stay reassuring while every
 * refresh was being refused.
 */
function tokenCanRenew(
  provider: "openai" | "anthropic",
  token: { refreshToken: string; accessToken: string },
): boolean {
  if (!isUsableRefreshToken(token.refreshToken, token.accessToken)) return false;
  return !refreshRejections.isRejected(provider, token.refreshToken);
}

/**
 * Decide whether Claude Code's stored credentials can be adopted instead of
 * sending the user to a terminal, renewing them first when only the access
 * token has lapsed. Returns null when a real sign-in is required.
 *
 * Pressing Sign in states an intent the short-circuit has to honour. Adopting
 * a credential that cannot authenticate reports success, skips the terminal,
 * and returns the user to the card they pressed the button to escape — which
 * reads, correctly, as the button doing nothing.
 */
async function resolveAdoptableClaudeCredentials(
  credentials: ClaudeCliCredentials,
): Promise<ClaudeCliCredentials | null> {
  // Live access token: adopt as-is, no network round trip.
  if (claudeAccessTokenIsLive(credentials)) return credentials;

  const refreshToken = credentials.refreshToken;
  if (
    !refreshToken ||
    !isUsableRefreshToken(refreshToken, credentials.accessToken) ||
    !claudeOAuthService
  ) {
    return null;
  }

  // A grant the provider has already refused will be refused again.
  if (refreshRejections.isRejected("anthropic", refreshToken)) return null;

  // Only the access token has lapsed, which is the ordinary state of a Claude
  // Code login left idle for a few hours. Renewing keeps that case off the
  // terminal path — but the credential is adopted on the refresh *succeeding*,
  // never on a refresh token merely being present.
  try {
    const renewed = await claudeOAuthService.refreshToken(refreshToken);
    return {
      accessToken: renewed.accessToken,
      refreshToken: renewed.refreshToken,
      expiresAt: Date.now() + renewed.expiresIn * 1000,
    };
  } catch (error) {
    if (isInvalidGrantError(error)) {
      refreshRejections.record("anthropic", refreshToken);
    }
    console.warn(
      "[OAuth IPC] Claude Code credentials could not be renewed — continuing to sign-in:",
      (error as Error).message,
    );
    return null;
  }
}

async function adoptClaudeCredentialsFromCLIStorage(
  tokenId: string,
  options?: { mustOutliveMs?: number; differentFrom?: string },
): Promise<boolean> {
  if (!oauthTokenStorage || !claudeSetupTokenService) return false;

  const credentials =
    await claudeSetupTokenService.readCredentialsFromCLIStorage({
      logProbe: true,
    });
  if (!credentials) {
    console.warn(
      "[OAuth IPC] Claude token cannot be refreshed and Claude Code has no credentials to adopt — reconnect required",
    );
    return false;
  }

  if (!isUsableRefreshToken(credentials.refreshToken, credentials.accessToken)) {
    // A setup-token has no refresh token to adopt, so there is nothing to
    // improve. Leave the stored record alone.
    return false;
  }

  const describeExpiry = (ms: number | undefined): string =>
    ms === undefined ? "unknown" : new Date(ms).toISOString();

  // Adoption overwrites a credential the user may have just entered by hand, so
  // it has to be an upgrade. Claude Code's stored copy is only authoritative
  // while it is current; once its access token has lapsed, adopting it swaps a
  // working token for a dead one and — because the replacement is expired on
  // arrival — arms the very next refresh tick to do it again.
  if (!claudeAccessTokenIsLive(credentials)) {
    // Lead with whose token is fine. The earlier wording opened with "access
    // token expired" and a date, which reads as an alarm about the token the
    // user is actually using — and the reassuring half was at the end.
    console.warn(
      `[OAuth IPC] Keeping your stored Claude token, which is unaffected. ` +
        `Claude Code's own copy is stale (its access token lapsed ` +
        `${describeExpiry(credentials.expiresAt)}), so there is no live ` +
        `credential to adopt from it. Sign in to Claude Code again if you want ` +
        `it usable as a refresh source.`,
    );
    return false;
  }

  // The provider just refused this exact token: adopting the same one back
  // would report a recovery that sends the same 401 again.
  if (
    options?.differentFrom !== undefined &&
    credentials.accessToken === options.differentFrom
  ) {
    console.warn(
      "[OAuth IPC] Not adopting Claude Code credentials: they hold the token the provider just refused.",
    );
    return false;
  }

  if (
    options?.mustOutliveMs !== undefined &&
    credentials.expiresAt !== undefined &&
    credentials.expiresAt <= options.mustOutliveMs
  ) {
    console.warn(
      `[OAuth IPC] Not adopting Claude Code credentials: they expire ` +
        `${describeExpiry(credentials.expiresAt)}, no later than the stored ` +
        `token (${describeExpiry(options.mustOutliveMs)}).`,
    );
    return false;
  }

  const lifetime = claudeCredentialsToTokenLifetime(credentials, {
    fallbackTtlSeconds: SETUP_TOKEN_ASSUMED_TTL_SECONDS,
  });

  await oauthTokenStorage.updateToken(tokenId, lifetime);
  await syncOAuthTokenToApiKeys("anthropic", lifetime.accessToken);

  console.log(
    `[OAuth IPC] Adopted Claude Code credentials (expires ` +
      `${describeExpiry(credentials.expiresAt)}, refreshable)`,
  );
  return true;
}

/**
 * Refresh OAuth token if it's about to expire
 */
type RefreshOptions = {
  /**
   * The provider refused the stored access token (401) although it has not
   * expired — revoked because the credential was renewed elsewhere (Claude
   * Code shares it) or replaced mid-flight. Renew now instead of waiting for
   * the expiry window.
   */
  force?: boolean;
  /** The token that was refused. Anything else stored is already newer. */
  rejectedAccessToken?: string;
};

async function refreshTokenIfNeeded(
  provider: "openai" | "anthropic",
  options: RefreshOptions = {},
): Promise<boolean> {
  if (!oauthTokenStorage) {
    console.error("[OAuth IPC] OAuthTokenStorage not initialized");
    return false;
  }

  try {
    const token = oauthTokenStorage.getTokenByProvider(provider);
    if (!token) {
      console.log(`[OAuth IPC] No ${provider} token to refresh`);
      return false;
    }

    if (
      options.rejectedAccessToken !== undefined &&
      !sameAccessToken(provider, token.accessToken, options.rejectedAccessToken)
    ) {
      // Renewed since the caller read it (the timer, or a concurrent force).
      return true;
    }

    const needsRefreshSoon =
      options.force === true ||
      oauthTokenStorage.isTokenExpired(token, REFRESH_BUFFER / 60);

    // Revoked under us while Claude Code holds a live, different token: that
    // is almost always Claude Code having renewed the shared credential.
    // Adopting it costs no network call and does not rotate the grant again
    // (which would revoke Claude Code's copy in turn).
    if (provider === "anthropic" && options.force) {
      try {
        if (
          await adoptClaudeCredentialsFromCLIStorage(token.id, {
            differentFrom: token.accessToken,
          })
        ) {
          return true;
        }
      } catch (adoptError) {
        console.warn(
          "[OAuth IPC] Could not read Claude Code credentials before renewing:",
          adoptError,
        );
      }
    }

    const canRedeemRefreshToken = isUsableRefreshToken(
      token.refreshToken,
      token.accessToken,
    );

    // Tokens stored by older builds echoed the access token into the refresh
    // slot alongside an invented year-long expiry, so they can neither be
    // refreshed nor ever look expired. Re-reading Claude Code's own storage
    // replaces that copy with the real refresh token and expiry.
    //
    // The check cannot be moved below the expiry test — such a token never
    // looks expired, so this is the only path that ever repairs it. What it can
    // stop being is constant: the repair matters before the token lapses, not
    // sixty times an hour while it is still good for a year. Attempting it once
    // per session (and whenever expiry actually approaches) keeps the repair
    // and drops the Keychain read, and with it a warning about Claude Code's
    // stale copy that fired on a timer while nothing was wrong.
    if (provider === "anthropic" && !canRedeemRefreshToken) {
      if (!needsRefreshSoon && cliAdoptionAttempted.has(provider)) {
        return false;
      }
      cliAdoptionAttempted.add(provider);
      return await adoptClaudeCredentialsFromCLIStorage(token.id);
    }

    if (!needsRefreshSoon) {
      // Token is still valid, no refresh needed.
      return false;
    }

    if (!canRedeemRefreshToken) {
      // A refresh grant only accepts a refresh token; sending the access token
      // would 400. Nothing to do but let the UI ask for a reconnect.
      console.warn(
        `[OAuth IPC] ${provider} token expired but no usable refresh token is stored — reconnect required`,
      );
      return false;
    }

    // A grant the server already answered `invalid_grant` to will be refused
    // identically every time, so re-posting it each tick only produces noise.
    if (refreshRejections.isRejected(provider, token.refreshToken)) {
      console.warn(
        `[OAuth IPC] ${provider} refresh token was already rejected by the provider — reconnect required`,
      );
      return false;
    }

    console.log(
      `[OAuth IPC] Refreshing ${provider} token (${options.force ? "refused by the provider" : "expires soon"})`,
    );

    // Get the appropriate OAuth service for refresh
    let tokenInput;
    if (provider === "anthropic") {
      if (!claudeOAuthService) {
        console.error("[OAuth IPC] Claude OAuth service not initialized");
        return false;
      }
      tokenInput = await claudeOAuthService.refreshToken(token.refreshToken);
    } else {
      if (!openaiOAuthService) {
        console.error("[OAuth IPC] OpenAI OAuth service not initialized");
        return false;
      }
      tokenInput = await openaiOAuthService.refreshToken(token.refreshToken);
    }

    // Update token in OAuthTokenStorage
    await oauthTokenStorage.updateToken(token.id, {
      accessToken: tokenInput.accessToken,
      refreshToken: tokenInput.refreshToken,
      expiresIn: tokenInput.expiresIn,
    });

    // Sync refreshed token to CustomKeysStorage
    await syncOAuthTokenToApiKeys(provider, tokenInput.accessToken);

    console.log(`[OAuth IPC] Successfully refreshed ${provider} token`);
    return true;
  } catch (error) {
    console.error(`[OAuth IPC] Failed to refresh ${provider} token:`, error);

    // Only an explicit `invalid_grant` condemns the token; a Cloudflare
    // challenge or a network fault says nothing about it and stays retryable.
    if (isInvalidGrantError(error)) {
      const rejectedToken =
        oauthTokenStorage?.getTokenByProvider(provider)?.refreshToken;
      if (rejectedToken) refreshRejections.record(provider, rejectedToken);
    }

    // Claude Code keeps its own access token renewed and is the authority for
    // these credentials, so a failed refresh of our copy is recoverable: adopt
    // its current record instead. Previously this path just returned, leaving
    // the stored token expired with nothing that would ever renew it.
    //
    // The stored expiry is passed as the bar to beat. We only reach here after
    // a refresh was rejected, so Claude Code's copy is a candidate, not an
    // authority — adopting one that dies sooner than what we already hold is a
    // downgrade, and adopting an already-dead one is what overwrote tokens the
    // user had just entered by hand.
    if (provider === "anthropic" && oauthTokenStorage) {
      const token = oauthTokenStorage.getTokenByProvider(provider);
      if (token) {
        const storedExpiresAtMs = Date.parse(token.expiresAt);
        // A refused token is worth nothing whatever its expiry says, so the
        // only bar for a forced renewal is "not the same token".
        const baseline: { mustOutliveMs?: number; differentFrom?: string } =
          options.force
            ? { differentFrom: token.accessToken }
            : Number.isNaN(storedExpiresAtMs)
              ? {}
              : { mustOutliveMs: storedExpiresAtMs };
        try {
          if (await adoptClaudeCredentialsFromCLIStorage(token.id, baseline)) {
            console.log(
              "[OAuth IPC] Recovered from failed refresh by adopting Claude Code credentials",
            );
            return true;
          }
        } catch (adoptError) {
          console.error(
            "[OAuth IPC] Adopting Claude Code credentials also failed:",
            adoptError,
          );
        }
      }
    }

    sendOAuthStatus(
      provider,
      "error",
      error instanceof Error ? error.message : "Token refresh failed",
    );
    return false;
  }
}

/** Gateway copies are sanitized; compare the forms the provider sees. */
function sameAccessToken(
  provider: "openai" | "anthropic",
  a: string,
  b: string,
): boolean {
  return (
    sanitizeOAuthAccessToken(provider, a) ===
    sanitizeOAuthAccessToken(provider, b)
  );
}

const forceRefreshInFlight = new Map<
  "openai" | "anthropic",
  Promise<{ success: boolean; accessToken?: string; error?: string }>
>();

/**
 * Renew a token the provider refused before its expiry (gateway 401 path).
 *
 * Single-flight per provider: a turn's tool loop and its wrap-up can both hit
 * the same 401, and two refresh grants in a row would revoke the first result.
 * Returns the stored token afterwards, which differs from the refused one only
 * when the renewal actually worked.
 */
export function forceRefreshOAuthToken(
  provider: "openai" | "anthropic",
  rejectedAccessToken?: string,
): Promise<{ success: boolean; accessToken?: string; error?: string }> {
  const inFlight = forceRefreshInFlight.get(provider);
  if (inFlight) return inFlight;
  const run = (async () => {
    if (!oauthTokenStorage) {
      return { success: false, error: "Storage not initialized" };
    }
    const before = oauthTokenStorage.getTokenByProvider(provider);
    if (!before) return { success: false, error: "No token found" };
    console.log(`[OAuth IPC] Force-refreshing ${provider} token (refused with 401)`);
    await refreshTokenIfNeeded(provider, {
      force: true,
      rejectedAccessToken: rejectedAccessToken ?? before.accessToken,
    });
    const after = oauthTokenStorage.getTokenByProvider(provider);
    const refused = rejectedAccessToken ?? before.accessToken;
    if (!after || sameAccessToken(provider, after.accessToken, refused)) {
      return { success: false, error: "Token could not be renewed" };
    }
    return { success: true, accessToken: after.accessToken };
  })().finally(() => forceRefreshInFlight.delete(provider));
  forceRefreshInFlight.set(provider, run);
  return run;
}

/**
 * Check all tokens and refresh if needed (called periodically)
 */
async function checkAndRefreshTokens(): Promise<void> {
  console.log("[OAuth IPC] Checking tokens for refresh...");

  // Check both providers
  await refreshTokenIfNeeded("openai");
  await refreshTokenIfNeeded("anthropic");
}

/**
 * Start the token refresh timer
 */
function startRefreshTimer(): void {
  if (refreshTimer) {
    console.log("[OAuth IPC] Refresh timer already running");
    return;
  }

  console.log(
    `[OAuth IPC] Starting token refresh timer (checks every ${REFRESH_CHECK_INTERVAL / 60000} minutes)`,
  );

  // Check immediately on start
  checkAndRefreshTokens();

  // Then check periodically
  refreshTimer = setInterval(() => {
    checkAndRefreshTokens();
  }, REFRESH_CHECK_INTERVAL);
}

/**
 * Stop the token refresh timer
 */
function stopRefreshTimer(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
    console.log("[OAuth IPC] Stopped token refresh timer");
  }
}

/**
 * Initialize OAuth IPC handlers
 */
export async function initializeOAuthIPC(
  keysStorage: CustomKeysStorage,
  options?: {
    trackOAuthEvent?: OAuthTelemetryTracker;
  },
) {
  console.log("[OAuth IPC] Initializing...");
  trackOAuthEvent = options?.trackOAuthEvent;

  // Store reference to CustomKeysStorage for syncing
  customKeysStorage = keysStorage;

  // Initialize storage and services
  oauthTokenStorage = new OAuthTokenStorage();
  await oauthTokenStorage.initialize();

  openaiOAuthService = new OpenAIOAuthService();
  claudeSetupTokenService = new ClaudeSetupTokenService();
  claudeOAuthService = new ClaudeOAuthService();

  const claudeCliManager = getClaudeCLIManager();
  claudeCliManager.setProgressCallback((progress) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send("claude-cli:download-progress", progress);
      }
    }
  });
  claudeSetupTokenService.setClaudeCliProvider(claudeCliManager);

  // OpenAI OAuth handlers
  ipcMain.handle(
    "auth:openai:start-oauth",
    async (_event, options?: OAuthStartTelemetryOptions) => {
      const telemetrySource = resolveOAuthTelemetrySource(options?.source);
    try {
      console.log("[OAuth IPC] Starting OpenAI OAuth flow");
      oauthFlowStartedAt.set("openai", Date.now());
      trackOAuthStep("openai", "flow_started", { source: telemetrySource });

      // Stop any existing server
      const existingServer = activeServers.get("openai");
      if (existingServer) {
        existingServer.stop();
        activeServers.delete("openai");
      }

      // Start OAuth flow
      const { url, pkce } = openaiOAuthService!.startOAuthFlow();

      // Store PKCE data for callback
      activeFlows.set("openai", {
        pkce: { verifier: pkce.verifier, state: pkce.state },
        provider: "openai",
      });

      // Start callback server
      const server = new OAuthCallbackServer({
        port: 1455,
        timeout: 300000, // 5 minutes
        onCallback: async (params) => {
          try {
            const code = params.get("code");
            const state = params.get("state");
            const flow = activeFlows.get("openai");

            trackOAuthStep("openai", "callback_received", {
              has_code: Boolean(code),
              has_state: Boolean(state),
            });

            if (!code || !state || !flow) {
              console.error("[OAuth IPC] Missing code, state, or flow data");
              trackOAuthFailed("openai", "Missing code, state, or flow data", {
                stage: "callback",
              });
              return;
            }

            // Exchange code for tokens
            const tokenInput = await openaiOAuthService!.handleCallback(
              code,
              flow.pkce.verifier,
              state,
              flow.pkce.state,
            );
            trackOAuthStep("openai", "token_exchanged");

            await persistOAuthConnection("openai", tokenInput, {
              flow_source: "browser",
            });

            console.log("[OAuth IPC] OpenAI OAuth flow completed successfully");
            activeFlows.delete("openai");
          } catch (error) {
            console.error("[OAuth IPC] OpenAI callback error:", error);
            activeFlows.delete("openai");
            const message = error instanceof Error ? error.message : "Callback failed";
            trackOAuthFailed("openai", message, { stage: "callback" });
            sendOAuthStatus("openai", "error", message);
          }
        },
      });

      await server.start();
      activeServers.set("openai", server);
      trackOAuthStep("openai", "callback_server_started");

      // Open browser to authorization URL
      await shell.openExternal(url);
      trackOAuthStep("openai", "browser_opened");

      return { success: true, url };
    } catch (error) {
      console.error("[OAuth IPC] Failed to start OpenAI OAuth:", error);
      const message = error instanceof Error ? error.message : "Start OAuth failed";
      trackOAuthFailed("openai", message, { stage: "start" });
      return {
        success: false,
        error: message,
      };
    }
  });

  ipcMain.handle("auth:openai:get-status", async () => {
    try {
      const token = oauthTokenStorage!.getTokenByProvider("openai");

      if (!token) {
        return { connected: false };
      }

      const isExpired = oauthTokenStorage!.isTokenExpired(token, 0);

      // Free / Go only get Luna through ChatGPT sign-in; the UI defaults to it.
      const planType = (
        await import("../../gateway/utils/chatgptPlan.js")
      ).readChatGptPlanType(token.accessToken);

      return {
        connected: true,
        accountId: token.accountId,
        expiresAt: token.expiresAt,
        isExpired,
        planType,
        // An expired token that can still be refreshed renews itself on the
        // next request, so the card must not raise an alarm about it. Only one
        // that has expired with no way back needs the user. Without this the
        // UI cannot tell those apart, so it has to either cry wolf or, as it
        // did, stay green while every request was being refused.
        canRenew: tokenCanRenew("openai", token),
      };
    } catch (error) {
      console.error("[OAuth IPC] Failed to get OpenAI status:", error);
      return { connected: false, error: (error as Error).message };
    }
  });

  /**
   * ChatGPT plan usage, so the cost panel can tell "included" from "billed on
   * top" on the OpenAI route as well as the Anthropic one. Without it a
   * subscription login has no utilization signal at all, and the panel has to
   * assume — which it did, by hardcoding "Included" for anyone on ChatGPT
   * regardless of how far past their windows they were.
   */
  ipcMain.handle("auth:openai:get-usage-limits", async () => {
    try {
      await refreshTokenIfNeeded("openai");
      const token = oauthTokenStorage!.getTokenByProvider("openai");
      if (!token?.accessToken) {
        return {
          success: false,
          error: "Connect your ChatGPT subscription first.",
        };
      }
      // `accountId` has only been persisted since account-scoping was added,
      // so a token stored before that carries it in the JWT and nowhere else.
      // Without it the backend answers for the personal workspace, which is
      // the wrong allowance for anyone on a team plan.
      return await fetchCodexSubscriptionUsage(token.accessToken, {
        accountId:
          token.accountId ??
          extractChatGptAccountIdFromOAuthToken(token.accessToken),
      });
    } catch (error) {
      console.error("[OAuth IPC] Failed to fetch ChatGPT usage:", error);
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle("auth:openai:disconnect", async () => {
    try {
      trackOAuthStep("openai", "disconnected");
      // Remove OAuth token from OAuthTokenStorage
      await oauthTokenStorage!.deleteTokenByProvider("openai");
      activeFlows.delete("openai");
      refreshRejections.clear("openai");
      cliAdoptionAttempted.delete("openai");

      // Remove OAuth-managed API key from CustomKeysStorage
      await removeOAuthManagedApiKey("openai");

      // Stop server if running
      const server = activeServers.get("openai");
      if (server) {
        server.stop();
        activeServers.delete("openai");
      }

      return { success: true };
    } catch (error) {
      console.error("[OAuth IPC] Failed to disconnect OpenAI:", error);
      return {
        success: false,
        error: (error as Error).message,
      };
    }
  });

  // Claude OAuth handlers
  // `claude setup-token` needs a real TTY (uses Ink for interactive input).
  // Flow: (1) check existing credentials, (2) ensure CLI installed, (3) open
  // a real terminal window with the command, (4) UI shows paste field for
  // user to copy token from terminal and paste it.

  async function openClaudeSetupTokenTerminal(
    kind: "setup-token" | "auth-login" = "setup-token",
  ): Promise<boolean> {
    const { exec: execCb } = await import("child_process");
    const { promisify } = await import("util");
    const execAsync = promisify(execCb);
    try {
      await claudeSetupTokenService!.installClaudeCLI();
      const scriptPath =
        kind === "auth-login"
          ? await claudeSetupTokenService!.writeAuthLoginLauncherScript()
          : await claudeSetupTokenService!.writeSetupTokenLauncherScript();

      if (process.platform === "darwin") {
        const escapedForAppleScript = scriptPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        await execAsync(
          `osascript -e 'tell application "Terminal" to do script "bash " & quoted form of "${escapedForAppleScript}"' -e 'tell application "Terminal" to activate'`,
        );
        return true;
      }
      if (process.platform === "win32") {
        // Real PowerShell window (what the UI says), running the .ps1 launcher
        // which sets claude.exe on PATH. -NoExit keeps the token
        // on screen so the user can copy it.
        await execAsync(
          `start "" powershell.exe -NoExit -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`,
        );
        return true;
      }
      await execAsync(
        `x-terminal-emulator -e "bash \\"${scriptPath.replace(/"/g, '\\"')}\\"" 2>/dev/null || gnome-terminal -- bash -c "bash \\"${scriptPath.replace(/"/g, '\\"')}\\"; exec bash" 2>/dev/null || xterm -e "bash \\"${scriptPath.replace(/"/g, '\\"')}\\"" 2>/dev/null`,
      );
      return true;
    } catch (termErr) {
      console.error("[OAuth IPC] Failed to open terminal:", termErr);
      return false;
    }
  }

  ipcMain.handle(
    "auth:claude:onboarding-run-check",
    async (_event, options?: OAuthStartTelemetryOptions) => {
      const telemetrySource = resolveOAuthTelemetrySource(options?.source);
      try {
        if (!oauthFlowStartedAt.has("anthropic")) {
          oauthFlowStartedAt.set("anthropic", Date.now());
        }
        const existingCredentials =
          await claudeSetupTokenService!.readCredentialsFromCLIStorage({
            logProbe: true,
          });
        const adoptableCredentials = existingCredentials
          ? await resolveAdoptableClaudeCredentials(existingCredentials)
          : null;

        if (adoptableCredentials) {
          trackOAuthStep("anthropic", "keychain_token_found", { source: telemetrySource });
          const tokenInput = {
            provider: "anthropic" as const,
            ...claudeCredentialsToTokenLifetime(adoptableCredentials, {
              fallbackTtlSeconds: SETUP_TOKEN_ASSUMED_TTL_SECONDS,
            }),
          };
          await persistOAuthConnection("anthropic", tokenInput, {
            flow_source: "keychain",
            source: telemetrySource,
          });
          return { connected: true as const };
        }

        const staleCredentials = Boolean(existingCredentials);

        const cli = await claudeSetupTokenService!.getClaudeCliCheck();
        const onPath = await claudeSetupTokenService!.getClaudeCliOnPathCheck();

        let okMessage: string;
        if (onPath.installed && onPath.version) {
          okMessage = staleCredentials
            ? `Found Claude Code ${onPath.version} on your PATH. We will sign in fresh in the next step.`
            : `Found Claude Code ${onPath.version} on your PATH. Nothing stale to clean up.`;
        } else if (cli.installed) {
          okMessage = staleCredentials
            ? "Papr has a downloaded Claude Code copy (not on PATH yet). Next step prepares it, then we sign in."
            : "Papr has a downloaded Claude Code copy. Next step prepares it before sign-in.";
        } else if (staleCredentials) {
          okMessage =
            "No install found. We will install Claude Code, then sign in again.";
        } else {
          okMessage = "No install found. Nothing stale to clean up.";
        }

        return {
          connected: false as const,
          okMessage,
          skipInstallStep: onPath.installed,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Check failed";
        return { connected: false as const, error: message };
      }
    },
  );

  ipcMain.handle(
    "auth:claude:onboarding-install-cli",
    async (_event, options?: OAuthStartTelemetryOptions) => {
      const telemetrySource = resolveOAuthTelemetrySource(options?.source);
      try {
        if (!oauthFlowStartedAt.has("anthropic")) {
          oauthFlowStartedAt.set("anthropic", Date.now());
        }
        trackOAuthStep("anthropic", "cli_install_started", { source: telemetrySource });
        const installResult = await claudeSetupTokenService!.installClaudeCLI();
        if (!installResult.success) {
          trackOAuthStep("anthropic", "cli_install_failed", {
            source: telemetrySource,
            error: installResult.error,
          });
          return { success: false as const, error: installResult.error ?? "Install failed" };
        }
        const cli = await claudeSetupTokenService!.getClaudeCliCheck();
        const onPath = await claudeSetupTokenService!.getClaudeCliOnPathCheck();
        let okMessage: string;
        if (onPath.installed && onPath.version) {
          okMessage = `Claude Code ${onPath.version} is on your PATH.`;
        } else if (cli.version) {
          okMessage = `Prepared Claude Code ${cli.version} for Papr. Sign-in uses Papr's copy — \`claude\` on PATH is optional.`;
        } else {
          okMessage = "Prepared Claude Code for Papr.";
        }
        return { success: true as const, okMessage };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Install failed";
        return { success: false as const, error: message };
      }
    },
  );

  ipcMain.handle("auth:claude:get-setup-token-shell-command", async () => {
    try {
      await claudeSetupTokenService!.installClaudeCLI();
      const command = await claudeSetupTokenService!.getSetupTokenShellCommand();
      return { success: true as const, command };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Command unavailable";
      return { success: false as const, error: message };
    }
  });

  /**
   * Plan usage only: `claude auth login` gives Claude Code a full login the
   * usage endpoint accepts. Papr itself keeps running on the setup-token.
   */
  ipcMain.handle("auth:claude:open-auth-login-terminal", async () => {
    const command = await claudeSetupTokenService!.getAuthLoginShellCommand();
    const terminalOpened = await openClaudeSetupTokenTerminal("auth-login");
    return terminalOpened
      ? { success: true as const, command }
      : {
          success: false as const,
          error: "Could not open Terminal. Run the command below yourself.",
          command,
        };
  });

  ipcMain.handle(
    "auth:claude:open-setup-token-terminal",
    async (_event, options?: OAuthStartTelemetryOptions) => {
      const telemetrySource = resolveOAuthTelemetrySource(options?.source);
      try {
        if (!oauthFlowStartedAt.has("anthropic")) {
          oauthFlowStartedAt.set("anthropic", Date.now());
        }
        const terminalOpened = await openClaudeSetupTokenTerminal();
        trackOAuthStep("anthropic", "terminal_opened", {
          source: telemetrySource,
          terminal_opened: terminalOpened,
        });
        const command = await claudeSetupTokenService!.getSetupTokenShellCommand();
        if (!terminalOpened) {
          return {
            success: false as const,
            error: "Could not open Terminal. Run the command below yourself.",
            command,
          };
        }
        return { success: true as const, command };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Terminal failed";
        return { success: false as const, error: message };
      }
    },
  );

  ipcMain.handle(
    "auth:claude:start-oauth",
    async (_event, options?: OAuthStartTelemetryOptions) => {
      const telemetrySource = resolveOAuthTelemetrySource(options?.source);
    try {
      console.log("[OAuth IPC] Starting Claude OAuth flow");
      oauthFlowStartedAt.set("anthropic", Date.now());
      trackOAuthStep("anthropic", "flow_started", { source: telemetrySource });

      // Step 0: Check for existing token in Keychain / credential files.
      // Finding credentials is not the same as their working, so they are only
      // adopted once they demonstrably authenticate — live, or successfully
      // renewed. Anything else falls through to the real sign-in below.
      const existingCredentials =
        await claudeSetupTokenService!.readCredentialsFromCLIStorage({
          logProbe: true,
        });
      const adoptableCredentials = existingCredentials
        ? await resolveAdoptableClaudeCredentials(existingCredentials)
        : null;

      if (existingCredentials && !adoptableCredentials) {
        console.log(
          "[OAuth IPC] Claude CLI credentials cannot authenticate (expired " +
            `${
              existingCredentials.expiresAt === undefined
                ? "unknown"
                : new Date(existingCredentials.expiresAt).toISOString()
            }, not renewable) — continuing to sign-in instead of adopting them`,
        );
      }

      if (adoptableCredentials) {
        console.log("[OAuth IPC] Found existing Claude credentials in CLI storage");
        trackOAuthStep("anthropic", "keychain_token_found", { source: telemetrySource });
        const tokenInput = {
          provider: "anthropic" as const,
          ...claudeCredentialsToTokenLifetime(adoptableCredentials, {
            fallbackTtlSeconds: SETUP_TOKEN_ASSUMED_TTL_SECONDS,
          }),
        };
        await persistOAuthConnection("anthropic", tokenInput, {
          flow_source: "keychain",
          source: telemetrySource,
        });
        return { success: true, source: "keychain" };
      }

      // No usable credentials. Do NOT install the CLI or open a Terminal here:
      // the guided stepper owns install + `claude setup-token` + the paste.
      // Opening a Terminal here as well gave users two sign-in sessions and
      // a modal that restarted at step 1 (Settings → Connect bug).
      trackOAuthStep("anthropic", "guided_setup_required", { source: telemetrySource });
      return { success: true, source: "guided" };
    } catch (error) {
      console.error("[OAuth IPC] Failed to start Claude OAuth:", error);
      const message = error instanceof Error ? error.message : "Start OAuth failed";
      trackOAuthFailed("anthropic", message, { stage: "start", source: telemetrySource });
      sendOAuthStatus("anthropic", "error", message);
      return {
        success: false,
        error: message,
      };
    }
  },
  );

  ipcMain.handle("auth:claude:get-status", async () => {
    try {
      const token = oauthTokenStorage!.getTokenByProvider("anthropic");

      if (!token) {
        return { connected: false };
      }

      const isExpired = oauthTokenStorage!.isTokenExpired(token, 0);

      return {
        connected: true,
        accountId: token.accountId,
        expiresAt: token.expiresAt,
        isExpired,
        // An expired token that can still be refreshed renews itself on the
        // next request, so the card must not raise an alarm about it. Only one
        // that has expired with no way back needs the user. Without this the
        // UI cannot tell those apart, so it has to either cry wolf or, as it
        // did, stay green while every request was being refused.
        canRenew: tokenCanRenew("anthropic", token),
      };
    } catch (error) {
      console.error("[OAuth IPC] Failed to get Claude status:", error);
      return { connected: false, error: (error as Error).message };
    }
  });

  ipcMain.handle("auth:claude:get-token", async () => {
    try {
      const token = oauthTokenStorage!.getTokenByProvider("anthropic");
      if (!token) {
        return { success: false, error: "No token found" };
      }
      return { success: true, token: token.accessToken };
    } catch (error) {
      console.error("[OAuth IPC] Failed to get Claude token:", error);
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle("auth:claude:get-usage-limits", async () => {
    try {
      await refreshTokenIfNeeded("anthropic");
      const paprToken = oauthTokenStorage!.getTokenByProvider("anthropic");
      const paprAccessToken = paprToken?.accessToken;

      // Setup-tokens can't read usage, so always look for a Claude Code login too.
      let cliAccessToken: string | undefined;
      if (claudeSetupTokenService) {
        const raw =
          await claudeSetupTokenService.readCredentialsFromCLIStorage();
        if (raw) {
          const usable =
            (await resolveAdoptableClaudeCredentials(raw)) ??
            (claudeAccessTokenIsLive(raw) ? raw : null);
          cliAccessToken = usable?.accessToken;
        }
      }

      const unique = dedupeAccessTokens(
        buildClaudeUsageTokenCandidates(paprAccessToken, cliAccessToken),
      );

      if (unique.length === 0) {
        const authStatus = await readClaudeAuthStatusFromCli();
        const hint =
          authStatus?.loggedIn === true
            ? "Claude CLI is signed in but no usable token was found — run claude auth login again."
            : "Connect Claude subscription first, or sign in with claude auth login in Terminal.";
        return { success: false, error: hint, authStatus, needsClaudeLogin: true };
      }

      const authStatus = cliAccessToken
        ? await readClaudeAuthStatusFromCli()
        : null;

      const result = await fetchClaudeSubscriptionUsageFromCandidates(unique, {
        orgUuidHint: authStatus?.orgId ?? undefined,
        subscriptionType: authStatus?.subscriptionType,
        orgName: authStatus?.orgName,
      });
      if (!result.success) {
        return {
          ...result,
          needsClaudeLogin: true,
          error: "Usage needs a full Claude login. Run claude auth login once, then refresh.",
          detail: result.error,
        };
      }
      return result;
    } catch (error) {
      console.error("[OAuth IPC] Failed to fetch Claude usage:", error);
      return {
        success: false,
        error: (error as Error).message,
      };
    }
  });

  ipcMain.handle("auth:claude:disconnect", async () => {
    try {
      trackOAuthStep("anthropic", "disconnected");
      // Remove OAuth token from OAuthTokenStorage
      await oauthTokenStorage!.deleteTokenByProvider("anthropic");
      activeFlows.delete("anthropic");
      refreshRejections.clear("anthropic");
      cliAdoptionAttempted.delete("anthropic");

      // Remove OAuth-managed API key from CustomKeysStorage
      await removeOAuthManagedApiKey("anthropic");

      // Stop server if running
      const server = activeServers.get("anthropic");
      if (server) {
        server.stop();
        activeServers.delete("anthropic");
      }

      return { success: true };
    } catch (error) {
      console.error("[OAuth IPC] Failed to disconnect Claude:", error);
      return {
        success: false,
        error: (error as Error).message,
      };
    }
  });

  ipcMain.handle(
    "auth:claude:try-sync-from-storage",
    async (_event, options?: OAuthStartTelemetryOptions) => {
      const telemetrySource = resolveOAuthTelemetrySource(options?.source);
      try {
        const credentials =
          await claudeSetupTokenService!.readCredentialsFromCLIStorage({
            logProbe: true,
          });
        if (!credentials) {
          return { success: false, reason: "not_found" as const };
        }

        // This polls while the user completes sign-in in the terminal, so the
        // stale credential that sign-in is meant to replace is still on disk
        // for most of that window. What we are waiting for is a freshly minted
        // token, and those are live by definition — so liveness is the test.
        // Accepting a merely renewable credential here would let the very first
        // poll adopt the stale one and report success before the user has
        // typed anything, which is the same false success Connect used to give.
        if (!claudeAccessTokenIsLive(credentials)) {
          return { success: false, reason: "not_found" as const };
        }

        if (!oauthFlowStartedAt.has("anthropic")) {
          oauthFlowStartedAt.set("anthropic", Date.now());
        }

        const tokenInput = {
          provider: "anthropic" as const,
          ...claudeCredentialsToTokenLifetime(credentials, {
            fallbackTtlSeconds: SETUP_TOKEN_ASSUMED_TTL_SECONDS,
          }),
        };

        await persistOAuthConnection("anthropic", tokenInput, {
          flow_source: "keychain",
          source: telemetrySource,
        });

        return { success: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Sync failed";
        return { success: false, reason: "error" as const, error: message };
      }
    },
  );

  // Claude OAuth: Paste token (alternative to full OAuth flow)
  ipcMain.handle(
    "auth:claude:paste-token",
    async (_event, token: string, options?: OAuthStartTelemetryOptions) => {
      const telemetrySource = resolveOAuthTelemetrySource(options?.source);
    try {
      console.log("[OAuth IPC] Pasting Claude OAuth token");
      if (!oauthFlowStartedAt.has("anthropic")) {
        oauthFlowStartedAt.set("anthropic", Date.now());
      }
      trackOAuthStep("anthropic", "paste_token_submitted", {
        source: telemetrySource,
        stage: "paste",
        flow_source: "paste",
      });

      // Validate token format (Claude OAuth tokens start with sk-ant-oat)
      if (!token || typeof token !== "string") {
        trackOAuthFailed("anthropic", "Token is required", { stage: "paste" });
        return {
          success: false,
          error: "Token is required",
        };
      }

      const cleanedToken = sanitizeOAuthAccessToken("anthropic", token);

      if (!cleanedToken.startsWith("sk-ant-oat")) {
        trackOAuthFailed("anthropic", "Invalid token format", { stage: "paste" });
        return {
          success: false,
          error:
            "Invalid token format. Claude OAuth tokens start with sk-ant-oat",
        };
      }

      // A pasted setup-token arrives on its own: no refresh token, no expiry.
      // claudeCredentialsToTokenLifetime echoes the access token into the
      // refresh slot to satisfy storeToken, and isUsableRefreshToken keeps the
      // refresh path from trying to redeem it.
      const tokenInput = {
        provider: "anthropic" as const,
        ...claudeCredentialsToTokenLifetime(
          { accessToken: cleanedToken },
          { fallbackTtlSeconds: SETUP_TOKEN_ASSUMED_TTL_SECONDS },
        ),
      };

      await persistOAuthConnection("anthropic", tokenInput, {
        flow_source: "paste",
        stage: "paste",
        source: telemetrySource,
      });

      console.log("[OAuth IPC] Claude OAuth token stored successfully");
      return { success: true };
    } catch (error) {
      console.error("[OAuth IPC] Failed to paste Claude token:", error);
      const message = error instanceof Error ? error.message : "Paste token failed";
      trackOAuthFailed("anthropic", message, { stage: "paste" });
      return {
        success: false,
        error: message,
      };
    }
  });

  // Force-refresh handler (renderer). The gateway reaches the same code over
  // the FORCE_OAUTH_REFRESH child-process message (electron/index.cjs).
  ipcMain.handle("auth:force-refresh", async (_event, provider: "openai" | "anthropic") => {
    try {
      return await forceRefreshOAuthToken(provider);
    } catch (error) {
      console.error(`[OAuth IPC] Force-refresh failed for ${provider}:`, error);
      return { success: false, error: (error as Error).message };
    }
  });

  // Start the token refresh timer
  startRefreshTimer();

  console.log("[OAuth IPC] Initialized successfully");
}

/**
 * Get OAuth token storage (for internal use)
 */
export function getOAuthTokenStorage(): OAuthTokenStorage | null {
  return oauthTokenStorage;
}

/**
 * Cleanup on app quit
 */
export function cleanupOAuthServers(): void {
  trackOAuthEvent = undefined;
  oauthFlowStartedAt.clear();
  // Stop refresh timer
  stopRefreshTimer();

  // Stop callback servers (OpenAI only)
  for (const [provider, server] of activeServers.entries()) {
    console.log(`[OAuth IPC] Stopping ${provider} callback server`);
    server.stop();
  }
  activeServers.clear();
  activeFlows.clear();
}
