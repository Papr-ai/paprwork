/**
 * Papr Login IPC Handlers
 *
 * Handles OAuth PKCE flow directly with Auth0 for Papr authentication.
 * Replaces the old dashboard-redirect flow with a direct OAuth flow.
 *
 * Flow:
 *   1. Generate PKCE code_verifier + code_challenge
 *   2. Open Auth0 /authorize in system browser
 *   3. Auth0 redirects to papr://auth/callback?code=xxx
 *   4. Exchange code for tokens via Auth0 /oauth/token
 *   5. Decode ID token to extract Parse sessionToken + objectId
 *   6. Call Parse GraphQL to provision org/namespace/API key (if first login)
 *   7. Store the API key as PAPR_API_KEY in keychain
 */

import { app, ipcMain, BrowserWindow, shell, dialog } from "electron";
import { isAuth0RefreshRejection } from "../../core/utils/auth0RefreshRejection.js";
import {
  decideHandoffAccount,
  handoffLanding,
  resolveHandoffApp,
  HandoffRedeemError,
  pickHandoffWindow,
  isOpenUrl,
  parseOpenLink,
  type HandoffRedeemResult,
  isHandoffUrl,
  parseHandoffCode,
  redeemHandoffCode,
} from "./paprHandoff.js";
import { CustomKeysStorage, SettingsStorage } from "../../core/storage/index.js";
import { invalidateKeyCache } from "./customKeys.js";
import { pickUsableApiKey, probeApiKey } from "../../core/papr/apiKeyProbe.js";
import {
  activatePaprWorkspaceLocally,
  notifyGatewayWorkspaceSwitch,
  notifyGatewayPaprApiKeyUpdate,
  registerPaprWorkspaceHandlers,
} from "./paprWorkspace.js";
import {
  ensureDeveloperStripeSubscription,
  invalidatePlanSummaryCache,
  isCreditsBillingOrg,
} from "./paprBilling.js";
import {
  loopbackPortFromRedirectUri,
  paprSignedInFunnel,
  settlePaprAuthCallbackServer,
  startPaprAuthCallbackServer,
  stopPaprAuthCallbackServer,
} from "./paprAuthCallbackServer.js";
import {
  clearPaprWorkspaceCache,
  readCachedNamespaces,
  readCachedWorkspaces,
  resolveAuthoritativeWorkspaceId,
  writeCachedNamespaces,
  writeCachedWorkspaces,
  type CachedWorkspace,
} from "./paprWorkspaceCache.js";
import {
  fetchWorkspaceMembers,
  sendWorkspaceInvite,
  updateWorkspaceMemberRole,
} from "./paprWorkspaceTeam.js";
import { registerPaprBillingHandlers } from "./paprBilling.js";
import { endParseSession } from "../../gateway/services/appRuntime/endParseSession.js";
import { coalesce, parseFetch } from "./parseTransport.js";
import * as crypto from "crypto";
import path from "node:path";
import { getPaprDataDir } from "../../core/utils/paprRoot.js";
import {
  getConfiguredParseGraphqlUrl,
  getConfiguredPaprPlatformUrl,
  getPaprTeamPlatformUrl,
} from "../../core/utils/paprPlatformUrl.js";
import {
  getPaprBaseDir,
  isWorkspacePointerAlignedWithProfile,
  readActiveWorkspacePointer,
  type ActiveWorkspacePointer,
} from "../../core/utils/paprWorkspace.js";
import {
  paprApiKeyMatchesNamespace,
  paprApiKeyMatchesNamespaceBound,
  paprNamespaceApiKeyName,
  parsePaprApiKeyScope,
} from "../../core/utils/paprApiKey.js";
import {
  logPaprLoginStep,
  PAPR_LOGIN_STEP_EVENT,
  type PaprLoginStep,
} from "../../core/telemetry/paprLoginSteps.js";
import {
  deriveProvisioningDefaults,
  isProvisioningDeferred,
  isProvisioningSetupRequired,
  resolveProvisioningPlan,
  sanitizeProvisioningName,
  DEFAULT_NAMESPACE_NAME,
  type ProvisioningNameDefaults,
  type WorkspaceOrganizationState,
} from "../../core/papr/provisioningDefaults.js";
import {
  GET_WORKSPACE_ORG_CLAIM_STATE,
  LINK_ORG_SUBSCRIPTION,
  UPDATE_WORKSPACE_ORG,
  readSubscriptionPointerId,
} from "../../core/papr/paprLoginGraphql.js";

/**
 * Sync Papr profile fields to gateway settings file so the gateway process
 * (including CodeIndexerService) can use it as user_id on memory writes.
 */
export async function syncProfileToGatewaySettings(
  email: string,
  userId: string,
  displayName?: string,
  imageUrl?: string,
  organization?: string,
  workspaceId?: string,
  workspaceName?: string,
): Promise<void> {
  try {
    const fsP = await import("fs/promises");
    const pathM = await import("path");
    const { invalidatePaprUserIdCache } = await import(
      "../../gateway/utils/paprUserId.js"
    );
    const { invalidateGatewayPaprProfileCache } = await import(
      "../../gateway/utils/paprGatewayProfile.js"
    );
    const settingsPath = path.join(getPaprDataDir(), "settings.json");
    let settings: Record<string, unknown> = {};
    try {
      const raw = await fsP.readFile(settingsPath, "utf-8");
      settings = JSON.parse(raw);
    } catch { /* file may not exist yet */ }
    if (!settings.profile || typeof settings.profile !== "object") {
      settings.profile = { name: "", email: "", imageUrl: "" };
    }
    const profile = settings.profile as Record<string, string>;
    profile.email = email;
    profile.paprUserId = userId;
    if (displayName?.trim()) {
      profile.name = displayName.trim();
    }
    if (imageUrl?.trim()) {
      profile.imageUrl = imageUrl.trim();
    }
    if (organization?.trim()) {
      profile.organization = organization.trim();
    }
    if (workspaceId?.trim()) {
      profile.paprWorkspaceId = workspaceId.trim();
    }
    if (workspaceName?.trim()) {
      profile.paprWorkspaceName = workspaceName.trim();
    }
    await fsP.mkdir(pathM.dirname(settingsPath), { recursive: true });
    await fsP.writeFile(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
    invalidatePaprUserIdCache();
    invalidateGatewayPaprProfileCache();
    console.log(`[PaprLogin] Synced profile to gateway settings: ${email} (${userId})`);
  } catch (e) {
    console.warn("[PaprLogin] Failed to sync profile to gateway settings:", e);
  }
}

/** Remove Papr user id from gateway settings after logout. */
export async function clearPaprUserIdFromGatewaySettings(): Promise<void> {
  try {
    const fsP = await import("fs/promises");
    const { invalidatePaprUserIdCache } = await import(
      "../../gateway/utils/paprUserId.js"
    );
    const { invalidateGatewayPaprProfileCache } = await import(
      "../../gateway/utils/paprGatewayProfile.js"
    );
    const settingsPath = path.join(getPaprDataDir(), "settings.json");
    let settings: Record<string, unknown> = {};
    try {
      const raw = await fsP.readFile(settingsPath, "utf-8");
      settings = JSON.parse(raw);
    } catch {
      return;
    }
    if (!settings.profile || typeof settings.profile !== "object") {
      return;
    }
    const profile = settings.profile as Record<string, string>;
    delete profile.paprUserId;
    delete profile.paprWorkspaceId;
    delete profile.paprWorkspaceName;
    await fsP.writeFile(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
    invalidatePaprUserIdCache();
    invalidateGatewayPaprProfileCache();
    console.log("[PaprLogin] Cleared paprUserId from gateway settings");
  } catch (e) {
    console.warn("[PaprLogin] Failed to clear paprUserId from gateway settings:", e);
  }
}

// Auth0 configuration — env vars for dev, defaults for prod
// Remove https:// prefix if present (to avoid double https in URLs)
const AUTH0_DOMAIN = (process.env.AUTH0_DOMAIN || "papr.auth0.com").replace(/^https?:\/\//, "");
const AUTH0_CLIENT_ID = process.env.AUTH0_CLIENT_ID || "asVGkVRkRAxYvtQadqivntIRjB4D1Iur";
const PAPR_SCHEME = (process.env.PAPR_PROFILE || "").trim().toLowerCase() === "dev" ? "papr-dev" : "papr";
const AUTH0_REDIRECT_URI = `${PAPR_SCHEME}://auth/callback`;
const AUTH0_SCOPE = "openid profile email offline_access";

console.log("[PaprLogin] Configuration:");
console.log(`  AUTH0_DOMAIN: ${AUTH0_DOMAIN}`);
console.log(`  AUTH0_CLIENT_ID: ${AUTH0_CLIENT_ID}`);
console.log(`  ENV AUTH0_DOMAIN: ${process.env.AUTH0_DOMAIN || "(not set)"}`);
console.log(`  ENV AUTH0_CLIENT_ID: ${process.env.AUTH0_CLIENT_ID || "(not set)"}`);

// Parse Server configuration
const PARSE_GRAPHQL_URL = process.env.PARSE_GRAPHQL_URL || "https://server.papr.ai/graphql";
const PARSE_APP_ID = process.env.PARSE_APP_ID || "671e705a-f735-4ec0-8474-15899a475440";

export type PaprAuthMode = "login" | "signup";
export type PaprLoginSource = "auth_wall" | "settings" | "unknown";

interface PaprLoginState {
  pendingState?: string;
  codeVerifier?: string;
  mode?: PaprAuthMode;
  source?: PaprLoginSource;
  redirectUri?: string;
}

interface PersistedPkceState {
  pendingState: string;
  codeVerifier: string;
  mode?: PaprAuthMode;
  source?: PaprLoginSource;
  /** Loopback redirect used for this attempt, so a restart can listen again on it. */
  redirectUri?: string;
  createdAt: string;
}

const loginState: PaprLoginState = {};
const PKCE_TTL_MS = 10 * 60 * 1000;
/** When shell.openExternal(authUrl) ran — for callback duration metrics. */
let loginBrowserOpenedAt: number | null = null;

type LoginTelemetryTracker = (
  eventName: string,
  properties?: Record<string, unknown>,
) => void;

let trackLoginEvent: LoginTelemetryTracker | undefined;
/** The app's main window (created/shown on demand). Set by the Electron entry. */
let mainWindowProvider: (() => Promise<BrowserWindow | null> | BrowserWindow | null) | undefined;
let loginCompletionInFlight = false;

interface PendingOrgSetupContext {
  parseSessionToken: string;
  refreshToken?: string;
  objectId: string;
  email: string;
  displayName: string;
  profileImage?: string;
  workspaceInfo: SelectedWorkspaceInfo;
  needsOrg: boolean;
  needsNamespace: boolean;
  defaults: ProvisioningNameDefaults;
  completedMode: PaprAuthMode;
  completedSource: PaprLoginSource;
}

let pendingOrgSetup: PendingOrgSetupContext | null = null;

function getPkceStatePath(): string {
  return path.join(getPaprBaseDir(), "data", "papr-auth-pkce.json");
}

async function persistPkceState(state: PersistedPkceState): Promise<void> {
  const fs = await import("fs/promises");
  const filePath = getPkceStatePath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(state, null, 2), "utf-8");
}

async function loadPersistedPkceState(): Promise<PersistedPkceState | null> {
  const fs = await import("fs/promises");
  const filePath = getPkceStatePath();
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as PersistedPkceState;
    if (
      !parsed.pendingState ||
      !parsed.codeVerifier ||
      !parsed.createdAt ||
      Date.now() - new Date(parsed.createdAt).getTime() > PKCE_TTL_MS
    ) {
      await clearPersistedPkceState();
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function clearPersistedPkceState(): Promise<void> {
  const fs = await import("fs/promises");
  const filePath = getPkceStatePath();
  try {
    await fs.unlink(filePath);
  } catch {
    // File may not exist
  }
}

function clearInMemoryPkceState(): void {
  loginState.pendingState = undefined;
  loginState.codeVerifier = undefined;
  loginState.mode = undefined;
  loginState.source = undefined;
  loginState.redirectUri = undefined;
}

async function restorePkceFromDisk(): Promise<void> {
  const persisted = await loadPersistedPkceState();
  if (!persisted) {
    return;
  }
  loginState.pendingState = persisted.pendingState;
  loginState.codeVerifier = persisted.codeVerifier;
  loginState.mode = persisted.mode;
  loginState.source = persisted.source;
  loginState.redirectUri = persisted.redirectUri;
}

async function hydratePkceForCallback(state: string | null): Promise<void> {
  if (
    loginState.codeVerifier &&
    loginState.pendingState &&
    (!state || loginState.pendingState === state)
  ) {
    return;
  }

  const persisted = await loadPersistedPkceState();
  if (!persisted) {
    return;
  }

  if (state && persisted.pendingState !== state) {
    return;
  }

  loginState.pendingState = persisted.pendingState;
  loginState.codeVerifier = persisted.codeVerifier;
  loginState.mode = persisted.mode;
  loginState.source = persisted.source;
  loginState.redirectUri = persisted.redirectUri;
}

/** Shown in the app when the browser never came back to the loopback listener. */
export const PAPR_LOGIN_TIMED_OUT_MESSAGE =
  "Sign-in timed out before your browser came back to Papr Work. Click Sign in to try again.";

/**
 * Listen on 127.0.0.1 for the browser to hand back the Auth0 code.
 * Used when starting a login and again after a restart mid-sign-in
 * (exactPort), so the redirect never lands on a closed port.
 */
async function armLoopbackCallback(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
  opts: { expectedState: string; exactPort?: number; windowMs?: number },
): Promise<string> {
  return startPaprAuthCallbackServer(
    async (params, verificationCode) => {
      const oauthError = params.get("error");
      if (oauthError) {
        notifyLoginError(
          undefined,
          formatAuth0CallbackError(oauthError, params.get("error_description")),
        );
        return;
      }
      try {
        // Store verification code with OAuth params for manual entry fallback
        const { storeVerificationCode } = await import("./paprAuthCallbackServer.js");
        storeVerificationCode(verificationCode, {
          code: params.get("code"),
          state: params.get("state"),
        });
        await completePaprAuthCallback(
          params.get("code"),
          params.get("state"),
          customKeysStorage,
          settingsStorage,
        );
      } catch (callbackError) {
        notifyLoginError(
          undefined,
          callbackError instanceof Error ? callbackError.message : "Login failed",
        );
      }
    },
    {
      funnel: paprSignedInFunnel(settingsStorage, app.isPackaged),
      expectedState: opts.expectedState,
      exactPort: opts.exactPort,
      windowMs: opts.windowMs,
      onTimeout: () => {
        // Only if this attempt is still the pending one (not cancelled/replaced).
        if (loginState.pendingState !== opts.expectedState) return;
        console.warn("[PaprLogin] Browser never returned to the localhost callback");
        notifyLoginError(undefined, PAPR_LOGIN_TIMED_OUT_MESSAGE);
        clearInMemoryPkceState();
        void clearPersistedPkceState();
      },
    },
  );
}

/**
 * Papr restarted (crash, update, dev reload) while the user was signing in
 * in the browser. Listen again on the same port so the redirect still lands.
 */
async function rearmPendingLoopbackLogin(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<void> {
  const persisted = await loadPersistedPkceState();
  const port = loopbackPortFromRedirectUri(persisted?.redirectUri);
  if (!persisted || !port) return;
  const remaining = PKCE_TTL_MS - (Date.now() - new Date(persisted.createdAt).getTime());
  if (remaining < 15_000) return;
  try {
    await armLoopbackCallback(customKeysStorage, settingsStorage, {
      expectedState: persisted.pendingState,
      exactPort: port,
      windowMs: remaining,
    });
    console.log(`[PaprLogin] Re-armed localhost callback on :${port} for a pending sign-in`);
  } catch (err) {
    console.warn("[PaprLogin] Could not re-arm localhost callback:", err);
  }
}

function trackLoginStep(
  step: PaprLoginStep,
  properties?: Record<string, unknown>,
): void {
  const payload: Record<string, unknown> = {
    step,
    ...(loginState.mode ? { mode: loginState.mode } : {}),
    ...(loginState.source ? { source: loginState.source } : {}),
    ...properties,
  };
  if (
    loginBrowserOpenedAt !== null &&
    (step === "callback_received" ||
      step === "login_success_notified" ||
      step === "token_exchanged")
  ) {
    payload.duration_ms = Date.now() - loginBrowserOpenedAt;
  }
  logPaprLoginStep(step, payload);
  trackLoginEvent?.(PAPR_LOGIN_STEP_EVENT, payload);
}

function trackLoginStarted(mode: PaprAuthMode, source: PaprLoginSource): void {
  trackLoginEvent?.("paprwork_papr_login_started", { mode, source });
}

function trackLoginCompleted(mode: PaprAuthMode | undefined, source: PaprLoginSource | undefined): void {
  trackLoginEvent?.("paprwork_papr_login_completed", {
    ...(mode ? { mode } : {}),
    ...(source ? { source } : {}),
  });
  loginBrowserOpenedAt = null;
}

function trackLoginFailed(
  error: string,
  options?: {
    mode?: PaprAuthMode;
    source?: PaprLoginSource;
    stage?: "start" | "callback";
  },
): void {
  trackLoginEvent?.("paprwork_papr_login_failed", {
    error,
    ...(options?.mode ? { mode: options.mode } : {}),
    ...(options?.source ? { source: options.source } : {}),
    ...(options?.stage ? { stage: options.stage } : {}),
  });
  loginBrowserOpenedAt = null;
}

/** Build Auth0 authorize URL. Use screen_hint=signup so new users see registration, not login. */
export function buildAuth0AuthorizeUrl(params: {
  state: string;
  codeChallenge: string;
  mode?: PaprAuthMode;
  redirectUri?: string;
}): URL {
  const authUrl = new URL(`https://${AUTH0_DOMAIN}/authorize`);
  authUrl.searchParams.set("client_id", AUTH0_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", params.redirectUri ?? AUTH0_REDIRECT_URI);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", params.codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", AUTH0_SCOPE);
  authUrl.searchParams.set("state", params.state);
  authUrl.searchParams.set("audience", `https://${AUTH0_DOMAIN}/userinfo`);

  if (params.mode === "signup") {
    authUrl.searchParams.set("screen_hint", "signup");
  } else {
    // Returning users: account picker when a browser session exists (SSO-friendly)
    authUrl.searchParams.set("prompt", "select_account");
  }

  return authUrl;
}

/**
 * Optional Auth0 federated logout in the system browser.
 * Only used when AUTH0_LOGOUT_RETURN_TO is set AND whitelisted in Auth0
 * (Application → Settings → Allowed Logout URLs). Desktop apps default to
 * local-only logout — no browser tab, no error page.
 */
export function buildAuth0LogoutUrl(returnTo: string): string {
  const url = new URL(`https://${AUTH0_DOMAIN}/v2/logout`);
  url.searchParams.set("client_id", AUTH0_CLIENT_ID);
  url.searchParams.set("return_to", returnTo);
  return url.toString();
}

function getAuth0LogoutReturnTo(): string | undefined {
  const raw = process.env.AUTH0_LOGOUT_RETURN_TO?.trim();
  return raw || undefined;
}

/** Map Auth0 callback errors to actionable messages for the app UI. */
export function formatAuth0CallbackError(
  error: string,
  errorDescription?: string | null,
): string {
  const code = error.toLowerCase();
  const desc = (errorDescription || "").toLowerCase();

  if (code === "access_denied") {
    if (
      desc.includes("wrong") ||
      desc.includes("invalid") ||
      desc.includes("password") ||
      desc.includes("credentials")
    ) {
      return (
        "Incorrect email or password. If you don't have a Papr account yet, " +
        "use Create Account instead of Sign in."
      );
    }
    if (desc.includes("signup") || desc.includes("sign up") || desc.includes("register")) {
      return "No Papr account found for that email. Use Create Account to register.";
    }
    return "Sign-in was cancelled. Please try again.";
  }

  if (
    desc.includes("user") &&
    (desc.includes("not found") ||
      desc.includes("doesn't exist") ||
      desc.includes("does not exist") ||
      desc.includes("no user"))
  ) {
    return "No Papr account found for that email. Use Create Account to register a new account.";
  }

  if (errorDescription) {
    return `Authentication failed: ${errorDescription}`;
  }

  return `Authentication failed (${error}). Please try again.`;
}

function notifyLoginError(win: BrowserWindow | undefined, message: string): void {
  trackLoginFailed(message, {
    mode: loginState.mode,
    source: loginState.source,
    stage: "callback",
  });
  const targets = win
    ? [win]
    : BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  for (const target of targets) {
    target.webContents.send("papr:login-error", { error: message });
  }
}

function notifyLoginSuccess(data: {
  email: string;
  name: string;
  userId: string;
}): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("papr:login-success", data);
    }
  }
}

function notifySetupRequired(data: {
  orgName: string;
  namespaceName: string;
  needsOrg: boolean;
  needsNamespace: boolean;
}): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("papr:setup-required", data);
    }
  }
}

// ─── PKCE Helpers ──────────────────────────────────────────────

function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function generateCodeChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function generateState(): string {
  return crypto.randomBytes(16).toString("hex");
}

// ─── Token Exchange ────────────────────────────────────────────

async function exchangeCodeForTokens(
  code: string,
  codeVerifier: string,
  redirectUri: string = AUTH0_REDIRECT_URI,
): Promise<{
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  token_type: string;
}> {
  const response = await fetch(`https://${AUTH0_DOMAIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: AUTH0_CLIENT_ID,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
    }),
  });

  if (!response.ok) {
    const errorData = (await response.json().catch(() => ({}))) as Record<string, string>;
    throw new Error(
      `Token exchange failed: ${response.status} ${errorData.error_description || errorData.error || response.statusText}`,
    );
  }

  return response.json() as Promise<{
    access_token: string;
    refresh_token?: string;
    id_token?: string;
    expires_in: number;
    token_type: string;
  }>;
}

// ─── JWT Decode (no verification — tokens come from Auth0 over TLS) ───

function decodeIdToken(idToken: string): Record<string, any> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWT format");
  const payload = Buffer.from(parts[1], "base64url").toString("utf-8");
  return JSON.parse(payload);
}



// ─── Token Refresh ─────────────────────────────────────────────

/**
 * Use Auth0 refresh_token to get a new id_token, then extract a fresh
 * Parse sessionToken from the JWT claims.
 * Returns the new sessionToken (already persisted to keychain + profile).
 */
/** Auth0 refused the refresh (no token, revoked, expired): only a sign-in fixes it. */
class SessionRefreshRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionRefreshRejectedError";
  }
}

let refreshInFlight: Promise<string> | null = null;

/**
 * One Auth0 refresh at a time. Parallel callers share it: refresh tokens
 * rotate, so racing refreshes make Auth0 fail all but one (seen as 500s).
 */
function refreshSessionToken(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<string> {
  if (!refreshInFlight) {
    refreshInFlight = refreshSessionTokenOnce(customKeysStorage, settingsStorage).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

async function refreshSessionTokenOnce(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<string> {
  const refreshToken = await customKeysStorage.getKeyByName("PAPR_REFRESH_TOKEN");
  if (!refreshToken) {
    throw new SessionRefreshRejectedError("No refresh token available — user must re-login");
  }

  const currentSessionToken = await customKeysStorage.getKeyByName("PAPR_SESSION_TOKEN");
  console.log("[PaprLogin] Refreshing session token via Auth0...");

  const response = await fetch(`https://${AUTH0_DOMAIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: AUTH0_CLIENT_ID,
      refresh_token: refreshToken,
      // Keep this device's own Parse session. Without it Auth0 hands back the
      // account's newest session, so signing out elsewhere would end this one.
      ...(currentSessionToken ? { papr_session_token: currentSessionToken } : {}),
    }),
  });

  if (!response.ok) {
    const errorData = (await response.json().catch(() => ({}))) as Record<string, string>;
    // If refresh token is revoked/expired, clear it so we don't retry endlessly
    // 401/403/invalid_grant, or our Auth0 action's access_denied/session_ended
    // (which Auth0 sends as HTTP 500). A plain 5xx stays temporary.
    const rejected = isAuth0RefreshRejection(response.status, errorData);
    if (rejected) {
      const meta = await customKeysStorage.getKeyMetadataByName("PAPR_REFRESH_TOKEN");
      if (meta) await customKeysStorage.deleteKey(meta.id);
      console.error("[PaprLogin] Refresh token revoked or expired, cleared.");
    }
    throw new (rejected ? SessionRefreshRejectedError : Error)(
      `Token refresh failed: ${response.status} ${errorData.error_description || errorData.error || response.statusText}`,
    );
  }

  const tokens = (await response.json()) as {
    access_token: string;
    id_token?: string;
    refresh_token?: string;
    expires_in: number;
  };

  if (!tokens.id_token) {
    throw new Error("No id_token in refresh response");
  }

  // Auth0 may rotate refresh tokens — store the new one if provided
  if (tokens.refresh_token) {
    await customKeysStorage.addKey({
      name: "PAPR_REFRESH_TOKEN",
      value: tokens.refresh_token,
    });
  }

  // Extract new Parse session token from the fresh JWT
  const claims = decodeIdToken(tokens.id_token);
  const newSessionToken = claims["https://papr.scope.com/sessionToken"];
  if (!newSessionToken) {
    throw new Error("Refreshed ID token missing Parse sessionToken claim");
  }

  // Persist the new session token
  await customKeysStorage.addKey({
    name: "PAPR_SESSION_TOKEN",
    value: newSessionToken,
  });

  const profile = settingsStorage.getPaprProfile();
  if (profile) {
    settingsStorage.setPaprProfile({
      ...profile,
      sessionToken: newSessionToken,
    });
  }

  console.log("[PaprLogin] Session token refreshed successfully.");
  return newSessionToken;
}

/**
 * Wrapper around parseGraphQL that auto-refreshes the session on 401/expired errors.
 * Retries the original call once with the new token.
 */
async function parseGraphQLWithRefresh(
  sessionToken: string,
  query: string,
  variables: Record<string, unknown>,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<ParseGraphQLJson> {
  try {
    return await parseGraphQL(sessionToken, query, variables);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : "";
    if (
      msg.includes("Invalid session") ||
      msg.includes("209") ||
      msg.includes("unauthorized") ||
      msg.includes("401")
    ) {
      console.log("[PaprLogin] Session token expired, attempting refresh...");
      let newToken: string;
      try {
        newToken = await refreshSessionToken(customKeysStorage, settingsStorage);
      } catch (refreshError) {
        // Session revoked (e.g. after an incident) and no working refresh
        // token: only a fresh sign-in can recover. A 5xx or network error is
        // temporary and must not tell the person to sign in again.
        if (!(refreshError instanceof SessionRefreshRejectedError)) throw refreshError;
        throw signInRequired(
          `Your Papr session ended. Sign in again to continue. (${refreshError.message})`,
        );
      }
      return await parseGraphQL(newToken, query, variables);
    }
    throw error;
  }
}

/** Loose JSON shape returned by Parse GraphQL (nested fields accessed throughout this module). */
type ParseGraphQLJson = {
  [key: string]: ParseGraphQLJson | ParseGraphQLJson[] | string | number | boolean | null | undefined;
};

// ─── Parse GraphQL Client ──────────────────────────────────────

/**
 * Run a Parse GraphQL operation.
 *
 * Connection pooling, timeouts, jittered retry and circuit breaking all live in
 * `parseTransport`, shared with the profile-sync client so both compete for the
 * same bounded set of sockets rather than each opening its own.
 */
async function parseGraphQL(
  sessionToken: string,
  query: string,
  variables: Record<string, unknown>,
  options: { maxAttempts?: number } = {},
): Promise<ParseGraphQLJson> {
  const response = await parseFetch(PARSE_GRAPHQL_URL, {
    method: "POST",
    maxAttempts: options.maxAttempts,
    headers: {
      "Content-Type": "application/json",
      "X-Parse-Application-Id": PARSE_APP_ID,
      "X-Parse-Session-Token": sessionToken,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Parse GraphQL error: ${response.status} ${text}`);
  }

  const result = (await response.json()) as {
    data?: Record<string, unknown>;
    errors?: unknown[];
  };
  if (result.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(result.errors)}`);
  }

  return (result.data ?? {}) as ParseGraphQLJson;
}

// ─── GraphQL Mutations (matching papr-dev-platform) ────────────

const CREATE_ORGANIZATION = `
  mutation CreateOrganization(
    $name: String!,
    $ownerId: ID!,
    $workspaceId: ID,
    $planTier: String,
    $rateLimits: Object
  ) {
    createOrganization(
      input: {
        fields: {
          name: $name
          owner: { link: $ownerId }
          workspace: { link: $workspaceId }
          plan_tier: $planTier
          rate_limits: $rateLimits
        }
      }
    ) {
      organization {
        objectId
        name
      }
    }
  }
`;

const CREATE_NAMESPACE = `
  mutation CreateNamespace(
    $name: String!,
    $organizationId: ID!,
    $organizationIdString: String!,
    $environmentType: String!,
    $isActive: Boolean!
  ) {
    createNamespace(
      input: {
        fields: {
          name: $name
          environment_type: $environmentType
          organization: { link: $organizationId }
          organization_id: $organizationIdString
          is_active: $isActive
        }
      }
    ) {
      namespace {
        objectId
        name
      }
    }
  }
`;

const UPDATE_ORG_DEFAULT_NAMESPACE = `
  mutation UpdateOrganizationDefaultNamespace(
    $organizationId: ID!,
    $defaultNamespaceId: ID!
  ) {
    updateOrganization(
      input: {
        id: $organizationId
        fields: {
          default_namespace: { link: $defaultNamespaceId }
        }
      }
    ) {
      organization {
        objectId
      }
    }
  }
`;

const CREATE_API_KEY = `
  mutation CreateAPIKey(
    $key: String!,
    $name: String!,
    $organizationId: ID!,
    $namespaceId: ID!,
    $namespaceIdString: String!,
    $environment: String!,
    $permissions: [Any],
    $isActive: Boolean!,
    $userId: ID!,
    $workspaceId: String!
  ) {
    createAPIKey(
      input: {
        fields: {
          key: $key
          name: $name
          organization: { link: $organizationId }
          namespace: { link: $namespaceId }
          namespace_id: $namespaceIdString
          environment: $environment
          permissions: $permissions
          is_active: $isActive
          ACL: {
            users: {
              userId: $userId
              read: true
              write: true
            }
            roles: {
              roleName: $workspaceId
              read: true
              write: true
            }
            public: { read: false, write: false }
          }
        }
      }
    ) {
      aPIKey {
        objectId
        key
      }
    }
  }
`;

// Query to get API keys for a namespace
const GET_NAMESPACE_API_KEYS = `
  query GetNamespaceApiKeys($namespaceId: ID!) {
    aPIKeys(where: { namespace: { have: { objectId: { equalTo: $namespaceId } } }, is_active: { equalTo: true } }) {
      edges {
        node {
          objectId
          key
        }
      }
    }
  }
`;

const DEACTIVATE_API_KEY = `
  mutation DeactivateAPIKey($id: ID!) {
    updateAPIKey(input: { id: $id, fields: { is_active: false } }) {
      aPIKey {
        objectId
      }
    }
  }
`;

// ─── API Key Generation ────────────────────────────────────────

// Query to list workspaces the user belongs to (matches papr-dev-platform dashboard).
const GET_USER_WORKSPACES = `
  query GetUserWorkspaces($input: Workspace_followerWhereInput!) {
    workspace_followers(where: $input) {
      edges {
        node {
          objectId
          archive
          isMember
          isSelected
          workspace {
            objectId
            workspace_name
            # Server-computed, and a plain field rather than a pointer, so it
            # survives the ACL filtering that can strip the organization. It is
            # the only signal that reliably separates a shared workspace from a
            # one-member duplicate of the same name.
            memberCount
            organization {
              objectId
              name
              logoUrl
              # The org's own authoritative workspace. Duplicate workspaces share
              # a name, org and namespace, so this is what tells them apart.
              workspace {
                objectId
              }
              default_namespace {
                objectId
                name
              }
            }
          }
        }
      }
    }
  }
`;

/** Organizations the user owns directly (Parse class Organization → organizations). */
const GET_USER_OWNED_ORGANIZATIONS = `
  query GetUserOwnedOrganizations($userId: ID!) {
    organizations(
      where: {
        owner: { have: { objectId: { equalTo: $userId } } }
      }
      order: createdAt_DESC
    ) {
      edges {
        node {
          objectId
          name
          logoUrl
          default_namespace {
            objectId
            name
          }
          workspace {
            objectId
            workspace_name
          }
        }
      }
    }
  }
`;

// Query to get organization default namespace
const GET_ORG_DEFAULT_NAMESPACE = `
  query GetOrgDefaultNamespace($orgId: ID!) {
    organization(id: $orgId) {
      objectId
      name
      default_namespace {
        objectId
        name
      }
    }
  }
`;

// Query to get all namespaces for an organization
const GET_ORG_NAMESPACES = `
  query GetOrgNamespaces($orgId: ID!) {
    namespaces(where: { organization: { have: { objectId: { equalTo: $orgId } } } }, order: createdAt_DESC) {
      edges {
        node {
          objectId
          name
          environment_type
          is_active
        }
      }
    }
  }
`;

/**
 * Every organization attached to a workspace.
 *
 * `workSpace.organization` is a single pointer to the primary org, but
 * Organization carries its own `workspace` pointer — so one workspace can hold
 * several orgs, and the primary-org lookup alone hides the rest of them.
 */
const GET_WORKSPACE_ORGANIZATIONS = `
  query GetWorkspaceOrganizations($workspaceId: ID!) {
    organizations(
      where: { workspace: { have: { objectId: { equalTo: $workspaceId } } } }
      order: createdAt_DESC
    ) {
      edges {
        node {
          objectId
          name
        }
      }
    }
  }
`;

const UPDATE_WORKSPACE_FOLLOWER_SELECTION = `
  mutation UpdateWorkspaceFollowerSelection($input: UpdateWorkspace_followerInput!) {
    updateWorkspace_follower(input: $input) {
      workspace_follower {
        id
        isSelected
      }
    }
  }
`;

const UPDATE_USER_SELECTED_WORKSPACE = `
  mutation UpdateUserSelectedWorkspace($input: UpdateUserInput!) {
    updateUser(input: $input) {
      user {
        objectId
        isSelectedWorkspaceFollower {
          objectId
        }
      }
    }
  }
`;

/** Guard against server rows whose name is literally "null"/"undefined". */
function cleanWorkspaceName(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const lowered = trimmed.toLowerCase();
  if (lowered === "null" || lowered === "undefined") return undefined;
  return trimmed;
}

function workspaceDisplayName(input: {
  organizationName?: string;
  workspaceName?: string;
}): string {
  // Dashboard shows workspace_name (Papr, a12, Myadvice); org.name is often auto-provisioned.
  return (
    cleanWorkspaceName(input.workspaceName) ||
    cleanWorkspaceName(input.organizationName) ||
    "Workspace"
  );
}

type GraphQLExecutor = (
  query: string,
  variables: Record<string, unknown>,
) => Promise<ParseGraphQLJson>;

interface UserWorkspaceOption {
  followerId: string;
  workspaceId: string;
  workspaceName: string;
  organizationId: string;
  organizationName: string;
  isSelected: boolean;
  role: string;
  defaultNamespaceId?: string;
  /** Members on the workspace per the server. Undefined when unreadable. */
  memberCount?: number;
  /** This row is the workspace its own organization points at. */
  isOrgPrimary?: boolean;
}

/**
 * The cache row for a fetched workspace.
 *
 * Single conversion for all three write sites: they had drifted apart before,
 * and a field missing from one of them is a cache that silently loses it on the
 * next refresh through that path.
 */
function toCachedWorkspace(workspace: UserWorkspaceOption): CachedWorkspace {
  return {
    id: workspace.workspaceId,
    name: workspaceDisplayName(workspace),
    role: workspace.role,
    organizationId: workspace.organizationId,
    organizationName: workspace.organizationName,
    workspaceName: workspace.workspaceName,
    defaultNamespaceId: workspace.defaultNamespaceId,
    memberCount: workspace.memberCount,
    isOrgPrimary: workspace.isOrgPrimary,
  };
}

interface OwnedOrgInfo {
  organizationId: string;
  organizationName: string;
  defaultNamespaceId?: string;
}

interface NamespaceOrgContext {
  developerOrgId?: string;
  ownedOrgById: Map<string, OwnedOrgInfo>;
  ownedOrgByWorkspaceId: Map<string, OwnedOrgInfo>;
}

/**
 * Which Parse org holds namespaces for a workspace.
 * Team workspaces: workspace.organization (matches dashboard).
 * Personal Papr workspace (thin owned-org shell): user.organization_id (developer org).
 */
export function resolveNamespaceOrganizationId(input: {
  followerOrgId: string;
  ownedOrg?: OwnedOrgInfo;
  developerOrgId?: string;
}): string {
  const { followerOrgId, ownedOrg, developerOrgId } = input;

  if (ownedOrg) {
    if (followerOrgId === ownedOrg.organizationId) {
      return ownedOrg.organizationId;
    }
    if (developerOrgId) {
      return developerOrgId;
    }
    return ownedOrg.organizationId;
  }

  return followerOrgId;
}

/** Prefer resolved namespace org on login; never raw follower org when developer org applies. */
export function resolveLoginOrganizationId(input: {
  namespaceOrganizationId?: string;
  provisionOrganizationId?: string;
  developerOrganizationId?: string;
}): string | undefined {
  return (
    input.namespaceOrganizationId?.trim() ||
    input.provisionOrganizationId?.trim() ||
    input.developerOrganizationId?.trim() ||
    undefined
  );
}

async function loadNamespaceOrgContext(
  userId: string,
  graphql: GraphQLExecutor,
): Promise<NamespaceOrgContext> {
  const ownedOrgById = new Map<string, OwnedOrgInfo>();
  const ownedOrgByWorkspaceId = new Map<string, OwnedOrgInfo>();
  let developerOrgId: string | undefined;

  try {
    const devData = (await graphql(GET_USER_DEVELOPER_ORG, { userId })) as {
      user?: { organization_id?: string };
    };
    developerOrgId = devData.user?.organization_id?.trim() || undefined;
  } catch (devError) {
    console.warn("[PaprLogin] Developer org lookup failed:", devError);
  }

  try {
    const ownedData = (await graphql(GET_USER_OWNED_ORGANIZATIONS, { userId })) as {
      organizations?: {
        edges?: Array<{
          node?: {
            objectId?: string;
            name?: string;
            default_namespace?: { objectId?: string };
            workspace?: { objectId?: string };
          };
        }>;
      };
    };
    for (const edge of ownedData.organizations?.edges ?? []) {
      const node = edge.node;
      const orgId = node?.objectId as string | undefined;
      const orgName = node?.name?.trim();
      const workspaceId = node?.workspace?.objectId;
      if (orgId && orgName) {
        const info: OwnedOrgInfo = {
          organizationId: orgId,
          organizationName: orgName,
          defaultNamespaceId: node?.default_namespace?.objectId,
        };
        ownedOrgById.set(orgId, info);
        if (workspaceId) {
          ownedOrgByWorkspaceId.set(workspaceId, info);
        }
      }
    }
  } catch (ownedError) {
    console.warn("[PaprLogin] Owned organizations lookup failed:", ownedError);
  }

  return { developerOrgId, ownedOrgById, ownedOrgByWorkspaceId };
}

async function resolveNamespaceOrganizationForWorkspace(
  sessionToken: string,
  userId: string,
  workspaceId: string,
): Promise<{
  organizationId: string;
  organizationName: string;
  defaultNamespaceId?: string;
} | null> {
  const graphql: GraphQLExecutor = (query, variables) =>
    parseGraphQL(sessionToken, query, variables);
  const context = await loadNamespaceOrgContext(userId, graphql);

  const wsData = (await parseGraphQL(sessionToken, GET_WORKSPACE_ORG, {
    workspaceId,
  })) as {
    workSpace?: {
      workspace_name?: string;
      organization?: {
        objectId: string;
        name: string;
        default_namespace?: { objectId: string; name?: string };
      };
    };
  };
  const wsOrg = wsData.workSpace?.organization;
  if (!wsOrg?.objectId) {
    return null;
  }

  const followerOrgId = wsOrg.objectId;
  const ownedOrg = context.ownedOrgByWorkspaceId.get(workspaceId);
  const namespaceOrgId = resolveNamespaceOrganizationId({
    followerOrgId,
    ownedOrg,
    developerOrgId: context.developerOrgId,
  });
  const namespaceOrgInfo =
    context.ownedOrgById.get(namespaceOrgId) ??
    (ownedOrg?.organizationId === namespaceOrgId ? ownedOrg : undefined);

  if (ownedOrg && namespaceOrgId !== followerOrgId) {
    console.log(
      `[PaprLogin] Workspace ${wsData.workSpace?.workspace_name ?? workspaceId}: ` +
        `using developer org ${namespaceOrgId} for namespaces ` +
        `(follower org ${followerOrgId}, owned org ${ownedOrg.organizationId})`,
    );
  }

  return {
    organizationId: namespaceOrgId,
    organizationName: namespaceOrgInfo?.organizationName ?? wsOrg.name,
    defaultNamespaceId:
      namespaceOrgInfo?.defaultNamespaceId ?? wsOrg.default_namespace?.objectId,
  };
}

async function fetchUserWorkspaces(
  userId: string,
  graphql: GraphQLExecutor,
): Promise<UserWorkspaceOption[]> {
  const ownedOrgIds = new Set<string>();
  const context = await loadNamespaceOrgContext(userId, graphql);
  for (const orgId of context.ownedOrgById.keys()) {
    ownedOrgIds.add(orgId);
  }

  const data = (await graphql(GET_USER_WORKSPACES, {
    input: {
      user: { have: { objectId: { equalTo: userId } } },
      isMember: { equalTo: true },
    },
  })) as {
    workspace_followers?: {
      edges?: Array<{
        node?: {
          objectId?: string;
          isSelected?: boolean;
          workspace?: {
            objectId?: string;
            workspace_name?: string;
            memberCount?: number;
            organization?: {
              objectId?: string;
              name?: string;
              workspace?: { objectId?: string };
              default_namespace?: { objectId?: string; name?: string };
            };
          };
        };
      }>;
    };
  };

  const edges = data.workspace_followers?.edges ?? [];
  const workspaces: UserWorkspaceOption[] = [];
  const skipped: string[] = [];

  for (const edge of edges) {
    const node = edge.node;

    const workspace = node?.workspace;
    const organization = workspace?.organization;
    if (!node?.objectId || !workspace?.objectId || !organization?.objectId || !organization.name) {
      // A membership row that fails these checks disappears from the switcher
      // with no trace, which makes "my workspace is missing" impossible to
      // diagnose from logs. Record why it was dropped.
      skipped.push(
        `${workspace?.workspace_name ?? workspace?.objectId ?? "unknown"} ` +
          `(follower=${node?.objectId ?? "none"}, org=${organization?.objectId ?? "none"}, ` +
          `orgName=${JSON.stringify(organization?.name ?? null)})`,
      );
      continue;
    }

    const followerOrgId = organization.objectId;
    const ownedOrg = context.ownedOrgByWorkspaceId.get(workspace.objectId);
    const namespaceOrgId = resolveNamespaceOrganizationId({
      followerOrgId,
      ownedOrg,
      developerOrgId: context.developerOrgId,
    });
    const namespaceOrgInfo =
      context.ownedOrgById.get(namespaceOrgId) ??
      (ownedOrg?.organizationId === namespaceOrgId ? ownedOrg : undefined);
    const namespaceOrgName = namespaceOrgInfo?.organizationName ?? organization.name;
    const defaultNamespaceId =
      namespaceOrgInfo?.defaultNamespaceId ?? organization.default_namespace?.objectId;

    if (ownedOrg && namespaceOrgId !== followerOrgId) {
      console.log(
        `[PaprLogin] Workspace ${workspace.workspace_name ?? workspace.objectId}: ` +
          `using developer org ${namespaceOrgId} for namespaces ` +
          `(follower org ${followerOrgId}, owned org ${ownedOrg.organizationId})`,
      );
    }

    // An owned org appears in ownedOrgByWorkspaceId keyed by the workspace its
    // own pointer references, so membership there means the same thing as the
    // pointer we now select. Checking both covers orgs the user does not own.
    const isOrgPrimary =
      organization.workspace?.objectId === workspace.objectId ||
      context.ownedOrgByWorkspaceId.has(workspace.objectId);

    workspaces.push({
      followerId: node.objectId,
      workspaceId: workspace.objectId,
      workspaceName: workspace.workspace_name?.trim() || organization.name,
      organizationId: namespaceOrgId,
      organizationName: namespaceOrgName,
      isSelected: node.isSelected === true,
      role: ownedOrgIds.has(namespaceOrgId) ? "owner" : "member",
      defaultNamespaceId,
      memberCount:
        typeof workspace.memberCount === "number" ? workspace.memberCount : undefined,
      isOrgPrimary,
    });
  }

  workspaces.sort((a, b) =>
    workspaceDisplayName(a).localeCompare(workspaceDisplayName(b)),
  );

  if (skipped.length > 0) {
    console.warn(
      `[PaprLogin] Dropped ${skipped.length} of ${edges.length} workspace membership ` +
        `rows (incomplete organization data): ${skipped.join("; ")}`,
    );
  }
  console.log(
    `[PaprLogin] Parse returned ${edges.length} workspace membership rows, ` +
      `kept ${workspaces.length}: ${workspaces.map(workspaceDisplayName).join(", ") || "none"}`,
  );

  return workspaces;
}

/** Keep profile.organizationId aligned with the active workspace's namespace org. */
async function syncActiveWorkspaceOrganization(
  profile: PaprProfile,
  workspaces: UserWorkspaceOption[],
  settingsStorage: SettingsStorage,
  customKeysStorage: CustomKeysStorage,
): Promise<UserWorkspaceOption | undefined> {
  const requestedWorkspaceId =
    profile.workspaceId ||
    workspaces.find((workspace) => workspace.isSelected)?.workspaceId ||
    workspaces[0]?.workspaceId;
  if (!requestedWorkspaceId) {
    return undefined;
  }

  // The stored pointer can name a duplicate the switcher no longer shows, which
  // leaves billing and the team list on a one-member shell while the list shows
  // the real workspace. Route it through the same ranking so both agree, and so
  // the write below heals the stored value.
  const activeWorkspaceId = resolveAuthoritativeWorkspaceId(
    workspaces.map(toCachedWorkspace),
    requestedWorkspaceId,
  );
  if (activeWorkspaceId !== requestedWorkspaceId) {
    console.log(
      `[PaprLogin] Remapped active workspace ${requestedWorkspaceId} → ${activeWorkspaceId} (duplicate of the same org + namespace)`,
    );
  }

  const active = workspaces.find((workspace) => workspace.workspaceId === activeWorkspaceId);
  const namespaceOrgId = active?.organizationId;
  if (!active || !namespaceOrgId) {
    return undefined;
  }

  const workspaceChanged = active.workspaceId !== profile.workspaceId;

  // A workspace can host several organizations, and `active.organizationId` is
  // only its primary one. So an org that differs from the primary is the user's
  // deliberate in-workspace choice, not drift — realigning it here would undo
  // the namespace switch they just made (and issue a competing gateway switch
  // below, which supersedes theirs). Only realign when the workspace itself
  // changed, or when the profile carries no org at all.
  const shouldRealignOrg = workspaceChanged || !profile.organizationId;
  const orgChanged = shouldRealignOrg && namespaceOrgId !== profile.organizationId;
  const workspaceMetadataChanged =
    workspaceChanged || active.workspaceName !== profile.workspaceName;

  if (!orgChanged && !workspaceMetadataChanged) {
    return active;
  }

  settingsStorage.setPaprProfile({
    ...profile,
    workspaceId: active.workspaceId,
    workspaceName: active.workspaceName,
    organizationId: orgChanged ? namespaceOrgId : profile.organizationId,
  });

  await syncProfileToGatewaySettings(
    profile.email,
    profile.userId!,
    profile.displayName,
    profile.profileImage,
    orgChanged ? namespaceOrgId : profile.organizationId,
    active.workspaceId,
    active.workspaceName,
  );

  if (orgChanged) {
    console.log(
      `[PaprLogin] Synced profile to workspace ${active.workspaceName} namespace org ${namespaceOrgId}`,
    );
    const updatedProfile = settingsStorage.getPaprProfile()!;
    await syncNamespaceApiKeyIfNeeded({
      profile: updatedProfile,
      organizationId: namespaceOrgId,
      preferredNamespaceId:
        readActiveWorkspacePointer()?.namespaceId ?? profile.activeNamespaceId,
      customKeysStorage,
      settingsStorage,
    });
  } else {
    invalidateKeyCache();
    console.log(
      `[PaprLogin] Synced profile workspace metadata for ${active.workspaceName}`,
    );
  }

  return active;
}

async function fetchUserWorkspacesWithRefresh(
  profile: PaprProfile,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<UserWorkspaceOption[]> {
  // This is a three-query fan-out (workspaces, owned orgs, developer org) and
  // several callers can want it at once; they share one pass.
  return coalesce(`parse:workspaces:${profile.userId}`, () => {
    const graphql: GraphQLExecutor = (query, variables) =>
      parseGraphQLWithRefresh(
        profile.sessionToken!,
        query,
        variables,
        customKeysStorage,
        settingsStorage,
      );

    return fetchUserWorkspaces(profile.userId!, graphql);
  });
}

type PaprProfile = NonNullable<ReturnType<SettingsStorage["getPaprProfile"]>>;

// User's developer org (user.organization_id) — fallback only when no workspace is selected
const GET_USER_DEVELOPER_ORG = `
  query GetUserDeveloperOrg($userId: ID!) {
    user(id: $userId) {
      organization_id
    }
  }
`;

async function fetchUserDeveloperOrganizationId(
  sessionToken: string,
  userId: string,
): Promise<string | undefined> {
  const data = (await parseGraphQL(sessionToken, GET_USER_DEVELOPER_ORG, { userId })) as {
    user?: { organization_id?: string };
  };
  const orgId = data.user?.organization_id as string | undefined;
  return orgId?.trim() || undefined;
}

async function resolveOrganizationIdForProfile(
  profile: PaprProfile,
): Promise<string | undefined> {
  // The profile's org is authoritative when set: a workspace can host several
  // organizations, so the workspace lookup below only knows the primary one and
  // would silently move the user off the org they actually selected.
  if (profile.organizationId) {
    return profile.organizationId;
  }

  if (profile.sessionToken && profile.userId) {
    try {
      const graphql: GraphQLExecutor = (query, variables) =>
        parseGraphQL(profile.sessionToken!, query, variables);
      const workspaces = await fetchUserWorkspaces(profile.userId, graphql);
      if (profile.workspaceId) {
        const active = workspaces.find(
          (workspace) => workspace.workspaceId === profile.workspaceId,
        );
        if (active?.organizationId) {
          return active.organizationId;
        }
      }
      const selected = workspaces.find((workspace) => workspace.isSelected);
      if (selected?.organizationId) {
        return selected.organizationId;
      }
    } catch (error) {
      console.warn("[PaprLogin] Could not resolve namespace org from workspaces:", error);
    }
  }

  if (profile.sessionToken && profile.userId) {
    try {
      const developerOrgId = await fetchUserDeveloperOrganizationId(
        profile.sessionToken,
        profile.userId,
      );
      if (developerOrgId) {
        return developerOrgId;
      }
    } catch (error) {
      console.warn("[PaprLogin] Could not resolve user.organization_id:", error);
    }
  }

  return undefined;
}

async function switchSelectedWorkspaceOnServer(input: {
  sessionToken: string;
  userId: string;
  targetFollowerId: string;
  previousFollowerId?: string;
}): Promise<void> {
  if (input.previousFollowerId && input.previousFollowerId !== input.targetFollowerId) {
    await parseGraphQL(input.sessionToken, UPDATE_WORKSPACE_FOLLOWER_SELECTION, {
      input: {
        id: input.previousFollowerId,
        fields: {
          isSelected: false,
          user: { link: input.userId },
        },
      },
    });
  }

  await parseGraphQL(input.sessionToken, UPDATE_WORKSPACE_FOLLOWER_SELECTION, {
    input: {
      id: input.targetFollowerId,
      fields: {
        isSelected: true,
        user: { link: input.userId },
      },
    },
  });

  await parseGraphQL(input.sessionToken, UPDATE_USER_SELECTED_WORKSPACE, {
    input: {
      id: input.userId,
      fields: {
        isSelectedWorkspaceFollower: { link: input.targetFollowerId },
      },
    },
  });
}

function generateApiKey(organizationId: string, namespaceId: string): string {
  const randomKey = crypto.randomBytes(32).toString("base64url").slice(0, 32);
  return `sk-org-${organizationId}-namespace-${namespaceId}-${randomKey}`;
}

function memberRoleName(workspaceId: string): string {
  return workspaceId.startsWith("member-") ? workspaceId : `member-${workspaceId}`;
}

// Workspace-scoped org lookup (never scans all namespaces globally)
const GET_WORKSPACE_ORG = `
  query GetWorkspaceOrganization($workspaceId: ID!) {
    workSpace(id: $workspaceId) {
      objectId
      workspace_name
      organization {
        objectId
        name
        default_namespace {
          objectId
          name
        }
      }
    }
  }
`;

// Set namespace ACL: owner userId + role:member-{workspaceId}, no public access
const UPDATE_NAMESPACE_ACL = `
  mutation UpdateNamespaceACL(
    $namespaceId: ID!,
    $userId: ID!,
    $roleName: String!
  ) {
    updateNamespace(
      input: {
        id: $namespaceId
        fields: {
          ACL: {
            users: {
              userId: $userId
              read: true
              write: true
            }
            roles: {
              roleName: $roleName
              read: true
              write: true
            }
            public: { read: false, write: false }
          }
        }
      }
    ) {
      namespace {
        objectId
      }
    }
  }
`;

async function getSelectedWorkspaceId(
  sessionToken: string,
  userId: string,
): Promise<string | undefined> {
  const info = await getSelectedWorkspaceInfo(sessionToken, userId);
  if (info.workspaceId) {
    return info.workspaceId;
  }

  // No workspace is flagged isSelected (common: user never picked one in the
  // dashboard, or the follower row lost the flag). The user may still own
  // workspaces — reuse one instead of provisioning a duplicate. Without this
  // fallback every login created a fresh workspace + org for the same user.
  return await getAnyMemberWorkspaceId(sessionToken, userId);
}

/**
 * Any workspace this user is a member of, preferring one that already has an
 * organization with a default namespace (that is the workspace provisioning
 * would otherwise recreate). Returns undefined only when the user genuinely
 * has no workspaces.
 */
async function getAnyMemberWorkspaceId(
  sessionToken: string,
  userId: string,
): Promise<string | undefined> {
  try {
    const data = (await parseGraphQL(sessionToken, GET_USER_WORKSPACES, {
      input: {
        user: { have: { objectId: { equalTo: userId } } },
        isMember: { equalTo: true },
      },
    })) as {
      workspace_followers?: {
        edges?: Array<{
          node?: {
            archive?: boolean;
            workspace?: {
              objectId?: string;
              organization?: {
                objectId?: string;
                default_namespace?: { objectId?: string };
              };
            };
          };
        }>;
      };
    };

    const candidates = (data.workspace_followers?.edges ?? [])
      .map((edge) => edge.node)
      .filter((node): node is NonNullable<typeof node> => {
        return Boolean(node?.workspace?.objectId) && node?.archive !== true;
      });

    if (candidates.length === 0) {
      return undefined;
    }

    // Prefer a workspace that is already fully provisioned.
    const provisioned = candidates.find(
      (node) => node.workspace?.organization?.default_namespace?.objectId,
    );
    const chosen = provisioned ?? candidates[0];
    const workspaceId = chosen.workspace?.objectId;

    if (workspaceId) {
      console.log(
        `[PaprLogin] No selected workspace — reusing existing workspace ${workspaceId} ` +
          `(${candidates.length} membership(s) found) instead of creating a new one`,
      );
    }
    return workspaceId;
  } catch (error) {
    console.warn("[PaprLogin] Member workspace lookup failed:", error);
    return undefined;
  }
}

async function updateNamespaceACL(
  sessionToken: string,
  namespaceId: string,
  userId: string,
  workspaceId: string,
): Promise<void> {
  const roleName = memberRoleName(workspaceId);
  try {
    await parseGraphQL(sessionToken, UPDATE_NAMESPACE_ACL, {
      namespaceId,
      userId,
      roleName,
    });
    console.log(
      `[PaprLogin] Namespace ACL set: userId=${userId}, ${roleName}, public=false`,
    );
  } catch (aclError) {
    console.error("[PaprLogin] Failed to set namespace ACL:", aclError);
    throw aclError;
  }
}

// ─── Provisioning (org + namespace + API key) ──────────────────

/**
 * Check if user has an existing org/namespace/API key.
 * If not, create them. Returns the API key string.
 */
interface ProvisionResult {
  apiKey: string;
  organizationId: string;
  namespaceId: string;
  namespaceName: string;
}

async function assessProvisioningNeeds(
  sessionToken: string,
  userId: string,
  email: string,
  displayName: string | undefined,
  workspaceInfo: SelectedWorkspaceInfo,
): Promise<{
  plan: ReturnType<typeof resolveProvisioningPlan>;
  defaults: ProvisioningNameDefaults;
}> {
  let workspaceId = workspaceInfo.workspaceId;
  if (!workspaceId) {
    workspaceId = await getSelectedWorkspaceId(sessionToken, userId);
  }

  let workspaceOrganization: WorkspaceOrganizationState = workspaceInfo.organizationId
    ? "present"
    : "absent";
  let workspaceOrgHasDefaultNamespace = false;

  if (workspaceId) {
    try {
      const resolved = await resolveNamespaceOrganizationForWorkspace(
        sessionToken,
        userId,
        workspaceId,
      );
      if (resolved) {
        workspaceOrganization = "present";
        workspaceOrgHasDefaultNamespace = Boolean(resolved.defaultNamespaceId);
      } else if (workspaceInfo.organizationId) {
        const defaultNs = await resolveDefaultNamespaceForOrg(
          sessionToken,
          workspaceInfo.organizationId,
        );
        workspaceOrgHasDefaultNamespace = Boolean(defaultNs);
      }
    } catch (error) {
      // A failed lookup is not evidence that the workspace has no org, and
      // guessing "absent" here is what repointed shared workspaces at new orgs.
      console.error(
        "[PaprLogin] assessProvisioningNeeds workspace lookup failed, deferring provisioning:",
        error,
      );
      workspaceOrganization = "unknown";
    }
  }

  let developerOrgId: string | undefined;
  let developerOrgHasDefaultNamespace = false;
  let developerOrgLookupFailed = false;
  try {
    developerOrgId = await fetchUserDeveloperOrganizationId(sessionToken, userId);
    if (developerOrgId) {
      const defaultNs = await resolveDefaultNamespaceForOrg(sessionToken, developerOrgId);
      developerOrgHasDefaultNamespace = Boolean(defaultNs);
    }
  } catch (error) {
    console.error(
      "[PaprLogin] assessProvisioningNeeds developer org lookup failed, deferring provisioning:",
      error,
    );
    developerOrgLookupFailed = true;
  }

  const plan = resolveProvisioningPlan({
    workspaceId,
    workspaceOrganization,
    workspaceOrgHasDefaultNamespace,
    developerOrgId,
    developerOrgHasDefaultNamespace,
    developerOrgLookupFailed,
  });

  if (isProvisioningDeferred(plan)) {
    console.warn(
      `[PaprLogin] Provisioning deferred for workspace ${workspaceId ?? "(none)"}: ` +
        `organization state could not be verified.`,
    );
  }

  const defaults = deriveProvisioningDefaults({
    email,
    displayName,
    workspaceName: workspaceInfo.workspaceName,
  });

  return { plan, defaults };
}

async function provisionOrGetApiKey(
  sessionToken: string,
  userId: string,
  _userEmail: string,
  workspaceId: string | undefined,
  names: ProvisioningNameDefaults,
): Promise<ProvisionResult> {
  console.log("[PaprLogin] Provisioning org/namespace...");

  const orgName = names.orgName;
  const namespaceName = names.namespaceName;

  if (!workspaceId) {
    workspaceId = await getSelectedWorkspaceId(sessionToken, userId);
    if (workspaceId) {
      console.log(`[PaprLogin] Selected workspace: ${workspaceId}`);
    } else {
      console.log("[PaprLogin] No selected workspace — will create one");
    }
  }

  // 1. Resolve namespace org for selected workspace (team org or developer org)
  if (workspaceId) {
    // Only the lookup is guarded: a failure here is not evidence that the
    // workspace is unclaimed, so falling through would create a duplicate org
    // and repoint a workspace that already belongs to someone.
    let resolved: Awaited<ReturnType<typeof resolveNamespaceOrganizationForWorkspace>>;
    try {
      resolved = await resolveNamespaceOrganizationForWorkspace(
        sessionToken,
        userId,
        workspaceId,
      );
    } catch (wsErr) {
      console.error("[PaprLogin] Workspace org lookup failed:", wsErr);
      throw new Error(
        `Could not verify whether workspace ${workspaceId} already belongs to an organization. ` +
          `Refusing to provision a new one. Please try signing in again.`,
      );
    }

    if (resolved) {
      console.log(
        `[PaprLogin] Workspace ${workspaceId} → namespace org "${resolved.organizationName}" (${resolved.organizationId})`,
      );
      if (resolved.defaultNamespaceId) {
        return await resolveOrgApiKey(
          sessionToken,
          userId,
          resolved.organizationId,
          resolved.defaultNamespaceId,
          "default",
          workspaceId,
        );
      }

      console.log(
        `[PaprLogin] Namespace org ${resolved.organizationId} has no default namespace — creating one`,
      );
      return await createNamespaceAndKey(
        sessionToken,
        userId,
        resolved.organizationId,
        orgName,
        workspaceId,
        namespaceName,
      );
    }

    console.log(
      `[PaprLogin] Workspace ${workspaceId} has no organization — creating new org`,
    );
  }

  // 2. Fallback: user.organization_id (developer org without a linked workspace)
  let developerOrgId: string | undefined;
  try {
    developerOrgId = await fetchUserDeveloperOrganizationId(sessionToken, userId);
  } catch (devOrgErr) {
    // Same reasoning as the workspace lookup: an unreadable developer org must
    // not turn into a second org for the same user.
    console.error("[PaprLogin] Developer org lookup failed:", devOrgErr);
    throw new Error(
      "Could not verify whether you already have an organization. " +
        "Refusing to provision a new one. Please try signing in again.",
    );
  }

  if (developerOrgId) {
    console.log(`[PaprLogin] User developer org: ${developerOrgId}`);
    const defaultNs = await resolveDefaultNamespaceForOrg(sessionToken, developerOrgId);
    if (defaultNs) {
      return await resolveOrgApiKey(
        sessionToken,
        userId,
        developerOrgId,
        defaultNs.namespaceId,
        defaultNs.namespaceName,
        workspaceId ?? "",
      );
    }
    console.log("[PaprLogin] Developer org has no default namespace — creating one");
    return await createNamespaceAndKey(
      sessionToken,
      userId,
      developerOrgId,
      orgName,
      workspaceId ?? "",
      namespaceName,
    );
  }

  // 3. No org on workspace — full provisioning (new org + namespace + key)
  return await provisionNewOrgNamespace(
    sessionToken,
    userId,
    orgName,
    workspaceId,
    namespaceName,
  );
}

/**
 * Refuse to claim a workspace that already belongs to someone.
 *
 * Called before the org is created, so a claimed workspace leaves no orphan org
 * behind. Three signals, any of which blocks the claim:
 *   - the workspace already points at an organization
 *   - another organization points back at the workspace
 *   - the workspace has more than one member, so it is shared
 */
async function assertWorkspaceClaimable(
  sessionToken: string,
  workspaceId: string,
): Promise<void> {
  const data = (await parseGraphQL(sessionToken, GET_WORKSPACE_ORG_CLAIM_STATE, {
    workspaceId,
  })) as {
    workSpace?: {
      workspace_name?: string;
      memberCount?: number;
      followerCount?: number;
      organization?: { objectId?: string; name?: string };
    };
  };

  const workspace = data.workSpace;
  const existingOrgId = workspace?.organization?.objectId;

  if (existingOrgId) {
    throw new Error(
      `Workspace ${workspaceId} already belongs to organization ${existingOrgId}. ` +
        `Refusing to repoint it.`,
    );
  }

  const memberCount = workspace?.memberCount ?? 0;
  if (memberCount > 1) {
    throw new Error(
      `Workspace ${workspaceId} has ${memberCount} members, so it is shared. ` +
        `Its organization reads as empty, which usually means this account is ` +
        `missing the workspace role rather than that the workspace is unclaimed. ` +
        `Refusing to claim it.`,
    );
  }

  const claimingOrgs = await fetchWorkspaceOrganizationsWithSession(sessionToken, workspaceId);
  if (claimingOrgs.length > 0) {
    throw new Error(
      `Workspace ${workspaceId} is already claimed by ${claimingOrgs.length} organization(s): ` +
        `${claimingOrgs.map((org) => org.id).join(", ")}. Refusing to create another.`,
    );
  }
}

async function fetchWorkspaceOrganizationsWithSession(
  sessionToken: string,
  workspaceId: string,
): Promise<Array<{ id: string; name: string }>> {
  const data = (await parseGraphQL(sessionToken, GET_WORKSPACE_ORGANIZATIONS, {
    workspaceId,
  })) as {
    organizations?: { edges?: Array<{ node: { objectId: string; name?: string } }> };
  };

  return (data.organizations?.edges ?? [])
    .map((edge) => ({ id: edge.node.objectId, name: edge.node.name?.trim() || "" }))
    .filter((org) => org.id);
}

async function provisionNewOrgNamespace(
  sessionToken: string,
  userId: string,
  orgName: string,
  workspaceId: string | undefined,
  namespaceName: string,
): Promise<ProvisionResult> {
  console.log("[PaprLogin] Full provisioning: org + namespace + API key...");

  if (workspaceId) {
    await assertWorkspaceClaimable(sessionToken, workspaceId);
  }

  if (!workspaceId) {
    try {
      console.log("[PaprLogin] No workspace found, calling createWorkspace cloud function...");
      const wsResult = (await parseGraphQL(sessionToken, `
        mutation CreateWorkspaceCloud($input: CloudCodeFunctionInput!) {
          callCloudCode(input: $input) {
            result
          }
        }
      `, {
        input: {
          functionName: "createWorkspace",
          params: {
            workspace_name: orgName,
            workspace_url: orgName,
            image: {
              __type: "File",
              name: "default-workspace.png",
              url: "https://parseserverstoragewest.blob.core.windows.net/parse/default-workspace.png",
            },
          },
        },
      })) as {
        callCloudCode?: { result?: { workspace?: { objectId?: string } } };
      };

      const cloudResult = wsResult.callCloudCode?.result;
      if (cloudResult?.workspace?.objectId) {
        workspaceId = cloudResult.workspace.objectId as string;
        console.log(`[PaprLogin] Created workspace via cloud function: ${workspaceId}`);
      }
    } catch (wsCreateErr) {
      console.warn("[PaprLogin] Cloud function createWorkspace failed:", wsCreateErr);
    }
  }

  const createOrgData = (await parseGraphQL(sessionToken, CREATE_ORGANIZATION, {
    name: orgName,
    ownerId: userId,
    workspaceId: workspaceId || undefined,
    planTier: "developer",
    rateLimits: {
      max_memory_operations_per_month: 1000,
      max_storage_gb: 1,
      max_active_memories: 2500,
      rate_limit_per_minute: 10,
    },
  })) as { createOrganization: { organization: { objectId: string } } };

  const orgId = createOrgData.createOrganization.organization.objectId as string;
  console.log(`[PaprLogin] Created organization: ${orgId}`);

  if (workspaceId) {
    // Re-read between the claim check and the write: another client may have
    // linked an org in between, and losing that pointer is unrecoverable.
    const claimState = (await parseGraphQL(sessionToken, GET_WORKSPACE_ORG_CLAIM_STATE, {
      workspaceId,
    })) as { workSpace?: { subscription?: unknown; organization?: { objectId?: string } } };
    const currentOrgId = claimState.workSpace?.organization?.objectId;

    if (currentOrgId && currentOrgId !== orgId) {
      console.error(
        `[PaprLogin] Workspace ${workspaceId} was linked to organization ${currentOrgId} ` +
          `while provisioning ${orgId} — leaving the existing pointer untouched.`,
      );
    } else {
      await parseGraphQL(sessionToken, UPDATE_WORKSPACE_ORG, {
        workspaceId,
        organizationId: orgId,
      });
      await linkWorkspaceSubscription(sessionToken, orgId, claimState.workSpace?.subscription);
    }
  }

  return await createNamespaceAndKey(
    sessionToken,
    userId,
    orgId,
    orgName,
    workspaceId || "",
    namespaceName,
  );
}

/**
 * Give a newly created org the workspace's Subscription (Stripe customer). Without
 * it the dashboard saw an org with no billing and created a second org on first
 * visit, and checkout billed that one while this app's key stayed on the first.
 * Best effort: the org is usable without it, and the dashboard now reuses it anyway.
 */
async function linkWorkspaceSubscription(
  sessionToken: string,
  orgId: string,
  workspaceSubscription: unknown,
): Promise<void> {
  const subscriptionId = readSubscriptionPointerId(workspaceSubscription);
  if (!subscriptionId) return;
  try {
    await parseGraphQL(sessionToken, LINK_ORG_SUBSCRIPTION, {
      organizationId: orgId,
      subscriptionId,
    });
    console.log(`[PaprLogin] Linked workspace subscription ${subscriptionId} to org ${orgId}`);
  } catch (error) {
    console.warn(`[PaprLogin] Could not link subscription to org ${orgId}:`, error);
  }
}

/**
 * Create a namespace + API key under an existing org that has no namespace yet.
 */
async function createNamespaceAndKey(
  sessionToken: string,
  userId: string,
  orgId: string,
  orgName: string,
  workspaceId: string,
  namespaceName: string,
): Promise<ProvisionResult> {
  const nsName = namespaceName.trim() || DEFAULT_NAMESPACE_NAME;
  console.log(`[PaprLogin] Creating namespace "${nsName}" under org "${orgName}" (${orgId})...`);

  const createNsData = (await parseGraphQL(sessionToken, CREATE_NAMESPACE, {
    name: nsName,
    organizationId: orgId,
    organizationIdString: orgId,
    environmentType: "development",
    isActive: true,
  })) as { createNamespace: { namespace: { objectId: string } } };

  const nsId = createNsData.createNamespace.namespace.objectId as string;
  console.log(`[PaprLogin] Created namespace: ${nsId}`);

  if (workspaceId) {
    await updateNamespaceACL(sessionToken, nsId, userId, workspaceId);
  } else {
    console.warn(
      "[PaprLogin] No workspaceId — namespace ACL not set (namespace may inherit public CLP)",
    );
  }

  await parseGraphQL(sessionToken, UPDATE_ORG_DEFAULT_NAMESPACE, {
    organizationId: orgId,
    defaultNamespaceId: nsId,
  });

  const key = await createApiKey(sessionToken, userId, orgId, nsId, workspaceId);
  return {
    apiKey: key,
    organizationId: orgId,
    namespaceId: nsId,
    namespaceName: nsName,
  };
}

/**
 * Given an org + namespace, reuse an existing namespace API key or create one.
 */
/** Thrown when only a fresh sign-in may issue a new Papr API key. */
export class PaprSignInRequiredError extends Error {
  readonly code = "PAPR_SIGN_IN_REQUIRED";
  constructor(message: string) {
    super(message);
    this.name = "PaprSignInRequiredError";
  }
}

/** Set by main: raises the "Sign in to Papr again" notice. */
let signInRequiredListener: (() => void) | undefined;

/**
 * Build the error for a confirmed "only a fresh sign-in fixes it" state and tell
 * main right away, so a running app shows the notice even when the caller
 * swallows the error (profile refresh, workspace list, background prefetch).
 * Only call this for confirmed states: a refused Auth0 refresh, a revoked key,
 * no stored session. Never for a 5xx or network error.
 */
function signInRequired(message: string): PaprSignInRequiredError {
  try { signInRequiredListener?.(); } catch { /* notice is best effort */ }
  return new PaprSignInRequiredError(message);
}

async function resolveOrgApiKey(
  sessionToken: string,
  userId: string,
  orgId: string,
  namespaceId: string,
  namespaceName: string,
  workspaceId: string,
  authStores?: {
    customKeysStorage: CustomKeysStorage;
    settingsStorage: SettingsStorage;
  },
  options: { allowCreate?: boolean } = {},
): Promise<ProvisionResult> {
  const runGraphQL = authStores
    ? (query: string, variables: Record<string, unknown>) =>
        parseGraphQLWithRefresh(
          sessionToken,
          query,
          variables,
          authStores.customKeysStorage,
          authStores.settingsStorage,
        )
    : (query: string, variables: Record<string, unknown>) =>
        parseGraphQL(sessionToken, query, variables);

  const keyData = (await runGraphQL(GET_NAMESPACE_API_KEYS, {
    namespaceId,
  })) as {
    aPIKeys?: {
      edges?: Array<{ node?: { objectId?: string; key?: string } }>;
    };
  };
  const keyNodes = (keyData.aPIKeys?.edges ?? []).flatMap((e) =>
    e.node?.key ? [{ id: e.node.objectId, key: e.node.key }] : [],
  );
  const existingKeys = keyNodes.map((n) => n.key);
  const rejectedKeys = new Set<string>();
  const trackingProbe = async (k: string) => {
    const result = await probeApiKey(k);
    if (result === "rejected") rejectedKeys.add(k);
    return result;
  };
  // Turn off keys the server rejected so they cannot be used again. Only runs
  // once a working replacement exists, and never blocks sign-in on failure.
  const deactivateRejected = async () => {
    for (const n of keyNodes) {
      if (!n.id || !rejectedKeys.has(n.key)) continue;
      try {
        await runGraphQL(DEACTIVATE_API_KEY, { id: n.id });
        console.log("[PaprLogin] Deactivated rejected API key", n.id);
      } catch (error) {
        console.warn("[PaprLogin] Could not deactivate rejected API key", error);
      }
    }
  };
  // Only reuse a key the server accepts. A key with no developer user is
  // rejected (401) on every cloud call, and reusing it makes sign-in a no-op.
  const usableKey = await pickUsableApiKey(existingKeys, trackingProbe);
  if (usableKey) {
    console.log("[PaprLogin] Reusing existing API key for namespace");
    await deactivateRejected();
    return {
      apiKey: usableKey,
      organizationId: orgId,
      namespaceId,
      namespaceName,
    };
  }

  // Only a person signing in or picking a workspace may mint a key. Background
  // paths (startup sync, 401 recovery) must not, or a key an admin revoked
  // comes straight back with nobody approving it.
  if (options.allowCreate === false) {
    throw signInRequired(
      existingKeys.length > 0
        ? "Your Papr API key was revoked. Sign in again to continue."
        : "No Papr API key for this workspace. Sign in again to continue.",
    );
  }

  console.log(
    existingKeys.length > 0
      ? "[PaprLogin] Existing namespace API key(s) rejected by server, creating a new one..."
      : "[PaprLogin] No API key for namespace, creating one...",
  );
  const newKey = await createApiKey(
    sessionToken,
    userId,
    orgId,
    namespaceId,
    workspaceId,
  );
  await deactivateRejected();
  return { apiKey: newKey, organizationId: orgId, namespaceId, namespaceName };
}

interface OrgNamespaceChoice {
  namespaceId: string;
  namespaceName: string;
}

/** Resolve org default namespace, falling back to first namespace in the org. */
async function resolveDefaultNamespaceForOrg(
  sessionToken: string,
  organizationId: string,
): Promise<OrgNamespaceChoice | null> {
  try {
    const data = (await parseGraphQL(sessionToken, GET_ORG_DEFAULT_NAMESPACE, {
      orgId: organizationId,
    })) as {
      organization?: { default_namespace?: { objectId: string; name?: string } };
    };
    const defaultNs = data.organization?.default_namespace as
      | { objectId: string; name?: string }
      | undefined;
    if (defaultNs?.objectId) {
      return {
        namespaceId: defaultNs.objectId,
        namespaceName: defaultNs.name || "default",
      };
    }
  } catch (err) {
    console.warn("[PaprLogin] Default namespace lookup failed:", err);
  }

  try {
    const data = (await parseGraphQL(sessionToken, GET_ORG_NAMESPACES, {
      orgId: organizationId,
    })) as {
      namespaces?: { edges?: Array<{ node?: { objectId: string; name?: string } }> };
    };
    const first = data.namespaces?.edges?.[0]?.node as
      | { objectId: string; name?: string }
      | undefined;
    if (first?.objectId) {
      return {
        namespaceId: first.objectId,
        namespaceName: first.name || "default",
      };
    }
  } catch (err) {
    console.warn("[PaprLogin] Namespace list fallback failed:", err);
  }

  return null;
}

interface OrgNamespaceListItem {
  id: string;
  name: string;
  environmentType?: string;
}

/**
 * The user the workspace cache belongs to. Reads and writes are scoped by this,
 * so a cache written before a logout is never served to the next account.
 */
function cacheUserId(settingsStorage: SettingsStorage): string {
  return settingsStorage.getPaprProfile()?.userId ?? "";
}

async function fetchOrgNamespaces(
  sessionToken: string,
  organizationId: string,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<OrgNamespaceListItem[]> {
  const data = (await parseGraphQLWithRefresh(
    sessionToken,
    GET_ORG_NAMESPACES,
    { orgId: organizationId },
    customKeysStorage,
    settingsStorage,
  )) as {
    namespaces?: {
      edges?: Array<{
        node: {
          objectId: string;
          name: string;
          environment_type?: string;
        };
      }>;
    };
  };

  const namespaces = (data.namespaces?.edges || []).map(
    (edge: {
      node: {
        objectId: string;
        name: string;
        environment_type?: string;
      };
    }) => ({
      id: edge.node.objectId,
      name: edge.node.name,
      environmentType: edge.node.environment_type,
    }),
  );

  const nextCacheEntries = namespaces.map((ns: OrgNamespaceListItem) => ({
    id: ns.id,
    name: ns.name,
    environmentType: ns.environmentType,
  }));

  // Compare against what was cached BEFORE overwriting, so a background refresh
  // that discovers new/removed namespaces can wake the renderer up.
  const userId = cacheUserId(settingsStorage);
  const previousCacheEntries = readCachedNamespaces(userId, organizationId)?.data ?? [];
  const changed =
    namespaceListSignature(previousCacheEntries) !==
    namespaceListSignature(nextCacheEntries);

  // An empty result on top of a populated cache is almost always a partial
  // failure upstream, not a real deletion. Overwriting here made the cache
  // flip empty/populated on every pass, and each flip notified the renderer,
  // which forced another refresh — load grew while Parse was degraded.
  if (nextCacheEntries.length === 0 && previousCacheEntries.length > 0) {
    console.warn(
      `[PaprLogin] Namespace fetch for org ${organizationId} returned nothing; ` +
        `keeping ${previousCacheEntries.length} cached entries`,
    );
    return previousCacheEntries.map((entry) => ({ ...entry }));
  }

  writeCachedNamespaces(userId, organizationId, nextCacheEntries);

  if (changed) {
    console.log(
      `[PaprLogin] Namespace cache changed for org ${organizationId} ` +
        `(${previousCacheEntries.length} -> ${nextCacheEntries.length}); notifying renderer`,
    );
    notifyWorkspaceCacheUpdated();
  }

  return namespaces;
}

/**
 * Tell the renderer the workspace/namespace disk cache changed underneath it.
 *
 * Renderers (Settings + ProfileFooter) listen on `papr:workspace-cache-updated`.
 * Without this, a background refresh rewrites the cache but the UI keeps showing
 * the stale list until a manual reload, so one bad cache write sticks forever.
 */
/**
 * Minimum gap between cache-updated notifications.
 *
 * The renderer responds to this event with a full profile reload (profile +
 * plan + workspace list), and that reload itself triggers the background
 * refreshes that can emit this event. Throttling caps the cycle: even if the
 * cache keeps changing, the renderer is woken at most once per window.
 */
const WORKSPACE_CACHE_NOTIFY_INTERVAL_MS = 15_000;

let lastWorkspaceCacheNotifyAt = 0;
let pendingWorkspaceCacheNotify: NodeJS.Timeout | null = null;

function sendWorkspaceCacheUpdated(): void {
  lastWorkspaceCacheNotifyAt = Date.now();
  const win = BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    win.webContents.send("papr:workspace-cache-updated");
  }
}

function notifyWorkspaceCacheUpdated(): void {
  if (pendingWorkspaceCacheNotify) return;

  const elapsed = Date.now() - lastWorkspaceCacheNotifyAt;
  if (elapsed >= WORKSPACE_CACHE_NOTIFY_INTERVAL_MS) {
    sendWorkspaceCacheUpdated();
    return;
  }

  // Trailing edge: coalesce the burst into one notification.
  pendingWorkspaceCacheNotify = setTimeout(() => {
    pendingWorkspaceCacheNotify = null;
    sendWorkspaceCacheUpdated();
  }, WORKSPACE_CACHE_NOTIFY_INTERVAL_MS - elapsed);
  pendingWorkspaceCacheNotify.unref?.();
}

/** Stable signature for namespace cache change detection (order-insensitive). */
function namespaceListSignature(
  namespaces: Array<{ id: string; name?: string; environmentType?: string }>,
): string {
  return namespaces
    .map((ns) => `${ns.id}:${ns.name ?? ""}:${ns.environmentType ?? ""}`)
    .sort()
    .join("|");
}

/** Stable signature for workspace list change detection (order-insensitive). */
function workspaceListSignature(
  workspaces: Array<{
    workspaceId?: string;
    organizationId?: string;
    workspaceName?: string;
  }>,
): string {
  return workspaces
    .map(
      (ws) =>
        `${ws.workspaceId ?? ""}:${ws.organizationId ?? ""}:${ws.workspaceName ?? ""}`,
    )
    .sort()
    .join("|");
}

async function fetchWorkspaceOrganizations(
  sessionToken: string,
  workspaceId: string,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<Array<{ id: string; name: string }>> {
  const data = (await parseGraphQLWithRefresh(
    sessionToken,
    GET_WORKSPACE_ORGANIZATIONS,
    { workspaceId },
    customKeysStorage,
    settingsStorage,
  )) as {
    organizations?: {
      edges?: Array<{ node: { objectId: string; name?: string } }>;
    };
  };

  return (data.organizations?.edges ?? [])
    .map((edge) => ({
      id: edge.node.objectId,
      name: edge.node.name?.trim() || "",
    }))
    .filter((org) => org.id);
}

/** One picker group per organization, with that org's namespaces. */
interface WorkspaceNamespaceGroup {
  workspaceId: string;
  organizationId: string;
  organizationName: string;
  namespaces: OrgNamespaceListItem[];
}

/**
 * Orgs with a background namespace refresh already running.
 *
 * The settings picker lists every org at once, so a cache-first load fans out
 * one refresh per org. Without this guard, overlapping loads (mount + a
 * cache-updated event) would multiply that fan-out by the number of callers.
 */
const backgroundNamespaceRefreshes = new Set<string>();

/**
 * Guard for the cache-first workspace refresh.
 *
 * `papr:list-organizations` answers from disk cache and refreshes behind it.
 * Every profile reload calls it, so without this guard a burst of reloads each
 * started its own Parse fan-out (workspaces + owned orgs + developer org +
 * namespaces) against an origin that was already struggling.
 */
let backgroundWorkspaceRefreshRunning = false;

function refreshOrgNamespacesInBackground(
  sessionToken: string,
  organizationId: string,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): void {
  if (backgroundNamespaceRefreshes.has(organizationId)) return;
  backgroundNamespaceRefreshes.add(organizationId);

  // fetchOrgNamespaces rewrites the disk cache and fires
  // `papr:workspace-cache-updated` itself when the list actually changed.
  void fetchOrgNamespaces(
    sessionToken,
    organizationId,
    customKeysStorage,
    settingsStorage,
  )
    .catch((error) => {
      console.warn(
        `[PaprLogin] Background namespace refresh failed for org ${organizationId}:`,
        error,
      );
    })
    .finally(() => {
      backgroundNamespaceRefreshes.delete(organizationId);
    });
}

async function resolveNamespaceForWorkspaceSwitch(input: {
  sessionToken: string;
  organizationId: string;
  preferredNamespaceId?: string;
  customKeysStorage: CustomKeysStorage;
  settingsStorage: SettingsStorage;
}): Promise<{ namespaces: OrgNamespaceListItem[]; choice: OrgNamespaceChoice | null }> {
  const namespaces = await fetchOrgNamespaces(
    input.sessionToken,
    input.organizationId,
    input.customKeysStorage,
    input.settingsStorage,
  );

  if (input.preferredNamespaceId) {
    const preferred = namespaces.find((ns) => ns.id === input.preferredNamespaceId);
    if (preferred) {
      return {
        namespaces,
        choice: { namespaceId: preferred.id, namespaceName: preferred.name },
      };
    }
  }

  try {
    const data = (await parseGraphQL(input.sessionToken, GET_ORG_DEFAULT_NAMESPACE, {
      orgId: input.organizationId,
    })) as {
      organization?: { default_namespace?: { objectId: string; name?: string } };
    };
    const defaultNs = data.organization?.default_namespace as
      | { objectId: string; name?: string }
      | undefined;
    if (defaultNs?.objectId) {
      return {
        namespaces,
        choice: {
          namespaceId: defaultNs.objectId,
          namespaceName: defaultNs.name || "default",
        },
      };
    }
  } catch (err) {
    console.warn("[PaprLogin] Default namespace lookup failed:", err);
  }

  const first = namespaces[0];
  if (first) {
    return {
      namespaces,
      choice: { namespaceId: first.id, namespaceName: first.name },
    };
  }

  return { namespaces, choice: null };
}

/** Switch API key, profile, gateway workspace, and notify renderer. */
async function applyActiveNamespaceSwitch(input: {
  profile: PaprProfile;
  organizationId: string;
  namespaceId: string;
  namespaceName: string;
  organizationName?: string;
  customKeysStorage: CustomKeysStorage;
  settingsStorage: SettingsStorage;
  /** When false, skip renderer IPC (caller sends a combined workspace event). */
  notifyRenderer?: boolean;
}): Promise<{ apiKey: string }> {
  await input.customKeysStorage.setActiveOrganization(input.organizationId);

  const pointer = readActiveWorkspacePointer();
  const pointerMatches =
    pointer?.organizationId === input.organizationId &&
    pointer?.namespaceId === input.namespaceId;

  const workspaceId =
    input.profile.workspaceId ||
    (await getSelectedWorkspaceId(input.profile.sessionToken!, input.profile.userId!)) ||
    "";

  let apiKey: string;

  if (pointerMatches) {
    const cachedKey = await resolveActivePaprApiKey(input.customKeysStorage);
    if (
      cachedKey &&
      paprApiKeyMatchesNamespace(
        cachedKey,
        input.organizationId,
        input.namespaceId,
      )
    ) {
      apiKey = cachedKey;
    } else {
      const refreshed = await refreshActiveNamespaceApiKey({
        customKeysStorage: input.customKeysStorage,
        settingsStorage: input.settingsStorage,
        organizationId: input.organizationId,
        namespaceId: input.namespaceId,
        namespaceName: input.namespaceName,
        allowCreate: true,
      });
      if (!refreshed) {
        throw new Error("Failed to refresh namespace API key");
      }
      apiKey = refreshed;
    }
  } else {
    const resolved = await resolveOrgApiKey(
      input.profile.sessionToken!,
      input.profile.userId!,
      input.organizationId,
      input.namespaceId,
      input.namespaceName,
      workspaceId,
      {
        customKeysStorage: input.customKeysStorage,
        settingsStorage: input.settingsStorage,
      },
    );
    apiKey = resolved.apiKey;
  }

  if (
    !paprApiKeyMatchesNamespaceBound(
      apiKey,
      input.organizationId,
      input.namespaceId,
    )
  ) {
    const scope = parsePaprApiKeyScope(apiKey);
    console.error(
      `[PaprLogin] Namespace API key rejected for org=${input.organizationId} ` +
        `namespace=${input.namespaceId}` +
        (scope
          ? ` (key bound to namespace ${scope.namespaceId})`
          : " (legacy/unscoped key)"),
    );
    throw new Error(
      "Papr API key does not match the target workspace. Sign in again or refresh your namespace key.",
    );
  }

  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    win.webContents.send("papr:workspace-switch-starting", {
      organizationId: input.organizationId,
      parseOrganizationId: input.organizationId,
      namespaceId: input.namespaceId,
      namespaceName: input.namespaceName,
      organizationName:
        input.organizationName?.trim() ||
        input.profile.workspaceName?.trim() ||
        undefined,
    });
  }

  // Pointer file can match before gateway services/env do (e.g. partial switch or
  // API-key-only refresh). Always run a full gateway switch so team apps, memory,
  // and path-bound singletons reload for the target org/namespace.
  const workspaceResult = await notifyGatewayWorkspaceSwitch({
    organizationId: input.organizationId,
    namespaceId: input.namespaceId,
    namespaceName: input.namespaceName,
    paprApiKey: apiKey,
  });
  if (!workspaceResult.success) {
    throw new Error(
      workspaceResult.error ?? "Gateway workspace switch failed",
    );
  }

  await persistNamespaceApiKeys(
    input.customKeysStorage,
    input.namespaceId,
    apiKey,
  );

  input.settingsStorage.setPaprProfile({
    ...input.profile,
    organizationId: input.organizationId,
    activeNamespaceId: input.namespaceId,
    activeNamespaceName: input.namespaceName,
  });

  invalidatePlanSummaryCache();

  await syncProfileToGatewaySettings(
    input.profile.email,
    input.profile.userId!,
    input.profile.displayName,
    input.profile.profileImage,
    input.organizationId,
    input.profile.workspaceId,
    input.profile.workspaceName,
  );

  invalidateKeyCache("PAPR_API_KEY");

  if (input.notifyRenderer !== false) {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      win.webContents.send("papr:namespace-changed", {
        organizationId: input.organizationId,
        parseOrganizationId: input.organizationId,
        namespaceId: input.namespaceId,
        namespaceName: input.namespaceName,
      });
    }
  }

  return { apiKey };
}

/** Fetch + persist namespace API key without reloading gateway workspace services. */
async function refreshActiveNamespaceApiKey(input: {
  customKeysStorage: CustomKeysStorage;
  settingsStorage: SettingsStorage;
  organizationId: string;
  namespaceId: string;
  namespaceName: string;
  deferGatewayNotify?: boolean;
  /** true only when the person just signed in or switched workspace. */
  allowCreate: boolean;
}): Promise<string | null> {
  const auth = await resolvePaprAuthContext(
    input.customKeysStorage,
    input.settingsStorage,
  );
  if (!auth) {
    if (!input.allowCreate) {
      throw signInRequired(
        "Your Papr session ended. Sign in again to continue.",
      );
    }
    return null;
  }

  const { profile, sessionToken } = auth;
  await input.customKeysStorage.setActiveOrganization(input.organizationId);

  const workspaceId =
    profile.workspaceId ||
    (await getSelectedWorkspaceId(sessionToken, profile.userId!)) ||
    "";

  const resolved = await resolveOrgApiKey(
    sessionToken,
    profile.userId!,
    input.organizationId,
    input.namespaceId,
    input.namespaceName,
    workspaceId,
    {
      customKeysStorage: input.customKeysStorage,
      settingsStorage: input.settingsStorage,
    },
    { allowCreate: input.allowCreate },
  );

  await persistNamespaceApiKeys(
    input.customKeysStorage,
    input.namespaceId,
    resolved.apiKey,
  );

  input.settingsStorage.setPaprProfile({
    ...profile,
    organizationId: input.organizationId,
    activeNamespaceId: input.namespaceId,
    activeNamespaceName: input.namespaceName,
  });

  if (!input.deferGatewayNotify) {
    await notifyGatewayPaprApiKeyUpdate(resolved.apiKey);
  }
  invalidateKeyCache("PAPR_API_KEY");

  return resolved.apiKey;
}

async function resolvePaprAuthContext(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<{ profile: NonNullable<ReturnType<SettingsStorage["getPaprProfile"]>>; sessionToken: string } | null> {
  const profile = settingsStorage.getPaprProfile();
  if (!profile?.userId) {
    return null;
  }

  const sessionToken =
    profile.sessionToken?.trim() ||
    (await customKeysStorage.getKeyByName("PAPR_SESSION_TOKEN"))?.trim() ||
    "";
  if (!sessionToken) {
    return null;
  }

  return { profile, sessionToken };
}

async function persistNamespaceApiKeys(
  customKeysStorage: CustomKeysStorage,
  namespaceId: string,
  apiKey: string,
): Promise<void> {
  await customKeysStorage.addKey({
    name: paprNamespaceApiKeyName(namespaceId),
    value: apiKey,
    orgScope: "organization",
  });
  await customKeysStorage.addKey({
    name: "PAPR_API_KEY",
    value: apiKey,
    orgScope: "organization",
  });
}

/** Resolve the Papr API key for the active workspace pointer (namespace cache first). */
export async function resolveActivePaprApiKey(
  customKeysStorage: CustomKeysStorage,
): Promise<string | null> {
  const pointer = readActiveWorkspacePointer();
  if (!pointer) {
    return customKeysStorage.getKeyByName("PAPR_API_KEY");
  }

  await customKeysStorage.setActiveOrganization(pointer.organizationId);

  const namespaceSlot = paprNamespaceApiKeyName(pointer.namespaceId);
  const cachedForNamespace = await customKeysStorage.getKeyByName(namespaceSlot);
  if (cachedForNamespace?.trim()) {
    const trimmed = cachedForNamespace.trim();
    if (
      paprApiKeyMatchesNamespaceBound(
        trimmed,
        pointer.organizationId,
        pointer.namespaceId,
      )
    ) {
      return trimmed;
    }
    const scope = parsePaprApiKeyScope(trimmed);
    console.warn(
      scope
        ? `[PaprLogin] Stale key in ${namespaceSlot} — key namespace ${scope.namespaceId} != active ${pointer.namespaceId}`
        : `[PaprLogin] Stale key in ${namespaceSlot} — rejected by namespace binding`,
    );
  }

  const activeAlias = await customKeysStorage.getKeyByName("PAPR_API_KEY");
  if (
    activeAlias &&
    paprApiKeyMatchesNamespace(
      activeAlias,
      pointer.organizationId,
      pointer.namespaceId,
    )
  ) {
    return activeAlias;
  }

  return null;
}

/**
 * Resolve and store the namespace API key when org/namespace context changes.
 * Skips network + gateway work when the stored key already matches.
 */
async function syncNamespaceApiKeyIfNeeded(input: {
  profile: PaprProfile;
  organizationId: string;
  preferredNamespaceId?: string;
  customKeysStorage: CustomKeysStorage;
  settingsStorage: SettingsStorage;
  force?: boolean;
}): Promise<void> {
  const auth = await resolvePaprAuthContext(
    input.customKeysStorage,
    input.settingsStorage,
  );
  if (!auth) {
    invalidateKeyCache("PAPR_API_KEY");
    return;
  }

  const { profile, sessionToken } = auth;

  await input.customKeysStorage.setActiveOrganization(input.organizationId);

  const pointer = readActiveWorkspacePointer();
  const preferredNamespaceId =
    pointer?.organizationId === input.organizationId
      ? pointer.namespaceId
      : input.preferredNamespaceId;

  const { choice } = await resolveNamespaceForWorkspaceSwitch({
    sessionToken,
    organizationId: input.organizationId,
    preferredNamespaceId,
    customKeysStorage: input.customKeysStorage,
    settingsStorage: input.settingsStorage,
  });

  if (!choice) {
    invalidateKeyCache("PAPR_API_KEY");
    input.settingsStorage.setPaprProfile({
      ...input.settingsStorage.getPaprProfile()!,
      activeNamespaceId: undefined,
      activeNamespaceName: undefined,
    });
    return;
  }

  if (!input.force) {
    const storedKey = await resolveActivePaprApiKey(input.customKeysStorage);
    const currentProfile = input.settingsStorage.getPaprProfile();
    const pointerMatches =
      pointer?.organizationId === input.organizationId &&
      pointer?.namespaceId === choice.namespaceId;
    if (
      storedKey &&
      paprApiKeyMatchesNamespace(
        storedKey,
        input.organizationId,
        choice.namespaceId,
      ) &&
      currentProfile?.activeNamespaceId === choice.namespaceId &&
      currentProfile.organizationId === input.organizationId &&
      pointerMatches
    ) {
      return;
    }
  }

  await applyActiveNamespaceSwitch({
    profile: { ...profile, organizationId: input.organizationId },
    organizationId: input.organizationId,
    namespaceId: choice.namespaceId,
    namespaceName: choice.namespaceName,
    customKeysStorage: input.customKeysStorage,
    settingsStorage: input.settingsStorage,
  });
}

let ensureActiveNamespaceApiKeyInFlight: Promise<string | null> | null = null;

export interface EnsureActiveNamespaceApiKeyOptions {
  /** Re-fetch from Parse even when the vault key already matches the active namespace. */
  refreshFromParse?: boolean;
  /** Skip POST to gateway (use when gateway is not listening yet). */
  deferGatewayNotify?: boolean;
}

/** Ensure startup uses the API key for the active workspace pointer (not just profile). */
export async function ensureActiveNamespaceApiKey(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
  options?: EnsureActiveNamespaceApiKeyOptions,
): Promise<string | null> {
  if (ensureActiveNamespaceApiKeyInFlight) {
    return ensureActiveNamespaceApiKeyInFlight;
  }

  ensureActiveNamespaceApiKeyInFlight = ensureActiveNamespaceApiKeyInternal(
    customKeysStorage,
    settingsStorage,
    options,
  ).finally(() => {
    ensureActiveNamespaceApiKeyInFlight = null;
  });

  return ensureActiveNamespaceApiKeyInFlight;
}

async function ensureActiveNamespaceApiKeyInternal(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
  options?: EnsureActiveNamespaceApiKeyOptions,
): Promise<string | null> {
  const auth = await resolvePaprAuthContext(customKeysStorage, settingsStorage);
  if (!auth) {
    return null;
  }

  const { profile } = auth;

  const pointer = readActiveWorkspacePointer();
  // Profile is the user's explicit selection; pointer is the on-disk workspace root.
  const organizationId =
    profile.organizationId?.trim() ??
    pointer?.organizationId ??
    undefined;
  const namespaceId =
    profile.activeNamespaceId?.trim() ??
    pointer?.namespaceId ??
    undefined;
  if (!organizationId || !namespaceId) {
    return null;
  }

  const namespaceName =
    profile.activeNamespaceName?.trim() ??
    pointer?.namespaceName ??
    namespaceId;

  await customKeysStorage.setActiveOrganization(organizationId);

  const storedKey = await resolveActivePaprApiKey(customKeysStorage);
  const vaultMatchesActive =
    !!storedKey &&
    paprApiKeyMatchesNamespaceBound(storedKey, organizationId, namespaceId);

  if (vaultMatchesActive && !options?.refreshFromParse) {
    if (!options?.deferGatewayNotify) {
      await notifyGatewayPaprApiKeyUpdate(storedKey);
    }
    invalidateKeyCache("PAPR_API_KEY");
    return storedKey;
  }

  if (vaultMatchesActive && options?.refreshFromParse) {
    console.log(
      `[PaprLogin] Refreshing PAPR_API_KEY from Parse for active workspace (${organizationId}/${namespaceId})…`,
    );
  } else if (storedKey) {
    console.log(
      `[PaprLogin] PAPR_API_KEY namespace mismatch for active workspace (${organizationId}/${namespaceId}) — refreshing…`,
    );
  } else {
    console.log(
      `[PaprLogin] PAPR_API_KEY missing for active workspace (${namespaceId}) — refreshing…`,
    );
  }

  try {
    return await refreshActiveNamespaceApiKey({
      customKeysStorage,
      settingsStorage,
      organizationId,
      namespaceId,
      namespaceName,
      deferGatewayNotify: options?.deferGatewayNotify,
      allowCreate: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[PaprLogin] Failed to refresh PAPR_API_KEY for workspace (${organizationId}/${namespaceId}):`,
      message,
    );
    throw error;
  }
}

export interface EnsureActiveWorkspaceReconciledResult {
  reconciled: boolean;
  pointer?: ActiveWorkspacePointer;
}

/**
 * Align ~/Papr/.active-workspace.json with the Papr profile before gateway spawn.
 * Profile holds the user's selected org/namespace; the pointer selects PAPR_HOME.
 */
export async function ensureActiveWorkspaceReconciled(
  settingsStorage: SettingsStorage,
): Promise<EnsureActiveWorkspaceReconciledResult> {
  const profile = settingsStorage.getPaprProfile();
  const profileOrg = profile?.organizationId?.trim();
  const profileNs = profile?.activeNamespaceId?.trim();
  if (!profileOrg || !profileNs) {
    return { reconciled: false };
  }

  const pointer = readActiveWorkspacePointer();
  if (
    isWorkspacePointerAlignedWithProfile(
      { organizationId: profileOrg, activeNamespaceId: profileNs },
      pointer,
    )
  ) {
    return { reconciled: false, pointer: pointer ?? undefined };
  }

  console.log(
    `[PaprLogin] Workspace pointer out of sync with profile — reconciling to ${profileOrg}/${profileNs}` +
      (pointer
        ? ` (was ${pointer.organizationId}/${pointer.namespaceId})`
        : " (no pointer)"),
  );

  const result = await activatePaprWorkspaceLocally({
    organizationId: profileOrg,
    namespaceId: profileNs,
    organizationName: profile?.workspaceName?.trim() || profileOrg,
    namespaceName: profile?.activeNamespaceName?.trim() || profileNs,
  });

  if (!result.success || !result.pointer) {
    console.warn(
      "[PaprLogin] Workspace reconciliation failed:",
      result.error ?? "unknown error",
    );
    return { reconciled: false };
  }

  return { reconciled: true, pointer: result.pointer };
}

async function createApiKey(
  sessionToken: string,
  userId: string,
  orgId: string,
  nsId: string,
  workspaceId: string,
): Promise<string> {
  const apiKeyValue = generateApiKey(orgId, nsId);
  const roleName = memberRoleName(workspaceId);

  const keyData = (await parseGraphQL(sessionToken, CREATE_API_KEY, {
    key: apiKeyValue,
    name: `Development API Key - ${new Date().toISOString().split("T")[0]}`,
    organizationId: orgId,
    namespaceId: nsId,
    namespaceIdString: nsId,
    environment: "development",
    permissions: ["read", "write", "delete"],
    isActive: true,
    userId,
    workspaceId: roleName,
  })) as { createAPIKey: { aPIKey: { key: string } } };

  const createdKey = keyData.createAPIKey.aPIKey.key;
  console.log(`[PaprLogin] Created API key for namespace ${nsId}`);
  return createdKey;
}

// ─── Get workspace ID from user's profile ──────────────────────

const GET_USER_WORKSPACE = `
  query GetUserWorkspace($userId: ID!) {
    user(id: $userId) {
      isSelectedWorkspaceFollower {
        workspace {
          objectId
          workspace_name
          organization {
            objectId
            name
          }
        }
      }
    }
  }
`;

interface SelectedWorkspaceInfo {
  workspaceId?: string;
  workspaceName?: string;
  organizationId?: string;
  organizationName?: string;
}

async function getSelectedWorkspaceInfo(
  sessionToken: string,
  userId: string,
): Promise<SelectedWorkspaceInfo> {
  const userData = (await parseGraphQL(sessionToken, GET_USER_WORKSPACE, { userId })) as {
    user?: {
      isSelectedWorkspaceFollower?: {
        workspace?: {
          objectId?: string;
          workspace_name?: string;
          organization?: { objectId?: string; name?: string };
        };
      };
    };
  };
  const workspace = userData.user?.isSelectedWorkspaceFollower?.workspace;

  return {
    workspaceId: workspace?.objectId,
    workspaceName: workspace?.workspace_name,
    organizationId: workspace?.organization?.objectId,
    organizationName: workspace?.organization?.name,
  };
}

/**
 * Workspace id for team list/invite — same source as dashboard Settings → People:
 * a workspace the user is a member of, not organization.workspace from namespace GraphQL
 * (that pointer can name a row invite API cannot load → "Workspace not found").
 */
async function resolveElectronTeamWorkspaceId(
  profile: PaprProfile,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<{ workspaceId: string; workspaceName?: string }> {
  if (!profile.sessionToken || !profile.userId) {
    throw new Error("Not logged in");
  }

  const orgId = profile.organizationId?.trim();
  const namespaceId =
    readActiveWorkspacePointer()?.namespaceId?.trim() ??
    profile.activeNamespaceId?.trim();

  let workspaces: UserWorkspaceOption[] = [];
  try {
    workspaces = await fetchUserWorkspacesWithRefresh(
      profile,
      customKeysStorage,
      settingsStorage,
    );
  } catch (error) {
    console.warn("[PaprLogin] Could not load workspace memberships for team ops:", error);
  }

  const pickFromMembership = (): UserWorkspaceOption | undefined => {
    if (workspaces.length === 0) {
      return undefined;
    }

    const remap = (workspaceId: string): string =>
      resolveAuthoritativeWorkspaceId(workspaces.map(toCachedWorkspace), workspaceId);

    if (profile.workspaceId) {
      const authoritative = remap(profile.workspaceId);
      const byProfile = workspaces.find((row) => row.workspaceId === authoritative);
      if (byProfile) {
        return byProfile;
      }
    }

    if (orgId) {
      const inOrg = workspaces.filter((row) => row.organizationId === orgId);
      if (namespaceId) {
        const byNamespace = inOrg.find((row) => row.defaultNamespaceId === namespaceId);
        if (byNamespace) {
          return byNamespace;
        }
      }
      const selectedInOrg = inOrg.find((row) => row.isSelected);
      if (selectedInOrg) {
        return selectedInOrg;
      }
      if (inOrg.length === 1) {
        return inOrg[0];
      }
    }

    const selected = workspaces.find((row) => row.isSelected);
    if (selected) {
      return selected;
    }

    return workspaces[0];
  };

  const active = pickFromMembership();
  if (active) {
    console.log(
      `[PaprLogin] Team workspace from membership: ${active.workspaceId} (${active.workspaceName})`,
    );
    return { workspaceId: active.workspaceId, workspaceName: active.workspaceName };
  }

  const sessionToken = profile.sessionToken;
  const selected = await getSelectedWorkspaceInfo(sessionToken, profile.userId);
  if (selected.workspaceId) {
    console.warn(
      `[PaprLogin] Team workspace fell back to Parse selected follower: ${selected.workspaceId}`,
    );
    return {
      workspaceId: selected.workspaceId,
      workspaceName: selected.workspaceName,
    };
  }

  throw new Error("No workspace found for your Papr account");
}

function syncTeamWorkspaceToProfile(
  profile: PaprProfile,
  workspaceId: string,
  workspaceName: string | undefined,
  settingsStorage: SettingsStorage,
): void {
  if (workspaceId !== profile.workspaceId || workspaceName !== profile.workspaceName) {
    settingsStorage.setPaprProfile({
      ...profile,
      workspaceId,
      workspaceName,
    });
  }
}

// ─── IPC Handlers ──────────────────────────────────────────────

async function finalizeLoginWithProvisioning(
  auth: {
    parseSessionToken: string;
    refreshToken?: string;
    objectId: string;
    email: string;
    displayName: string;
    profileImage?: string;
    workspaceInfo: SelectedWorkspaceInfo;
    completedMode: PaprAuthMode;
    completedSource: PaprLoginSource;
  },
  names: ProvisioningNameDefaults,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<{
  success: true;
  email: string;
  name: string;
  userId: string;
}> {
  const {
    parseSessionToken,
    refreshToken,
    objectId,
    email,
    displayName,
    profileImage,
    workspaceInfo,
    completedMode,
    completedSource,
  } = auth;

  // One provisioning run per user at a time: a quick retry (second click, second
  // callback) used to race the first and create a second org on the same workspace.
  const provision = await coalesce(`papr-provision:${objectId}`, () =>
    provisionOrGetApiKey(
      parseSessionToken,
      objectId,
      email || "user",
      workspaceInfo.workspaceId,
      names,
    ),
  );
  trackLoginStep("api_key_provisioned", {
    organization_id: provision.organizationId,
    namespace_id: provision.namespaceId,
  });

  const developerOrgId = await fetchUserDeveloperOrganizationId(parseSessionToken, objectId);

  let namespaceOrganizationId: string | undefined;
  if (workspaceInfo.workspaceId) {
    const resolved = await resolveNamespaceOrganizationForWorkspace(
      parseSessionToken,
      objectId,
      workspaceInfo.workspaceId,
    );
    namespaceOrganizationId = resolved?.organizationId;
  }

  const activeOrganizationId = resolveLoginOrganizationId({
    namespaceOrganizationId,
    provisionOrganizationId: provision.organizationId,
    developerOrganizationId: developerOrgId,
  });
  if (!activeOrganizationId) {
    throw new Error("Could not resolve organization for Papr login");
  }

  let activeNamespaceId = provision.namespaceId;
  let activeNamespaceName = provision.namespaceName;
  if (activeOrganizationId !== provision.organizationId) {
    const workspaceNs = await resolveDefaultNamespaceForOrg(
      parseSessionToken,
      activeOrganizationId,
    );
    if (workspaceNs) {
      const workspaceKey = await resolveOrgApiKey(
        parseSessionToken,
        objectId,
        activeOrganizationId,
        workspaceNs.namespaceId,
        workspaceNs.namespaceName,
        workspaceInfo.workspaceId ?? "",
      );
      activeNamespaceId = workspaceKey.namespaceId;
      activeNamespaceName = workspaceKey.namespaceName;
      await customKeysStorage.addKey({
        name: "PAPR_API_KEY",
        value: workspaceKey.apiKey,
      });
    }
  }

  await customKeysStorage.setActiveOrganization(activeOrganizationId);

  if (activeOrganizationId === provision.organizationId) {
    await customKeysStorage.addKey({
      name: "PAPR_API_KEY",
      value: provision.apiKey,
    });
  }

  await customKeysStorage.addKey({
    name: "PAPR_SESSION_TOKEN",
    value: parseSessionToken,
  });

  if (refreshToken) {
    await customKeysStorage.addKey({
      name: "PAPR_REFRESH_TOKEN",
      value: refreshToken,
    });
  }

  settingsStorage.setPaprProfile({
    userId: objectId,
    email: email || "",
    displayName: displayName || "",
    profileImage,
    authenticatedAt: new Date().toISOString(),
    sessionToken: parseSessionToken,
    organizationId: activeOrganizationId,
    activeNamespaceId,
    activeNamespaceName,
    workspaceId: workspaceInfo.workspaceId,
    workspaceName: workspaceInfo.workspaceName,
  });

  let resolvedDisplayName = displayName || "";
  let resolvedProfileImage = profileImage;
  try {
    const { fetchParseUserProfile } = await import("./paprProfileSync.js");
    const cloudProfile = await fetchParseUserProfile(parseSessionToken, objectId);
    resolvedDisplayName =
      cloudProfile.displayName || cloudProfile.fullname || resolvedDisplayName;
    resolvedProfileImage =
      cloudProfile.profileImageUrl?.trim() || resolvedProfileImage;
    settingsStorage.setPaprProfile({
      userId: objectId,
      email: cloudProfile.email || email || "",
      displayName: resolvedDisplayName,
      profileImage: resolvedProfileImage,
      authenticatedAt: new Date().toISOString(),
      sessionToken: parseSessionToken,
      organizationId: activeOrganizationId,
      activeNamespaceId,
      activeNamespaceName,
      workspaceId: workspaceInfo.workspaceId,
      workspaceName: workspaceInfo.workspaceName,
    });
    console.log(
      `[PaprLogin] Parse profile synced${resolvedProfileImage ? " (photo from cloud)" : ""}`,
    );
  } catch (error) {
    console.warn("[PaprLogin] Could not fetch Parse profile after login:", error);
  }

  trackLoginStep("credentials_stored", { organization_id: activeOrganizationId });

  const loginApiKey =
    activeOrganizationId === provision.organizationId
      ? provision.apiKey
      : (await resolveActivePaprApiKey(customKeysStorage)) ?? provision.apiKey;

  const workspaceResult = await notifyGatewayWorkspaceSwitch({
    organizationId: activeOrganizationId,
    namespaceId: activeNamespaceId,
    namespaceName: activeNamespaceName,
    paprApiKey: loginApiKey,
  });
  trackLoginStep("gateway_switch_attempted", {
    gateway_switch_success: workspaceResult.success,
  });
  if (!workspaceResult.success) {
    console.warn(
      "[PaprLogin] Gateway workspace switch failed (login still succeeded):",
      workspaceResult.error,
    );
    trackLoginStep("gateway_switch_failed", { error: workspaceResult.error });
  }
  invalidateKeyCache("PAPR_API_KEY");

  await syncProfileToGatewaySettings(
    email || "",
    objectId,
    resolvedDisplayName,
    resolvedProfileImage,
    activeNamespaceName,
    workspaceInfo.workspaceId,
    workspaceInfo.workspaceName,
  );
  trackLoginStep("profile_synced");

  // Credits orgs have no legacy Developer subscription (Local is free; paid plans go
  // through credits checkout), so don't create one at sign-in.
  if (
    workspaceInfo.workspaceId &&
    activeOrganizationId &&
    !(await isCreditsBillingOrg(parseSessionToken))
  ) {
    await ensureDeveloperStripeSubscription({
      sessionToken: parseSessionToken,
      workspaceId: workspaceInfo.workspaceId,
      organizationId: activeOrganizationId,
    });
    trackLoginStep("developer_subscription_ensured", {
      organization_id: activeOrganizationId,
      workspace_id: workspaceInfo.workspaceId,
    });
  }

  console.log("[PaprLogin] Login complete. API key stored as PAPR_API_KEY.");
  trackLoginCompleted(completedMode, completedSource);

  notifyLoginSuccess({
    email: email || "",
    name: resolvedDisplayName,
    userId: objectId,
  });
  landPendingOpenIntent(parseSessionToken);
  trackLoginStep("login_success_notified", { user_id: objectId });

  return {
    success: true,
    email: email || "",
    name: resolvedDisplayName,
    userId: objectId,
  };
}

/**
 * Everything after we hold a Parse session for a user: workspace lookup, provisioning
 * plan, manual-setup handoff or finalize. Shared by the Auth0 callback and the Claude
 * handoff link so both sign-ins behave identically.
 */
async function continueLoginWithSession(
  auth: {
    parseSessionToken: string;
    refreshToken?: string;
    objectId: string;
    email: string;
    displayName: string;
    profileImage?: string;
    completedMode: PaprAuthMode;
    completedSource: PaprLoginSource;
  },
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<{ success: true; email: string; name: string; userId: string }> {
  let workspaceInfo: SelectedWorkspaceInfo = {};
  try {
    workspaceInfo = await getSelectedWorkspaceInfo(auth.parseSessionToken, auth.objectId);
  } catch (e) {
    console.warn("[PaprLogin] Could not fetch workspace info:", e);
  }

  const { plan, defaults } = await assessProvisioningNeeds(
    auth.parseSessionToken,
    auth.objectId,
    auth.email || "user",
    auth.displayName,
    workspaceInfo,
  );

  // Parse could not verify org state — do not auto-provision (would risk
  // repointing a shared workspace). Manual org setup re-runs lookups on submit.
  if (isProvisioningDeferred(plan)) {
    console.warn(
      `[PaprLogin] Provisioning deferred for ${auth.objectId}: ` +
        "organization state could not be verified — opening manual setup.",
    );
    pendingOrgSetup = {
      parseSessionToken: auth.parseSessionToken,
      refreshToken: auth.refreshToken,
      objectId: auth.objectId,
      email: auth.email,
      displayName: auth.displayName,
      profileImage: auth.profileImage,
      workspaceInfo,
      needsOrg: true,
      needsNamespace: true,
      defaults,
      completedMode: auth.completedMode,
      completedSource: auth.completedSource,
    };
    trackLoginStep("provisioning_deferred_manual_setup", {
      workspace_id: workspaceInfo.workspaceId ?? null,
    });
    notifySetupRequired({
      orgName: defaults.orgName,
      namespaceName: defaults.namespaceName,
      needsOrg: true,
      needsNamespace: true,
    });
    return {
      success: true,
      email: auth.email,
      name: auth.displayName,
      userId: auth.objectId,
    };
  }

  if (isProvisioningSetupRequired(plan)) {
    pendingOrgSetup = {
      parseSessionToken: auth.parseSessionToken,
      refreshToken: auth.refreshToken,
      objectId: auth.objectId,
      email: auth.email,
      displayName: auth.displayName,
      profileImage: auth.profileImage,
      workspaceInfo,
      needsOrg: plan.needsOrg,
      needsNamespace: plan.needsNamespace,
      defaults,
      completedMode: auth.completedMode,
      completedSource: auth.completedSource,
    };
    trackLoginStep("org_setup_required", {
      needs_org: plan.needsOrg,
      needs_namespace: plan.needsNamespace,
    });
    notifySetupRequired({
      orgName: defaults.orgName,
      namespaceName: defaults.namespaceName,
      needsOrg: plan.needsOrg,
      needsNamespace: plan.needsNamespace,
    });
    return {
      success: true,
      email: auth.email,
      name: auth.displayName,
      userId: auth.objectId,
    };
  }

  return await finalizeLoginWithProvisioning(
    {
      parseSessionToken: auth.parseSessionToken,
      refreshToken: auth.refreshToken,
      objectId: auth.objectId,
      email: auth.email,
      displayName: auth.displayName,
      profileImage: auth.profileImage,
      workspaceInfo,
      completedMode: auth.completedMode,
      completedSource: auth.completedSource,
    },
    defaults,
    customKeysStorage,
    settingsStorage,
  );
}

async function completePaprAuthCallback(
  code: string | null,
  state: string | null,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<{
  success: true;
  email: string;
  name: string;
  userId: string;
}> {
  if (loginCompletionInFlight) {
    const profile = settingsStorage.getPaprProfile();
    return {
      success: true,
      email: profile?.email ?? "",
      name: profile?.displayName ?? "",
      userId: profile?.userId ?? "",
    };
  }
  loginCompletionInFlight = true;
  // Keep answering repeat hits (reload, second tab) instead of refusing them.
  settlePaprAuthCallbackServer();

  try {
  trackLoginStep("callback_received", {
    has_code: Boolean(code),
    has_state: Boolean(state),
  });

  await hydratePkceForCallback(state);

  const completedMode = loginState.mode;
  const completedSource = loginState.source;

  if (!code) throw new Error("No authorization code received");
  if (!state || state !== loginState.pendingState) {
    throw new Error("Invalid state parameter — possible CSRF attack");
  }
  if (!loginState.codeVerifier) {
    throw new Error("No code verifier found — login flow may have expired. Please try again.");
  }

  trackLoginStep("pkce_validated");

  const redirectUri = loginState.redirectUri ?? AUTH0_REDIRECT_URI;
  console.log("[PaprLogin] Exchanging authorization code for tokens...");
  const tokens = await exchangeCodeForTokens(
    code,
    loginState.codeVerifier,
    redirectUri,
  );
  trackLoginStep("token_exchanged");

  clearInMemoryPkceState();
  await clearPersistedPkceState();

  if (!tokens.id_token) {
    throw new Error("No ID token received from Auth0");
  }

  const claims = decodeIdToken(tokens.id_token);
  const parseSessionToken = claims["https://papr.scope.com/sessionToken"];
  const objectId = claims["https://papr.scope.com/objectId"];
  const displayName =
    claims["https://papr.scope.com/displayName"] || claims.nickname || claims.name;
  const email = claims.email;
  const profileImage =
    typeof claims.picture === "string" ? claims.picture : undefined;

  let finalSessionToken = parseSessionToken;
  let finalObjectId = objectId;

  if (!finalSessionToken || !finalObjectId) {
    console.log("[PaprLogin] Claims missing on first token — likely a new signup. Retrying after delay...");

    if (!tokens.refresh_token) {
      throw new Error(
        "Account setup is still in progress. Please wait a few seconds, then click 'Sign in' to try again.",
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 4000));

    console.log("[PaprLogin] Refreshing token to get updated claims...");
    const refreshResponse = await fetch(`https://${AUTH0_DOMAIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: AUTH0_CLIENT_ID,
        refresh_token: tokens.refresh_token,
      }),
    });

    if (refreshResponse.ok) {
      const refreshedTokens = (await refreshResponse.json()) as {
        id_token?: string;
        refresh_token?: string;
      };

      if (refreshedTokens.id_token) {
        const refreshedClaims = decodeIdToken(refreshedTokens.id_token);
        finalSessionToken = refreshedClaims["https://papr.scope.com/sessionToken"];
        finalObjectId = refreshedClaims["https://papr.scope.com/objectId"];

        if (refreshedTokens.refresh_token) {
          tokens.refresh_token = refreshedTokens.refresh_token;
        }
      }
    }

    if (!finalSessionToken || !finalObjectId) {
      throw new Error(
        "Account setup is still in progress. Please wait a moment and click 'Sign in' to try again.",
      );
    }

    console.log("[PaprLogin] Claims obtained after refresh retry");
  }

  console.log(`[PaprLogin] Authenticated user: ${email} (${finalObjectId})`);
  trackLoginStep("user_claims_decoded", { user_id: finalObjectId });

  return await continueLoginWithSession(
    {
      parseSessionToken: finalSessionToken,
      refreshToken: tokens.refresh_token,
      objectId: finalObjectId,
      email: email || "",
      displayName: displayName || "",
      profileImage,
      completedMode: completedMode ?? "login",
      completedSource: completedSource ?? "unknown",
    },
    customKeysStorage,
    settingsStorage,
  );
  } finally {
    loginCompletionInFlight = false;
  }
}

export function initializePaprLoginIPC(
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
  options?: {
    trackLoginEvent?: LoginTelemetryTracker;
    /** Main window, created or shown if needed. Hand-offs land here, never in a preview window. */
    getMainWindow?: () => Promise<BrowserWindow | null> | BrowserWindow | null;
    /** Raise the "Sign in to Papr again" notice (main throttles repeats). */
    onSignInRequired?: () => void;
  },
) {
  trackLoginEvent = options?.trackLoginEvent;
  signInRequiredListener = options?.onSignInRequired;
  mainWindowProvider = options?.getMainWindow;
  void restorePkceFromDisk().then(() =>
    rearmPendingLoopbackLogin(customKeysStorage, settingsStorage),
  );
  registerPaprWorkspaceHandlers();
  // Check if user is already logged in
  ipcMain.handle("papr:check-login-status", async () => {
    try {
      const apiKey = await customKeysStorage.getKeyByName("PAPR_API_KEY");
      const hasApiKey = apiKey !== null;
      const profile = settingsStorage.getPaprProfile();

      return {
        success: true,
        isLoggedIn: hasApiKey,
        email: profile?.email || null,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  ipcMain.handle(
    "papr:complete-org-setup",
    async (_event, input: { orgName?: string; namespaceName?: string }) => {
      const pending = pendingOrgSetup;
      if (!pending) {
        return {
          success: false,
          error: "No workspace setup is pending. Sign in again to continue.",
        };
      }

      pendingOrgSetup = null;
      loginCompletionInFlight = true;
      const setupStartedAt = Date.now();

      trackLoginStep("org_setup_provisioning_started", {
        needs_org: pending.needsOrg,
        needs_namespace: pending.needsNamespace,
        source: pending.completedSource,
        mode: pending.completedMode,
      });

      try {
        const orgName = sanitizeProvisioningName(
          input.orgName ?? "",
          pending.defaults.orgName,
        );
        const namespaceName = sanitizeProvisioningName(
          input.namespaceName ?? "",
          pending.defaults.namespaceName,
        );

        const result = await finalizeLoginWithProvisioning(
          {
            parseSessionToken: pending.parseSessionToken,
            refreshToken: pending.refreshToken,
            objectId: pending.objectId,
            email: pending.email,
            displayName: pending.displayName,
            profileImage: pending.profileImage,
            workspaceInfo: pending.workspaceInfo,
            completedMode: pending.completedMode,
            completedSource: pending.completedSource,
          },
          { orgName, namespaceName },
          customKeysStorage,
          settingsStorage,
        );

        trackLoginStep("org_setup_completed", {
          needs_org: pending.needsOrg,
          needs_namespace: pending.needsNamespace,
          source: pending.completedSource,
          mode: pending.completedMode,
          duration_ms: Date.now() - setupStartedAt,
          organization_id: settingsStorage.getPaprProfile()?.organizationId,
        });

        return result;
      } catch (error) {
        pendingOrgSetup = pending;
        const message = error instanceof Error ? error.message : "Setup failed";
        trackLoginStep("org_setup_failed", {
          needs_org: pending.needsOrg,
          needs_namespace: pending.needsNamespace,
          source: pending.completedSource,
          mode: pending.completedMode,
          stage: "provisioning",
          error: message,
          duration_ms: Date.now() - setupStartedAt,
        });
        notifyLoginError(undefined, message);
        return { success: false, error: message };
      } finally {
        loginCompletionInFlight = false;
      }
    },
  );

  // Return stored Papr profile for Settings UI and telemetry (no session token)
  ipcMain.handle("papr:get-profile", async () => {
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile) {
        return { success: true, profile: undefined };
      }

      const { sessionToken: _sessionToken, ...safeProfile } = profile;
      return {
        success: true,
        profile: {
          ...safeProfile,
          workspaceId: profile.workspaceId,
          workspaceName: profile.workspaceName,
          organizationId: profile.organizationId,
          activeNamespaceId: profile.activeNamespaceId,
          activeNamespaceName: profile.activeNamespaceName,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  /**
   * Read server-side onboarding progress. The renderer treats this as
   * authoritative over localStorage, so the gate survives a cleared cache or a
   * new machine. Returns undefined (not an error) when signed out or offline —
   * callers fall back to local state rather than trapping the user.
   */
  ipcMain.handle("papr:get-onboarding-state", async () => {
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken || !profile.userId) {
        return { success: true, state: undefined };
      }

      const { fetchOnboardingState } = await import("./paprOnboardingSync.js");
      const state = await fetchOnboardingState(
        profile.sessionToken,
        profile.userId,
      );
      return { success: true, state };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  /** Record a checkpoint or completion. Never blocks the UI — failures are soft. */
  ipcMain.handle(
    "papr:set-onboarding-state",
    async (
      _event,
      update: { step?: string; completed?: boolean; marketingOptIn?: boolean },
    ) => {
      try {
        const profile = settingsStorage.getPaprProfile();
        if (!profile?.sessionToken || !profile.userId) {
          return { success: true };
        }

        const { saveOnboardingState, saveMarketingConsent } = await import(
          "./paprOnboardingSync.js"
        );
        const { marketingOptIn, ...progress } = update;
        await saveOnboardingState(profile.sessionToken, profile.userId, progress);
        // Isolated: a consent write failure must not fail the progress write.
        if (marketingOptIn === true) {
          await saveMarketingConsent(profile.sessionToken, profile.userId, true).catch(
            (err) => console.warn("[onboarding] marketing consent not saved:", err?.message),
          );
        }
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  ipcMain.handle("papr:refresh-profile", async () => {
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken || !profile.userId) {
        return { success: true, profile: undefined };
      }

      const { fetchParseUserProfile } = await import("./paprProfileSync.js");
      const cloudProfile = await fetchParseUserProfile(
        profile.sessionToken,
        profile.userId,
      );

      settingsStorage.setPaprProfile({
        ...profile,
        email: cloudProfile.email || profile.email,
        displayName:
          cloudProfile.displayName || cloudProfile.fullname || profile.displayName,
        profileImage: cloudProfile.profileImageUrl || profile.profileImage,
      });

      const updated = settingsStorage.getPaprProfile();
      if (!updated) {
        return { success: true, profile: undefined };
      }

      const { sessionToken: _sessionToken, ...safeProfile } = updated;
      return { success: true, profile: safeProfile };
    } catch (error) {
      console.warn("[PaprLogin] Failed to refresh profile from Parse:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  ipcMain.handle(
    "papr:sync-profile",
    async (
      _event,
      input: { name?: string; email?: string; imageUrl?: string },
    ) => {
      try {
        const profile = settingsStorage.getPaprProfile();
        if (!profile?.sessionToken || !profile.userId) {
          return {
            success: false,
            error: "Not logged in to Papr",
          };
        }

        const { syncProfileToParse } = await import("./paprProfileSync.js");
        const syncResult = await syncProfileToParse({
          sessionToken: profile.sessionToken,
          userId: profile.userId,
          name: input.name,
          email: input.email,
          imageUrl: input.imageUrl,
        });

        const nextProfileImage =
          syncResult.profileImageUrl || profile.profileImage;
        settingsStorage.setPaprProfile({
          ...profile,
          displayName: input.name?.trim() || profile.displayName,
          profileImage: nextProfileImage,
        });

        if (syncResult.syncedImageUrl) {
          await syncProfileToGatewaySettings(
            input.email?.trim() || profile.email,
            profile.userId,
            input.name?.trim() || profile.displayName,
            syncResult.syncedImageUrl,
            profile.activeNamespaceName,
            profile.workspaceId,
            profile.workspaceName,
          );
        }

        return {
          success: true,
          profileImageUrl: nextProfileImage,
          syncedImageUrl: syncResult.syncedImageUrl,
        };
      } catch (error) {
        console.warn("[PaprLogin] Failed to sync profile to Parse:", error);
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Start PKCE login flow (mode: signup shows Auth0 registration, login shows sign-in)
  ipcMain.handle(
    "papr:start-login",
    async (_event, mode?: PaprAuthMode, source?: PaprLoginSource) => {
    try {
      const authMode: PaprAuthMode = mode === "signup" ? "signup" : "login";
      const loginSource: PaprLoginSource =
        source === "auth_wall" || source === "settings" ? source : "unknown";
      const codeVerifier = generateCodeVerifier();
      const codeChallenge = generateCodeChallenge(codeVerifier);
      const state = generateState();

      loginState.pendingState = state;
      loginState.codeVerifier = codeVerifier;
      loginState.mode = authMode;
      loginState.source = loginSource;

      let redirectUri = AUTH0_REDIRECT_URI;
      const useDeepLinkOnly = process.env.PAPR_AUTH_USE_DEEPLINK === "true";

      if (!useDeepLinkOnly) {
        try {
          redirectUri = await armLoopbackCallback(customKeysStorage, settingsStorage, {
            expectedState: state,
          });
          console.log("[PaprLogin] Using localhost callback:", redirectUri);
        } catch (callbackServerError) {
          stopPaprAuthCallbackServer();
          console.warn(
            "[PaprLogin] Localhost callback unavailable, falling back to deep link:",
            callbackServerError,
          );
          redirectUri = AUTH0_REDIRECT_URI;
        }
      }

      // Persist the redirect too: if Papr restarts mid-sign-in it listens again on it.
      await persistPkceState({
        pendingState: state,
        codeVerifier,
        mode: authMode,
        source: loginSource,
        redirectUri,
        createdAt: new Date().toISOString(),
      });

      loginState.redirectUri = redirectUri;

      const authUrl = buildAuth0AuthorizeUrl({
        state,
        codeChallenge,
        mode: authMode,
        redirectUri,
      });

      console.log(`[PaprLogin] Starting Auth0 flow (mode=${authMode}, source=${loginSource})`);
      loginBrowserOpenedAt = Date.now();
      trackLoginStarted(authMode, loginSource);
      await shell.openExternal(authUrl.toString());
      trackLoginStep("browser_opened", { mode: authMode, source: loginSource });

      return { success: true };
    } catch (error) {
      stopPaprAuthCallbackServer();
      clearInMemoryPkceState();
      await clearPersistedPkceState();
      const message = error instanceof Error ? error.message : "Failed to start login";
      trackLoginFailed(message, {
        mode: mode === "signup" ? "signup" : "login",
        source:
          source === "auth_wall" || source === "settings" ? source : "unknown",
        stage: "start",
      });
      return {
        success: false,
        error: message,
      };
    }
  },
  );

  // Handle the deep link callback
  ipcMain.handle("papr:handle-callback", async (_event, callbackUrl: string) => {
    try {
      const url = new URL(callbackUrl);
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");

      if (error) {
        throw new Error(
          formatAuth0CallbackError(error, url.searchParams.get("error_description")),
        );
      }

      return await completePaprAuthCallback(
        code,
        state,
        customKeysStorage,
        settingsStorage,
      );
    } catch (error) {
      console.error("[PaprLogin] Login failed:", error);

      const message = error instanceof Error ? error.message : "Login failed";
      notifyLoginError(BrowserWindow.getAllWindows()[0], message);
      clearInMemoryPkceState();
      await clearPersistedPkceState();

      return {
        success: false,
        error: message,
      };
    }
  });

  // Logout — clear stored keys + OAuth tokens, open Auth0 logout
  ipcMain.handle("papr:logout", async () => {
    try {
      stopPaprAuthCallbackServer();
      // End the Parse session on the server first, so a copied token stops
      // working too. Best effort: sign-out still completes if this fails.
      await endParseSession(await customKeysStorage.getKeyByName("PAPR_SESSION_TOKEN"));
      const keys = await customKeysStorage.listKeys();

      for (const key of keys) {
        if (key.name === "PAPR_API_KEY" || key.name === "PAPR_ACCESS_TOKEN" || key.name === "PAPR_REFRESH_TOKEN" || key.name === "PAPR_SESSION_TOKEN") {
          await customKeysStorage.deleteKey(key.id);
        }
      }

      // Invalidate Gateway's cached PAPR_API_KEY so it stops using the old key
      invalidateKeyCache("PAPR_API_KEY");

      // Clear PKCE state
      clearInMemoryPkceState();
      await clearPersistedPkceState();

      settingsStorage.clearPaprProfile();
      // The workspace cache is keyed by user, so a stale one would be ignored
      // anyway — but leaving another account's workspace names on disk after a
      // logout is not something to rely on scoping alone to hide.
      clearPaprWorkspaceCache();
      await clearPaprUserIdFromGatewaySettings();
      try {
        const { clearMemoryPreviewCache } = await import(
          "../../gateway/services/MemoryPreviewCache.js"
        );
        await clearMemoryPreviewCache();
      } catch {
        // Non-fatal
      }
      console.log("[PaprLogin] Logged out, all tokens cleared.");

      // Notify renderer about logout success
      const win = BrowserWindow.getAllWindows()[0];
      if (win) {
        win.webContents.send("papr:logout-success");
      }

      // Open Auth0 federated logout only when configured (returnTo must be whitelisted)
      const logoutReturnTo = getAuth0LogoutReturnTo();
      if (logoutReturnTo) {
        const logoutUrl = buildAuth0LogoutUrl(logoutReturnTo);
        console.log("[PaprLogin] Opening Auth0 federated logout:", logoutUrl);
        await shell.openExternal(logoutUrl);
      } else {
        console.log(
          "[PaprLogin] Local logout complete (browser Auth0 session unchanged). " +
            "Set AUTH0_LOGOUT_RETURN_TO to clear browser session on logout.",
        );
      }

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Logout failed",
      };
    }
  });

  // User backed out of the "finishing sign-in" screen (wrong account, closed
  // the tab, etc.). Drop the pending PKCE flow so the next attempt starts clean.
  ipcMain.handle("papr:cancel-login", async () => {
    stopPaprAuthCallbackServer();
    clearInMemoryPkceState();
    await clearPersistedPkceState();
    trackLoginStep("login_cancelled", { source: "auth_wall" });
    return { success: true };
  });

  // Verify manual code — fallback when automatic callback fails
  ipcMain.handle("papr:verify-manual-code", async (_event, code: string) => {
    try {
      if (!code || typeof code !== "string") {
        return { success: false, error: "Invalid code format" };
      }

      const { verifyCode } = await import("./paprAuthCallbackServer.js");
      const result = verifyCode(code);

      if (!result.valid || !result.sessionData) {
        return {
          success: false,
          error: "Invalid or expired code. Please try signing in again.",
        };
      }

      // The sessionData contains the OAuth code and state from the original callback
      const sessionData = result.sessionData as { code?: string; state?: string };
      if (!sessionData.code || !sessionData.state) {
        return {
          success: false,
          error: "Session data incomplete. Please try signing in again.",
        };
      }

      console.log("[PaprLogin] Manual code verified, completing auth callback");

      // Complete the OAuth flow with the stored code and state
      await completePaprAuthCallback(
        sessionData.code,
        sessionData.state,
        customKeysStorage,
        settingsStorage,
      );

      return { success: true };
    } catch (error) {
      console.error("[PaprLogin] Manual code verification failed:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Verification failed",
      };
    }
  });

  // List namespaces for a workspace's organization (explicit org id avoids profile timing races)
  ipcMain.handle(
    "papr:list-namespaces",
    async (
      _event,
      options?: { organizationId?: string; forceRefresh?: boolean; peek?: boolean },
    ) => {
      try {
        const profile = settingsStorage.getPaprProfile();
        if (!profile?.sessionToken) {
          return { success: false, error: "Not logged in" };
        }

        const organizationId =
          options?.organizationId?.trim() ||
          (await resolveOrganizationIdForProfile(profile));
        if (!organizationId) {
          return { success: false, error: "Missing organization info" };
        }

        const peek = options?.peek === true;
        if (!peek && organizationId !== profile.organizationId) {
          settingsStorage.setPaprProfile({ ...profile, organizationId });
        }

        const forceRefresh = options?.forceRefresh === true;
        const cached = forceRefresh
          ? null
          : readCachedNamespaces(cacheUserId(settingsStorage), organizationId);
        if (cached) {
          // Only chase a refresh once the entry is past its freshness window.
          // Refreshing on every cache hit is what turned a routine settings
          // render into a burst of Parse traffic.
          if (cached.isStale) {
            void fetchOrgNamespaces(
              profile.sessionToken,
              organizationId,
              customKeysStorage,
              settingsStorage,
            ).catch((error) => {
              console.warn("[PaprLogin] Background namespace refresh failed:", error);
            });
          }

          return {
            success: true,
            namespaces: cached.data,
            activeNamespaceId: profile.activeNamespaceId,
            parseOrganizationId: organizationId,
            fromCache: true,
          };
        }

        const namespaces = await fetchOrgNamespaces(
          profile.sessionToken,
          organizationId,
          customKeysStorage,
          settingsStorage,
        );

        console.log(
          `[PaprLogin] Listed ${namespaces.length} namespaces for org ${organizationId}`,
        );

        return {
          success: true,
          namespaces,
          activeNamespaceId: profile.activeNamespaceId,
          parseOrganizationId: organizationId,
        };
      } catch (error) {
        console.error("[PaprLogin] Failed to list namespaces:", error);
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to list namespaces",
        };
      }
    },
  );

  // List namespaces across every workspace the user belongs to. The settings
  // picker shows all orgs at once, so a namespace in another org is one click
  // away instead of requiring an org switch first.
  ipcMain.handle(
    "papr:list-all-namespaces",
    async (_event, options?: { forceRefresh?: boolean; workspaceId?: string }) => {
      try {
        const profile = settingsStorage.getPaprProfile();
        if (!profile?.sessionToken || !profile?.userId) {
          return { success: false, error: "Not logged in" };
        }

        const sessionToken = profile.sessionToken;
        const forceRefresh = options?.forceRefresh === true;

        const refreshWorkspaceCache = async (): Promise<CachedWorkspace[]> => {
          const fetched = await fetchUserWorkspacesWithRefresh(
            profile,
            customKeysStorage,
            settingsStorage,
          );
          const rows = fetched.map(toCachedWorkspace);
          writeCachedWorkspaces(profile.userId, rows);
          return rows;
        };

        const cachedWorkspaces = forceRefresh
          ? null
          : readCachedWorkspaces(profile.userId);
        let workspaces: CachedWorkspace[];

        if (!cachedWorkspaces) {
          workspaces = await refreshWorkspaceCache();
        } else {
          workspaces = cachedWorkspaces.data;
          // Stale but usable: answer from cache so the picker stays instant, and
          // repair the cache behind it. Serving a non-empty list forever without
          // ever re-checking is how a wrong workspace list became permanent.
          if (cachedWorkspaces.isStale) {
            void refreshWorkspaceCache().catch((error) => {
              console.warn("[PaprLogin] Background workspace refresh failed:", error);
            });
          }
        }

        const workspaceFilter = options?.workspaceId?.trim();
        if (workspaceFilter) {
          workspaces = workspaces.filter((workspace) => workspace.id === workspaceFilter);
          if (workspaces.length === 0) {
            return { success: false, error: "Workspace not found" };
          }
        }

        let partial = false;

        // A workspace can hold several organizations, so ask for all of them
        // rather than settling for `workspace.organization` (the primary).
        const orgsPerWorkspace = await Promise.all(
          workspaces.map(async (workspace) => {
            const primaryOrgId = workspace.organizationId?.trim();
            const orgs = new Map<string, string>();
            if (primaryOrgId) {
              orgs.set(primaryOrgId, workspace.organizationName?.trim() || "");
            }

            try {
              for (const org of await fetchWorkspaceOrganizations(
                sessionToken,
                workspace.id,
                customKeysStorage,
                settingsStorage,
              )) {
                // Named result wins — the primary entry may have no name.
                orgs.set(org.id, org.name || orgs.get(org.id) || "");
              }
            } catch (error) {
              // Falling back to the primary org keeps this no worse than before.
              console.warn(
                `[PaprLogin] Failed to list organizations for workspace ${workspace.id}:`,
                error,
              );
              partial = true;
            }

            return { workspace, orgs };
          }),
        );

        // One group per organization: two workspaces sharing an org would
        // otherwise list identical namespaces twice, and picking one would have
        // an ambiguous workspace to switch to.
        const orgEntries = new Map<
          string,
          { workspace: CachedWorkspace; organizationName: string }
        >();
        for (const { workspace, orgs } of orgsPerWorkspace) {
          for (const [organizationId, orgName] of orgs) {
            if (orgEntries.has(organizationId)) continue;
            // With one org the workspace name is the familiar label; with
            // several, qualify each so they can be told apart.
            const organizationName =
              orgs.size > 1 && orgName
                ? `${workspace.name} · ${orgName}`
                : workspace.name;
            orgEntries.set(organizationId, { workspace, organizationName });
          }
        }

        const groups = await Promise.all(
          [...orgEntries.entries()].map(
            async ([
              organizationId,
              { workspace, organizationName },
            ]): Promise<WorkspaceNamespaceGroup> => {
              const base = {
                workspaceId: workspace.id,
                organizationId,
                organizationName,
              };

              const cached = forceRefresh
                ? null
                : readCachedNamespaces(profile.userId, organizationId);
              if (cached) {
                if (cached.isStale) {
                  refreshOrgNamespacesInBackground(
                    sessionToken,
                    organizationId,
                    customKeysStorage,
                    settingsStorage,
                  );
                }
                return { ...base, namespaces: cached.data };
              }

              try {
                const namespaces = await fetchOrgNamespaces(
                  sessionToken,
                  organizationId,
                  customKeysStorage,
                  settingsStorage,
                );
                return { ...base, namespaces };
              } catch (error) {
                // One unreachable org shouldn't blank the whole picker.
                console.warn(
                  `[PaprLogin] Failed to list namespaces for org ${organizationId}:`,
                  error,
                );
                partial = true;
                return { ...base, namespaces: [] };
              }
            },
          ),
        );

        // Active workspace first so the current team stays at the top.
        groups.sort((a, b) => {
          if (a.workspaceId === profile.workspaceId) return -1;
          if (b.workspaceId === profile.workspaceId) return 1;
          return 0;
        });

        console.log(
          `[PaprLogin] Listed ${groups.reduce((total, group) => total + group.namespaces.length, 0)} ` +
            `namespaces across ${groups.length} organization(s)`,
        );

        return {
          success: true,
          groups,
          activeOrganizationId: profile.workspaceId,
          activeNamespaceId: profile.activeNamespaceId,
          partial,
        };
      } catch (error) {
        console.error("[PaprLogin] Failed to list all namespaces:", error);
        return {
          success: false,
          error:
            error instanceof Error ? error.message : "Failed to list namespaces",
        };
      }
    },
  );

  // List workspaces (dashboard uses workspace_follower → organization name for display)
  ipcMain.handle("papr:list-organizations", async () => {
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken || !profile?.userId) {
        return { success: false, error: "Not logged in" };
      }

      const diskCache = readCachedWorkspaces(profile.userId);
      const cachedWorkspaces = diskCache?.data ?? [];

      const buildResponse = (
        workspaces: UserWorkspaceOption[],
        fromCache: boolean,
      ) => {
        const organizations = workspaces.map((workspace) => ({
          id: workspace.workspaceId,
          name: workspaceDisplayName(workspace),
          role: workspace.role,
          organizationId: workspace.organizationId,
          organizationName: workspace.organizationName,
          workspaceName: workspace.workspaceName,
          defaultNamespaceId: workspace.defaultNamespaceId,
        }));

        const selected = workspaces.find((workspace) => workspace.isSelected);
        const activeWorkspaceId =
          profile.workspaceId || selected?.workspaceId || workspaces[0]?.workspaceId;

        return {
          success: true as const,
          organizations,
          activeOrganizationId: activeWorkspaceId,
          fromCache,
        };
      };

      if (cachedWorkspaces.length > 0) {
        // Refresh only once the cache is past its freshness window. This handler
        // is called on every profile load, and refreshing unconditionally is
        // what let a routine render fan out into repeated Parse round trips.
        if (diskCache?.isStale && !backgroundWorkspaceRefreshRunning) {
          backgroundWorkspaceRefreshRunning = true;
          void fetchUserWorkspacesWithRefresh(profile, customKeysStorage, settingsStorage)
            .then(async (workspaces) => {
              // Same reasoning as the namespace cache: an empty list on top of a
              // populated one means the fetch degraded, not that the user lost
              // every workspace. Writing it would blank the switcher.
              if (workspaces.length === 0) {
                console.warn(
                  `[PaprLogin] Workspace refresh returned nothing; keeping ` +
                    `${cachedWorkspaces.length} cached workspaces`,
                );
                return;
              }

              const workspacesChanged =
                workspaceListSignature(
                  cachedWorkspaces.map((workspace) => ({
                    workspaceId: workspace.id,
                    organizationId: workspace.organizationId,
                    workspaceName: workspace.workspaceName ?? workspace.name,
                  })),
                ) !== workspaceListSignature(workspaces);

              writeCachedWorkspaces(profile.userId, workspaces.map(toCachedWorkspace));

              if (workspacesChanged) {
                console.log(
                  `[PaprLogin] Workspace cache changed ` +
                    `(${cachedWorkspaces.length} -> ${workspaces.length}); notifying renderer`,
                );
                notifyWorkspaceCacheUpdated();
              }

              const active = await syncActiveWorkspaceOrganization(
                profile,
                workspaces,
                settingsStorage,
                customKeysStorage,
              );
              if (active?.organizationId && profile.sessionToken) {
                try {
                  const namespaces = await fetchOrgNamespaces(
                    profile.sessionToken,
                    active.organizationId,
                    customKeysStorage,
                    settingsStorage,
                  );
                  console.log(
                    `[PaprLogin] Prefetched ${namespaces.length} namespaces for org ${active.organizationId}`,
                  );
                } catch (error) {
                  console.warn(
                    "[PaprLogin] Background namespace prefetch failed:",
                    error,
                  );
                }
              }
            })
            .catch((error) => {
              console.warn("[PaprLogin] Background workspace refresh failed:", error);
            })
            .finally(() => {
              backgroundWorkspaceRefreshRunning = false;
            });
        }

        const workspacesFromCache: UserWorkspaceOption[] = cachedWorkspaces.map(
          (workspace) => ({
            followerId: "",
            workspaceId: workspace.id,
            workspaceName: workspace.workspaceName ?? workspace.name,
            organizationId: workspace.organizationId ?? "",
            organizationName: workspace.organizationName ?? workspace.name,
            isSelected: workspace.id === profile.workspaceId,
            role: workspace.role ?? "member",
            defaultNamespaceId: workspace.defaultNamespaceId,
            memberCount: workspace.memberCount,
            isOrgPrimary: workspace.isOrgPrimary,
          }),
        );

        await syncActiveWorkspaceOrganization(
          profile,
          workspacesFromCache,
          settingsStorage,
          customKeysStorage,
        );

        return buildResponse(workspacesFromCache, true);
      }

      const workspaces = await fetchUserWorkspacesWithRefresh(
        profile,
        customKeysStorage,
        settingsStorage,
      );

      writeCachedWorkspaces(profile.userId, workspaces.map(toCachedWorkspace));

      const selected = workspaces.find((workspace) => workspace.isSelected);
      const activeWorkspaceId =
        profile.workspaceId || selected?.workspaceId || workspaces[0]?.workspaceId;

      if (activeWorkspaceId) {
        await syncActiveWorkspaceOrganization(
          profile,
          workspaces,
          settingsStorage,
          customKeysStorage,
        );
      }

      console.log(
        `[PaprLogin] Found ${workspaces.length} workspaces:`,
        workspaces
          .map(
            (workspace) =>
              `${workspace.workspaceName ?? workspace.organizationName} (org: ${workspace.organizationName})`,
          )
          .join(", "),
      );

      return buildResponse(workspaces, false);
    } catch (error) {
      console.error("[PaprLogin] Failed to list organizations:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to list workspaces",
      };
    }
  });

  // Switch workspace (updates Parse selection, then default namespace for that org)
  // `preferredNamespaceId` lets the settings picker jump straight to a namespace
  // in another org — without it the switch lands on that org's default namespace
  // and would need a second switch to reach the one the user actually picked.
  // `preferredOrganizationId` names which of the workspace's organizations that
  // namespace belongs to, since the workspace's primary org is only one of them.
  ipcMain.handle("papr:switch-organization", async (
    _event,
    workspaceId: string,
    displayName: string,
    options?: { preferredNamespaceId?: string; preferredOrganizationId?: string },
  ) => {
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken || !profile?.userId) {
        return { success: false, error: "Not logged in" };
      }

      const workspaces = await fetchUserWorkspacesWithRefresh(
        profile,
        customKeysStorage,
        settingsStorage,
      );
      const target = workspaces.find((workspace) => workspace.workspaceId === workspaceId);
      if (!target) {
        return { success: false, error: "Workspace not found" };
      }

      const previous =
        workspaces.find((workspace) => workspace.isSelected) ??
        workspaces.find((workspace) => workspace.workspaceId === profile.workspaceId);

      const profileBeforeSwitch: PaprProfile = { ...profile };
      let parseWorkspaceSwitched = false;

      const namespaceOrgId =
        options?.preferredOrganizationId?.trim() || target.organizationId;
      if (!namespaceOrgId) {
        return { success: false, error: "Could not resolve organization for namespaces" };
      }

      const updatedProfile = {
        ...profile,
        workspaceId: target.workspaceId,
        workspaceName: target.workspaceName,
        organizationId: namespaceOrgId,
      };

      const { namespaces, choice: defaultNs } = await resolveNamespaceForWorkspaceSwitch({
        sessionToken: profile.sessionToken,
        organizationId: namespaceOrgId,
        preferredNamespaceId:
          options?.preferredNamespaceId?.trim() || target.defaultNamespaceId,
        customKeysStorage,
        settingsStorage,
      });

      const win = BrowserWindow.getAllWindows()[0];

      const revertParseWorkspaceSelection = async (): Promise<void> => {
        if (!parseWorkspaceSwitched || !previous?.followerId) {
          return;
        }
        try {
          await switchSelectedWorkspaceOnServer({
            sessionToken: profileBeforeSwitch.sessionToken!,
            userId: profileBeforeSwitch.userId!,
            targetFollowerId: previous.followerId,
            previousFollowerId: target.followerId,
          });
        } catch (revertError) {
          console.warn(
            "[PaprLogin] Failed to revert Parse workspace selection after switch error:",
            revertError,
          );
        }
      };

      const revertLocalWorkspaceProfile = async (): Promise<void> => {
        settingsStorage.setPaprProfile(profileBeforeSwitch);
        const revertOrgId = profileBeforeSwitch.organizationId?.trim();
        if (revertOrgId) {
          await customKeysStorage.setActiveOrganization(revertOrgId);
        }
        invalidateKeyCache();
        invalidatePlanSummaryCache();
      };

      if (!defaultNs) {
        await switchSelectedWorkspaceOnServer({
          sessionToken: profile.sessionToken,
          userId: profile.userId,
          targetFollowerId: target.followerId,
          previousFollowerId: previous?.followerId,
        });
        parseWorkspaceSwitched = true;

        try {
          settingsStorage.setPaprProfile({
            ...updatedProfile,
            activeNamespaceId: undefined,
            activeNamespaceName: undefined,
          });
          await customKeysStorage.setActiveOrganization(namespaceOrgId);
          invalidateKeyCache();
          invalidatePlanSummaryCache();

          if (win) {
            win.webContents.send("papr:organization-changed", {
              organizationId: target.workspaceId,
              parseOrganizationId: namespaceOrgId,
              organizationName: displayName,
              namespaces,
            });
          }

          console.log(
            `[PaprLogin] Switched to workspace: ${displayName} (workspace ${target.workspaceId}, namespace org ${namespaceOrgId})`,
          );

          return {
            success: true,
            organizationId: target.workspaceId,
            parseOrganizationId: namespaceOrgId,
            organizationName: displayName,
            namespaces,
          };
        } catch (error) {
          await revertParseWorkspaceSelection();
          await revertLocalWorkspaceProfile();
          throw error;
        }
      }

      let apiKey: string;
      try {
        await switchSelectedWorkspaceOnServer({
          sessionToken: profile.sessionToken,
          userId: profile.userId,
          targetFollowerId: target.followerId,
          previousFollowerId: previous?.followerId,
        });
        parseWorkspaceSwitched = true;

        settingsStorage.setPaprProfile(updatedProfile);
        await customKeysStorage.setActiveOrganization(namespaceOrgId);
        invalidateKeyCache();
        invalidatePlanSummaryCache();

        console.log(
          `[PaprLogin] Switched to workspace: ${displayName} (workspace ${target.workspaceId}, namespace org ${namespaceOrgId}, workspace org ${target.organizationId})`,
        );

        ({ apiKey } = await applyActiveNamespaceSwitch({
          profile: updatedProfile,
          organizationId: namespaceOrgId,
          namespaceId: defaultNs.namespaceId,
          namespaceName: defaultNs.namespaceName,
          organizationName: displayName,
          customKeysStorage,
          settingsStorage,
          notifyRenderer: false,
        }));
      } catch (error) {
        await revertParseWorkspaceSelection();
        await revertLocalWorkspaceProfile();
        throw error;
      }

      console.log(
        `[PaprLogin] Auto-selected default namespace: ${defaultNs.namespaceName} (${defaultNs.namespaceId})`,
      );

      if (win) {
        win.webContents.send("papr:organization-changed", {
          organizationId: target.workspaceId,
          parseOrganizationId: namespaceOrgId,
          organizationName: displayName,
          namespaceId: defaultNs.namespaceId,
          namespaceName: defaultNs.namespaceName,
          namespaces,
        });
      }

      return {
        success: true,
        organizationId: target.workspaceId,
        parseOrganizationId: namespaceOrgId,
        organizationName: displayName,
        namespaces,
        activeNamespaceId: defaultNs.namespaceId,
        activeNamespaceName: defaultNs.namespaceName,
        apiKey,
      };
    } catch (error) {
      console.error("[PaprLogin] Failed to switch organization:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to switch workspace",
      };
    }
  });

  // Switch to a different namespace — gets or creates API key for it.
  // `organizationIdOverride` comes from the settings picker, which lists every
  // org in the workspace: the chosen namespace may belong to a different org
  // than the profile's current one, and resolving by profile would pick wrong.
  ipcMain.handle("papr:switch-namespace", async (
    _event,
    namespaceId: string,
    namespaceName: string,
    organizationIdOverride?: string,
  ) => {
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken || !profile?.userId) {
        return { success: false, error: "Not logged in or missing org info" };
      }

      const organizationId =
        organizationIdOverride?.trim() ||
        (await resolveOrganizationIdForProfile(profile));
      if (!organizationId) {
        return { success: false, error: "Missing organization info" };
      }

      const { apiKey } = await applyActiveNamespaceSwitch({
        profile,
        organizationId,
        namespaceId,
        namespaceName,
        customKeysStorage,
        settingsStorage,
      });

      console.log(`[PaprLogin] Switched to namespace: ${namespaceName} (${namespaceId})`);

      return {
        success: true,
        namespaceId,
        namespaceName,
        apiKey,
      };
    } catch (error) {
      console.error("[PaprLogin] Failed to switch namespace:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to switch namespace",
      };
    }
  });

  ipcMain.handle("papr:list-workspace-members", async () => {
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken) {
        return { success: false, error: "Not logged in" };
      }

      const { workspaceId, workspaceName } = await resolveElectronTeamWorkspaceId(
        profile,
        customKeysStorage,
        settingsStorage,
      );
      syncTeamWorkspaceToProfile(profile, workspaceId, workspaceName, settingsStorage);

      const members = await fetchWorkspaceMembers(profile.sessionToken, workspaceId);
      const currentUserId = profile.userId;
      const currentUserRole =
        members.find((member) => member.user.objectId === currentUserId)?.user.role ??
        "member";
      return {
        success: true,
        workspaceId,
        workspaceName: workspaceName || "Workspace",
        currentUserId,
        currentUserRole,
        members,
      };
    } catch (error) {
      console.error("[PaprLogin] Failed to list workspace members:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to load team members",
      };
    }
  });

  ipcMain.handle("papr:invite-workspace-member", async (_event, email: string) => {
    let resolvedWorkspaceId: string | undefined;
    try {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken || !profile.userId) {
        return { success: false, error: "Not logged in" };
      }

      const { workspaceId, workspaceName } = await resolveElectronTeamWorkspaceId(
        profile,
        customKeysStorage,
        settingsStorage,
      );
      resolvedWorkspaceId = workspaceId;
      syncTeamWorkspaceToProfile(profile, workspaceId, workspaceName, settingsStorage);

      const result = await sendWorkspaceInvite({
        sessionToken: profile.sessionToken,
        workspaceId,
        email,
      });

      if (result.alreadyMember) {
        return {
          success: false,
          error: `${result.email} is already on your team`,
        };
      }

      if (result.alreadyPending) {
        return {
          success: false,
          error: `${result.email} already has a pending invite`,
        };
      }

      return {
        success: true,
        email: result.email,
        inviteLink: result.inviteLink,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to send invite";
      if (message.includes("Workspace not found")) {
        console.error(
          `[PaprLogin] sendInvite 404 — workspaceId=${resolvedWorkspaceId ?? "unknown"} ` +
            `teamPlatform=${getPaprTeamPlatformUrl()} billingPlatform=${getConfiguredPaprPlatformUrl()} ` +
            `parse=${getConfiguredParseGraphqlUrl()}`,
        );
        return {
          success: false,
          error:
            "Workspace not found on the dashboard server (team invite API). " +
            "Confirm PAPR_PLATFORM_URL points at a papr-dev-platform build with a working " +
            "/api/workspace/sendInvite, and that its Parse env matches PARSE_GRAPHQL_URL. " +
            "Workspace id is not the organization id shown in Integration Keys.",
        };
      }
      console.error("[PaprLogin] Failed to invite workspace member:", error);
      return {
        success: false,
        error: message,
      };
    }
  });

  ipcMain.handle(
    "papr:update-workspace-member-role",
    async (
      _event,
      input: { userId: string; currentRole: string; newRole: "owner" | "admin" | "member" },
    ) => {
      try {
        const profile = settingsStorage.getPaprProfile();
        if (!profile?.sessionToken || !profile.userId) {
          return { success: false, error: "Not logged in" };
        }

        const workspaceInfo = await getSelectedWorkspaceInfo(
          profile.sessionToken,
          profile.userId,
        );

        if (!workspaceInfo.workspaceId) {
          return { success: false, error: "No workspace found for your Papr account" };
        }

        await updateWorkspaceMemberRole({
          sessionToken: profile.sessionToken,
          workspaceId: workspaceInfo.workspaceId,
          userId: input.userId,
          currentRole: input.currentRole,
          newRole: input.newRole,
        });

        return { success: true };
      } catch (error) {
        console.error("[PaprLogin] Failed to update workspace member role:", error);
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to update role",
        };
      }
    },
  );

  ipcMain.handle("papr:open-workspace-team", async () => {
    await shell.openExternal(`${getPaprTeamPlatformUrl()}/people`);
    return { success: true };
  });

  registerPaprBillingHandlers({
    settingsStorage,
    runGraphQLWithRefresh: async (query, variables) => {
      const profile = settingsStorage.getPaprProfile();
      if (!profile?.sessionToken) {
        throw new Error("Connect your Papr account to manage billing.");
      }
      return (await parseGraphQLWithRefresh(
        profile.sessionToken,
        query,
        variables,
        customKeysStorage,
        settingsStorage,
      )) as Record<string, unknown>;
    },
  });

  // Startup sync runs from index.cjs before Gateway spawn (see ensureActiveNamespaceApiKey export).
}

/**
 * Handle a papr:// deep link URL directly from the main process.
 * Called from index.cjs when the app receives a deep link.
 */
export async function handlePaprAuthCallback(
  callbackUrl: string,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<void> {
  if (!callbackUrl.startsWith(AUTH0_REDIRECT_URI)) return;

  console.log("[PaprLogin] Deep link callback received:", callbackUrl.split("?")[0]);

  try {
    const url = new URL(callbackUrl);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const error = url.searchParams.get("error");

    if (error) {
      throw new Error(
        formatAuth0CallbackError(error, url.searchParams.get("error_description")),
      );
    }

    await completePaprAuthCallback(code, state, customKeysStorage, settingsStorage);
  } catch (err) {
    console.error("[PaprLogin] Callback failed:", err);

    const message = err instanceof Error ? err.message : "Login failed";
    notifyLoginError(undefined, message);
    clearInMemoryPkceState();
    await clearPersistedPkceState();
  }
}

/** Land on an "Open in Papr" intent: the app beside a new chat with a draft (never auto-sent). */
async function landOnIntent(
  intent: HandoffRedeemResult["intent"],
  sessionToken: string,
  delayMs: number,
): Promise<void> {
  const local = await resolveHandoffApp(intent, sessionToken);
  const landing = handoffLanding(intent, undefined, local);
  console.log("[PaprLogin] Handoff landing", { appId: landing.appId ?? null, view: intent.view ?? null });
  trackLoginStep("handoff_landing", { found_app: !!landing.appId, has_view: !!intent.view });
  // After a fresh sign-in the renderer leaves the auth wall first; give it a beat.
  setTimeout(() => void (async () => {
    const win = pickHandoffWindow(await mainWindowProvider?.(), BrowserWindow.getAllWindows());
    if (!win) {
      console.warn("[PaprLogin] Handoff: no main window to land in");
      return;
    }
    if (win.webContents.isLoading()) {
      await new Promise<void>((resolve) => win.webContents.once("did-finish-load", () => setTimeout(resolve, 1500)));
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (landing.message || landing.appId) {
      win.webContents.send("chat:open", {
        title: landing.title,
        message: landing.message,
        ...(landing.appId
          ? { appId: landing.appId, mode: "handoff", view: intent.view ?? null, source: intent.source ?? "claude" }
          : {}),
      });
    }
  })(), delayMs);
}

/** Intent from a papr://open link that arrived while signed out; landed after the next sign-in. */
let pendingOpenIntent: { intent: HandoffRedeemResult["intent"]; at: number } | null = null;
const PENDING_OPEN_TTL_MS = 30 * 60 * 1000;

function landPendingOpenIntent(sessionToken: string): void {
  const pending = pendingOpenIntent;
  pendingOpenIntent = null;
  if (!pending || Date.now() - pending.at > PENDING_OPEN_TTL_MS) return;
  void landOnIntent(pending.intent, sessionToken, 1500).catch((err) =>
    console.error("[PaprLogin] Open link landing after sign-in failed:", err),
  );
}

/**
 * papr://open?ns=…&slug=…&view=… ("Open in Papr" from Claude or the web). Carries no credential:
 * signed in → land with this Mac's own session; signed out → bring Papr forward on the sign-in
 * screen and land once they sign in. Replaces papr://auth/handoff, which minted a session.
 */
export async function handlePaprOpenLink(url: string, settingsStorage: SettingsStorage): Promise<void> {
  if (!isOpenUrl(url)) return;
  const intent = parseOpenLink(url);
  if (!intent) {
    notifyLoginError(undefined, "That Papr link is malformed. Open it again from Claude or the web.");
    return;
  }
  trackLoginStep("open_link_received", { signed_in: !!settingsStorage.getPaprProfile()?.sessionToken });
  const current = settingsStorage.getPaprProfile();
  if (current?.sessionToken) {
    await landOnIntent(intent, current.sessionToken, 0);
    return;
  }
  pendingOpenIntent = { intent, at: Date.now() };
  const win = pickHandoffWindow(await mainWindowProvider?.(), BrowserWindow.getAllWindows());
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

/**
 * papr://auth/handoff?code=… from Claude's "Continue on your Mac".
 *
 * Not signed in → sign in as the Claude user (same provisioning path as Auth0 login).
 * Same user → just land. Different user → never switch silently; tell them.
 * Landing = a new chat with a draft about the app (never auto-sent).
 */
export async function handlePaprHandoffLink(
  url: string,
  customKeysStorage: CustomKeysStorage,
  settingsStorage: SettingsStorage,
): Promise<void> {
  if (!isHandoffUrl(url)) return;
  const code = parseHandoffCode(url);
  if (!code) {
    notifyLoginError(undefined, "That Papr link is malformed. Ask Claude for a new one.");
    return;
  }
  trackLoginStep("handoff_received");
  try {
    const current = settingsStorage.getPaprProfile();
    const result = await redeemHandoffCode(code, { device: process.platform === "darwin" ? "mac" : process.platform });
    const decision = decideHandoffAccount(current?.sessionToken ? current.userId : undefined, result.userId);
    trackLoginStep("handoff_redeemed", { decision });

    if (decision === "different_user") {
      await dialog.showMessageBox({
        type: "info",
        message: "This link is for a different Papr account",
        detail:
          `Papr on this Mac is signed in as ${current?.email || "another account"}` +
          `${result.email ? `, but Claude is connected as ${result.email}` : ""}. ` +
          "Sign out in Settings, then open the link from Claude again.",
        buttons: ["OK"],
      });
      return;
    }

    if (decision === "sign_in") {
      await continueLoginWithSession(
        {
          parseSessionToken: result.sessionToken,
          objectId: result.userId,
          email: result.email ?? "",
          displayName: result.displayName ?? "",
          profileImage: result.picture ?? undefined,
          completedMode: "login",
          completedSource: "unknown",
        },
        customKeysStorage,
        settingsStorage,
      );
    }

    await landOnIntent(result.intent, result.sessionToken, decision === "sign_in" ? 1500 : 0);
  } catch (err) {
    console.error("[PaprLogin] Handoff failed:", err);
    const message = err instanceof HandoffRedeemError ? err.message : "Couldn't open Papr from Claude. Try again.";
    notifyLoginError(undefined, message);
  }
}

/**
 * Cleanup function called on app shutdown.
 */
export function cleanupPaprLogin(): void {
  clearInMemoryPkceState();
  loginBrowserOpenedAt = null;
  trackLoginEvent = undefined;
  console.log("[PaprLogin] Cleaned up login state.");
}

/** Amplitude + console: deep link queued (may flush later if app still starting). */
export function trackPaprLoginDeepLinkQueued(options: {
  deepLinkReady: boolean;
  pendingCount: number;
}): void {
  trackLoginStep("deep_link_queued", {
    deep_link_ready: options.deepLinkReady,
    pending_count: options.pendingCount,
  });
}

/** Amplitude + console: about to process queued deep links. */
export function trackPaprLoginDeepLinkFlushStarted(pendingCount: number): void {
  trackLoginStep("deep_link_flush_started", { pending_count: pendingCount });
}
