/**
 * Electron Shell
 *
 * Minimal Electron wrapper that loads the UI from the Gateway
 * CommonJS format - Electron's require() is more reliable than ESM
 */

// Load environment FIRST (before any other imports). `.env.local` is read
// before `.env` because dotenv never overwrites an already-set variable, so
// the first file to define a key wins. Omitting `.env` left dev builds without
// keys that only live there (PAPR_TURSO_REPLICA_SYNC), which silently ran the
// legacy sync engine against already-cutover replica databases.
// PAPR_PROFILE=dev → .env.development wins (dev backend URLs, dev Auth0).
if ((process.env.PAPR_PROFILE || "").trim().toLowerCase() === "dev") {
  require("dotenv").config({ path: require("path").join(__dirname, "../../.env.development") });
}
require("dotenv").config({ path: require("path").join(__dirname, "../../.env.local") });
require("dotenv").config({ path: require("path").join(__dirname, "../../.env") });

// Prefer post-quantum TLS (hybrid ML-KEM) for main-process Node connections. Electron's
// BoringSSL default omits it; probe first so an unsupported runtime keeps working.
// Mirrors src/gateway/utils/postQuantumTls.ts (gateway child process).
if (process.env.PAPR_DISABLE_PQ_TLS !== "1") {
  const tls = require("tls");
  const groups = "X25519MLKEM768:X25519:P-256:P-384";
  try {
    tls.createSecureContext({ ecdhCurve: groups });
    tls.DEFAULT_ECDH_CURVE = groups;
  } catch (e) {
    console.warn("[tls] Post-quantum key exchange not enabled:", e && e.message);
  }
}

const { app, BrowserWindow, Menu, shell, dialog, ipcMain, powerMonitor, nativeTheme, session } = require("electron");
const { spawn, execSync } = require("child_process");
const path = require("path");
const http = require("http");
const { autoUpdater } = require("electron-updater");
const {
  registerGeolocationPermissionHandlers,
} = require("./geolocationPermission.cjs");
// Media/clipboard permission handlers — kept so the geolocation handler
// (registered later, which REPLACES the session handler) can delegate to them.
let mediaPermissionRequest = null;
let mediaPermissionCheck = null;
const { registerCloudPreviewSessionIPC } = require("./ipc/cloudPreviewSession.cjs");
const { renderAppDemoVideo } = require("./ipc/appDemoRender.cjs");
const {
  registerPlatformBrowserIPC,
  handlePlatformBrowserRequest,
  isRequestPlatformBrowserMessage,
} = require("./ipc/platformBrowser.cjs");

// Set app name for macOS Keychain (must be before any safeStorage usage)
// This determines the keychain entry name: "Papr Work Safe Storage"
// A dev profile gets its own name → own userData dir, keychain entry and
// single-instance lock, so it runs side by side with the production app.
const PAPR_DEV_PROFILE = (process.env.PAPR_PROFILE || "").trim().toLowerCase() === "dev";
app.setName(PAPR_DEV_PROFILE ? "Papr Work Dev" : "Papr Work");
// Dev profile owns papr-dev:// so it never fights the production app for papr://.
const PAPR_SCHEME = PAPR_DEV_PROFILE ? "papr-dev" : "papr";
const PAPR_URL = `${PAPR_SCHEME}://`;
// Base workspace dir: ~/Papr (prod) or ~/Papr-dev (dev profile). Keep in sync with getPaprBaseDir().
const PAPR_BASE_DIRNAME = PAPR_DEV_PROFILE ? "Papr-dev" : "Papr";

// Real Chrome owns port 9222 for platform jobs + agent automation.
// Enable embedded Electron CDP only when explicitly requested (PAPR_PLATFORM_EMBEDDED_CDP=1).
if (process.env.PAPR_PLATFORM_EMBEDDED_CDP === "1") {
  const platformCdpPort = process.env.PAPR_PLATFORM_CDP_PORT || "9222";
  app.commandLine.appendSwitch("remote-debugging-port", platformCdpPort);
  console.log(
    `[Electron] Embedded platform CDP enabled at http://127.0.0.1:${platformCdpPort}`,
  );
}

// Mini-app process isolation (docs/MINI_APP_PROCESS_ISOLATION.md).
//
// A website can only *ask* for an origin-keyed process via the
// Origin-Agent-Cluster header — Chromium is free to decline. We ship the
// browser, so we can turn the hint into a guarantee. Without this an app's
// JavaScript runs on the chat UI's main thread and one busy app freezes the
// whole window.
//
// host-resolver-rules is not optional cosmetics: Chromium resolves
// *.localhost to loopback itself, but Windows' OS resolver historically does
// not, so mapping it here keeps behaviour identical across platforms instead
// of depending on whichever resolver answers first.
if (process.env.PAPR_MINI_APP_ISOLATION === "1") {
  app.commandLine.appendSwitch(
    "enable-features",
    "OriginKeyedProcessesByDefault",
  );
  app.commandLine.appendSwitch(
    "host-resolver-rules",
    "MAP *.localhost 127.0.0.1",
  );
  console.log(
    "[Electron] Mini-app process isolation enabled (per-app *.localhost origins)",
  );
}

// Import ESM modules dynamically
let CustomKeysStorage;
let KeyPermissionsStorage;
let SettingsStorage;
let initializeCustomKeysIPC;
let setGatewayProcess;
let initializePermissionsIPC;
let initializeOAuthIPC;
let cleanupOAuthServers;
let requestPermissionFromGateway;
let initializeOllamaIPC;
let cleanupOllama;
let initializeTelemetryIPC;
let initializeReplicaE2eTestsIPC;
let initializeChatAttachmentsIPC;
let TelemetryClientClass;
let isTelemetrySendingEnabledFn;
let telemetryClientInstance = null;
let initializePaprLoginIPC;
let ensureActiveNamespaceApiKey;
let ensureActiveWorkspaceReconciled;
let resolveActivePaprApiKey;
let setGatewayRestartAfterWorkspaceSwitch;
let cleanupPaprLogin;
let handlePaprAuthCallback;
let handlePaprHandoffLink;
let handlePaprOpenLink;
let trackPaprLoginDeepLinkQueued;
let trackPaprLoginDeepLinkFlushStarted;
let syncProfileToGatewaySettings;
let migrateOrgVaultIsolation;
let migrateIntegrationKeysToSharedDefault;


/**
 * Check Python installation on Windows and notify user if missing
 */
async function checkPythonInstallation() {
  try {
    // Try to run python --version
    execSync('python --version', { timeout: 5000, stdio: 'pipe' });
    console.log('[Electron] Python is installed');
  } catch (error) {
    // Python not found - show notification
    console.warn('[Electron] Python not found, user will be notified when needed');
    
    // We don't auto-install silently on startup anymore
    // Instead, we show a helpful message when Python jobs are first created/run
    // This avoids scary installation prompts on first launch
  }
}

/**
 * Dynamic import with retry for transient macOS EINTR errors.
 * Coffee-shop / high-load machines often interrupt fs reads during module load;
 * a single retry almost always succeeds.
 */
async function importWithRetry(specifier, attempts = 3) {
  let lastError;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await import(specifier);
    } catch (error) {
      lastError = error;
      const code = error && error.code;
      const message = error instanceof Error ? error.message : String(error);
      const isEintr =
        code === "EINTR" ||
        message.includes("EINTR") ||
        message.includes("interrupted system call");
      if (!isEintr || i === attempts) {
        throw error;
      }
      console.warn(
        `[Electron] Transient ${code || "EINTR"} loading ${specifier} (attempt ${i}/${attempts}), retrying…`,
      );
      await new Promise((resolve) => setTimeout(resolve, 50 * i));
    }
  }
  throw lastError;
}

async function loadESMModules() {
  // Import from compiled dist directory
  const storageModule = await importWithRetry("../../dist/core/storage/index.js");
  CustomKeysStorage = storageModule.CustomKeysStorage;
  KeyPermissionsStorage = storageModule.KeyPermissionsStorage;
  SettingsStorage = storageModule.SettingsStorage;
  migrateOrgVaultIsolation = storageModule.migrateOrgVaultIsolation;
  migrateIntegrationKeysToSharedDefault =
    storageModule.migrateIntegrationKeysToSharedDefault;

  const customKeysIpcModule =
    await importWithRetry("../../dist/electron/electron/ipc/customKeys.js");
  initializeCustomKeysIPC = customKeysIpcModule.initializeCustomKeysIPC;
  setGatewayProcess = customKeysIpcModule.setGatewayProcess;

  const permissionsIpcModule =
    await importWithRetry("../../dist/electron/electron/ipc/permissions.js");
  initializePermissionsIPC = permissionsIpcModule.initializePermissionsIPC;
  requestPermissionFromGateway =
    permissionsIpcModule.requestPermissionFromGateway;

  // Import OAuth IPC module
  const oauthIpcModule =
    await importWithRetry("../../dist/electron/electron/ipc/oauth.js");
  initializeOAuthIPC = oauthIpcModule.initializeOAuthIPC;
  cleanupOAuthServers = oauthIpcModule.cleanupOAuthServers;

  // Import Papr Login IPC module
  const paprLoginIpcModule =
    await importWithRetry("../../dist/electron/electron/ipc/paprLogin.js");
  initializePaprLoginIPC = paprLoginIpcModule.initializePaprLoginIPC;
  ensureActiveNamespaceApiKey = paprLoginIpcModule.ensureActiveNamespaceApiKey;
  ensureActiveWorkspaceReconciled = paprLoginIpcModule.ensureActiveWorkspaceReconciled;
  resolveActivePaprApiKey = paprLoginIpcModule.resolveActivePaprApiKey;
  cleanupPaprLogin = paprLoginIpcModule.cleanupPaprLogin;
  handlePaprAuthCallback = paprLoginIpcModule.handlePaprAuthCallback;
  handlePaprHandoffLink = paprLoginIpcModule.handlePaprHandoffLink;
  handlePaprOpenLink = paprLoginIpcModule.handlePaprOpenLink;
  trackPaprLoginDeepLinkQueued = paprLoginIpcModule.trackPaprLoginDeepLinkQueued;
  trackPaprLoginDeepLinkFlushStarted = paprLoginIpcModule.trackPaprLoginDeepLinkFlushStarted;
  syncProfileToGatewaySettings = paprLoginIpcModule.syncProfileToGatewaySettings;

  const paprWorkspaceIpcModule =
    await importWithRetry("../../dist/electron/electron/ipc/paprWorkspace.js");
  setGatewayRestartAfterWorkspaceSwitch =
    paprWorkspaceIpcModule.setGatewayRestartAfterWorkspaceSwitch;

  // Import Ollama IPC module
  const ollamaIpcModule =
    await importWithRetry("../../dist/electron/electron/electron/ipc/ollama.js");
  initializeOllamaIPC = ollamaIpcModule.initializeOllamaIPC;

  // Import Ollama Manager for cleanup
  const ollamaManagerModule =
    await importWithRetry("../../dist/electron/electron/electron/services/OllamaManager.js");
  const ollamaManager = ollamaManagerModule.getOllamaManager();
  cleanupOllama = () => ollamaManager.cleanup();

  const telemetryIpcModule = await importWithRetry(
    "../../dist/electron/electron/ipc/telemetry.js"
  );
  initializeTelemetryIPC = telemetryIpcModule.initializeTelemetryIPC;

  const replicaE2eIpcModule = await importWithRetry(
    "../../dist/electron/electron/ipc/replicaE2eTests.js"
  );
  initializeReplicaE2eTestsIPC = replicaE2eIpcModule.initializeReplicaE2eTestsIPC;

  const chatAttachmentsIpcModule = await importWithRetry(
    "../../dist/electron/electron/ipc/chatAttachments.js"
  );
  initializeChatAttachmentsIPC = chatAttachmentsIpcModule.initializeChatAttachmentsIPC;

  const telemetryClientModule = await importWithRetry(
    "../../dist/electron/core/telemetry/index.js"
  );
  TelemetryClientClass = telemetryClientModule.TelemetryClient;
  isTelemetrySendingEnabledFn = telemetryClientModule.isTelemetrySendingEnabled;
  console.log("[Electron] Startup: ESM modules loaded");
}

// Configuration
const UI_DEV_URL = process.env.UI_DEV_URL || "http://localhost:5173";
const GATEWAY_PORT = parseInt(process.env.GATEWAY_PORT || "18789", 10);
const IS_PRODUCTION = process.env.NODE_ENV === "production" || require("path").dirname(__dirname).includes("app.asar");

let mainWindow = null;

/**
 * Key revoked / session ended: only a sign-in fixes it. The gateway raises one
 * Urgent notice (Pen leans out with "Sign in", stays until signed in again).
 */
/** Many callers can hit the same ended session at once; tell the gateway at most once a minute. */
const PAPR_SIGN_IN_NOTICE_THROTTLE_MS = 60 * 1000;
let lastPaprSignInNoticeAt = 0;
function notifyPaprSignInRequired() {
  try {
    const now = Date.now();
    if (now - lastPaprSignInNoticeAt < PAPR_SIGN_IN_NOTICE_THROTTLE_MS) return;
    if (gatewayProcess && !gatewayProcess.killed && gatewayProcess.connected) {
      lastPaprSignInNoticeAt = now;
      gatewayProcess.send({ type: "PAPR_SIGN_IN_REQUIRED" });
    }
  } catch (error) {
    console.warn("[Electron] Could not raise sign-in notice:", error);
  }
}
/** False until Papr/custom-keys IPC is registered in whenReady (macOS activate can fire earlier). */
let electronStartupReady = false;
let isQuitting = false;
let isInstallingUpdate = false;
let gatewayProcess = null;
const webviewSessions = new Map();
let defaultWebviewId = null;
let webviewCounter = 0;
const webviewNetworkDispatchSessions = new WeakSet();

// Single shared webRequest.onCompleted listener per Electron session.
// Electron replaces (not stacks) webRequest listeners, so per-window
// registration silently broke network logging for earlier sessions —
// which is why module/script requests appeared to be "missing" from logs.
function registerWebviewNetworkDispatch(session) {
  if (webviewNetworkDispatchSessions.has(session)) return;
  webviewNetworkDispatchSessions.add(session);
  session.webRequest.onCompleted((details) => {
    for (const entry of webviewSessions.values()) {
      if (entry.webContentsId !== details.webContentsId) continue;
      entry.networkLogs.push({
        url: details.url,
        statusCode: details.statusCode,
        method: details.method,
        resourceType: details.resourceType,
        timestamp: new Date().toISOString(),
      });
      if (entry.networkLogs.length > 500) {
        entry.networkLogs.shift();
      }
    }
  });
}

function wrapWebviewUserScript(script) {
  const trimmed = typeof script === "string" ? script.trim() : "";
  return `(function() {
    try {
      var __paprResult = (function() {
        ${trimmed}
      })();
      return { __paprExecOk: true, value: __paprResult };
    } catch (e) {
      return {
        __paprExecOk: false,
        error: (e && e.message) ? e.message : String(e),
      };
    }
  })()`;
}

// executeJavaScript can hang indefinitely when the renderer is busy or
// frozen — which made snapshot/execute tools time out with no diagnosis.
// Bound every call and surface a labeled "renderer unresponsive" error.
function execJsWithTimeout(win, script, timeoutMs = 8000, label = "script") {
  return Promise.race([
    win.webContents.executeJavaScript(script),
    new Promise((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `Renderer unresponsive: ${label} did not complete within ${Math.round(timeoutMs / 1000)}s. ` +
                "The page may be frozen during startup (heavy synchronous work or a hung module load).",
            ),
          ),
        timeoutMs,
      ),
    ),
  ]);
}

async function captureWebviewScreenshot(win, maxWidth = 640) {
  const image = await win.webContents.capturePage();
  const size = image.getSize();
  if (size.width <= 0 || size.height <= 0) {
    return null;
  }
  const scale = size.width > maxWidth ? maxWidth / size.width : 1;
  const resized =
    scale < 1
      ? image.resize({
          width: Math.round(size.width * scale),
          height: Math.round(size.height * scale),
        })
      : image;
  return `data:image/png;base64,${resized.toPNG().toString("base64")}`;
}

function resolveWebviewSessionId(webviewId) {
  const id =
    typeof webviewId === "string" && webviewId.length > 0
      ? webviewId
      : defaultWebviewId;
  if (!id || !webviewSessions.has(id)) {
    return null;
  }
  const entry = webviewSessions.get(id);
  const win = entry?.window;
  if (!win || win.isDestroyed()) {
    return null;
  }
  return { id, win };
}

function showWebviewSession(webviewId) {
  const resolved = resolveWebviewSessionId(webviewId);
  if (!resolved) {
    return { success: false, error: "no_active_session" };
  }
  const { id, win } = resolved;
  if (!win.isVisible()) {
    win.show();
  }
  if (win.isMinimized()) {
    win.restore();
  }
  win.focus();
  return {
    success: true,
    webviewId: id,
    url: win.webContents.getURL(),
    title: win.webContents.getTitle(),
  };
}

function isWebviewSessionActive(webviewId) {
  return resolveWebviewSessionId(webviewId) !== null;
}

async function captureWebviewThumbnail(webviewId) {
  const resolved = resolveWebviewSessionId(webviewId);
  if (!resolved) {
    return { success: false, error: "no_active_session" };
  }
  try {
    const screenshot = await captureWebviewScreenshot(resolved.win);
    if (!screenshot) {
      return { success: false, error: "capture_failed" };
    }
    return { success: true, screenshot, webviewId: resolved.id };
  } catch {
    return { success: false, error: "capture_failed" };
  }
}

function isRequestKeysMessage(message) {
  return (
    message &&
    message.type === "REQUEST_KEYS" &&
    typeof message.requestId === "string" &&
    Array.isArray(message.keys)
  );
}

function isRequestPermissionMessage(message) {
  return (
    message &&
    message.type === "REQUEST_PERMISSION" &&
    typeof message.requestId === "string" &&
    typeof message.request === "object" &&
    message.request !== null
  );
}

function isRequestWebviewTestMessage(message) {
  return (
    message &&
    message.type === "REQUEST_WEBVIEW_TEST" &&
    typeof message.requestId === "string" &&
    typeof message.request === "object" &&
    message.request !== null &&
    typeof message.request.action === "string"
  );
}

async function handleWebviewTestRequest(request) {
  const action = request.action;
  const payload = request.payload || {};
  const gatewayHost = "localhost";
  const gatewayPort = String(GATEWAY_PORT);

  if (action === "list") {
    return {
      success: true,
      data: {
        sessions: Array.from(webviewSessions.entries()).map(([id, entry]) => ({
          id,
          url: entry.window.webContents.getURL(),
          title: entry.window.webContents.getTitle(),
          createdAt: entry.createdAt,
          appId: entry.appId,
          previewTarget: entry.previewTarget,
        })),
        defaultWebviewId,
      },
    };
  }

  if (action === "close") {
    const id = payload.webviewId || defaultWebviewId;
    if (!id || !webviewSessions.has(id)) {
      return { success: true, data: { closed: false, reason: "not_found" } };
    }
    const entry = webviewSessions.get(id);
    if (entry && !entry.window.isDestroyed()) {
      entry.window.close();
    }
    return { success: true, data: { closed: true, webviewId: id } };
  }

  if (action === "launch") {
    const appId = payload.appId;
    if (typeof appId !== "string" || appId.length === 0) {
      return { success: false, error: "appId is required for launch" };
    }

    // Cap hidden previews: each holds an SSE connection open to the gateway and a few forgotten
    // ones starve the app tab the user is looking at. Close the oldest before opening a new one.
    const { pickSessionsToClose } = require("./webviewSessionCap.cjs");
    const stale = pickSessionsToClose(
      Array.from(webviewSessions.entries()).map(([sid, e]) => ({
        id: sid,
        createdAt: e.createdAt,
      })),
    );
    for (const sid of stale) {
      const old = webviewSessions.get(sid);
      if (defaultWebviewId === sid) defaultWebviewId = null;
      if (old && !old.window.isDestroyed()) old.window.close();
    }

    const id = `webview-${Date.now()}-${++webviewCounter}`;
    const width = Number(payload.width) || 1280;
    const height = Number(payload.height) || 720;
    const visible = false;
    const previewTarget =
      payload.previewTarget === "published" ? "published" : "local";
    const url =
      typeof payload.url === "string" && payload.url.length > 0
        ? payload.url
        : `http://${gatewayHost}:${gatewayPort}/apps/${appId}/index.html`;

    const win = new BrowserWindow({
      width,
      height,
      show: visible,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        webSecurity: false,
      },
    });

    // Open external links from webview windows in the system browser
    win.webContents.setWindowOpenHandler(({ url }) => {
      const isInternal =
        url.startsWith(`http://localhost:${GATEWAY_PORT}`) ||
        url.startsWith(`http://127.0.0.1:${GATEWAY_PORT}`);
      if (!isInternal) {
        shell.openExternal(url).catch(() => {});
        return { action: "deny" };
      }
      return { action: "allow" };
    });

    const entry = {
      window: win,
      consoleLogs: [],
      networkLogs: [],
      createdAt: new Date().toISOString(),
      appId,
      previewTarget,
      publishedWebUrl:
        typeof payload.publishedWebUrl === "string"
          ? payload.publishedWebUrl
          : undefined,
    };
    webviewSessions.set(id, entry);
    // The newest preview is the default. The session cap above may have just
    // closed the old default, and its "closed" handler (which clears the
    // default) only runs later, so "keep the first one" left no default at all
    // and every call without a webviewId failed with "No active webview session".
    defaultWebviewId = id;

    const session = win.webContents.session;
    // Capture the webContentsId now — before the window can be destroyed —
    // so the network dispatch never touches a dead webContents object.
    const webContentsId = win.webContents.id;
    entry.webContentsId = webContentsId;
    // NOTE: Electron only supports ONE webRequest.onCompleted listener per
    // session. Registering per-window listeners silently replaced earlier
    // ones (and closing any window cleared logging for all). Use a single
    // shared listener that dispatches to every live session instead.
    registerWebviewNetworkDispatch(session);

    const onConsoleMessage = (_event, level, message, line, sourceId) => {
      entry.consoleLogs.push({
        level,
        message,
        line,
        sourceId,
        timestamp: new Date().toISOString(),
      });
      if (entry.consoleLogs.length > 500) {
        entry.consoleLogs.shift();
      }
    };
    win.webContents.on("console-message", onConsoleMessage);

    win.on("closed", () => {
      // The shared network dispatch listener stays registered; it simply
      // finds no matching live session for this webContentsId anymore.
      webviewSessions.delete(id);
      if (defaultWebviewId === id) {
        defaultWebviewId = null;
      }
    });

    // Non-blocking launch: never let a slow/hung page load exceed the IPC
    // bridge timeout. Wait up to 10s for load; on timeout return the session
    // anyway with status "launching" so callers can poll with page_wait_for.
    const LAUNCH_WAIT_MS = 10000;
    let loadStatus = "loaded";
    let loadError = null;
    try {
      await Promise.race([
        win.loadURL(url),
        new Promise((_, rejectRace) =>
          setTimeout(
            () => rejectRace(new Error("launch-wait-timeout")),
            LAUNCH_WAIT_MS,
          ),
        ),
      ]);
    } catch (err) {
      if (err && err.message === "launch-wait-timeout") {
        loadStatus = "launching";
      } else {
        loadStatus = "load-error";
        loadError = err && err.message ? err.message : String(err);
      }
    }
    let screenshot = null;
    if (loadStatus === "loaded") {
      try {
        screenshot = await captureWebviewScreenshot(win);
      } catch {
        screenshot = null;
      }
    }
    return {
      success: true,
      data: {
        webviewId: id,
        url,
        previewTarget,
        ...(previewTarget === "published" && entry.publishedWebUrl
          ? { publishedWebUrl: entry.publishedWebUrl }
          : {}),
        title: win.webContents.getTitle(),
        status: loadStatus,
        ...(loadError ? { loadError } : {}),
        ...(screenshot ? { screenshot } : {}),
        ...(loadStatus !== "loaded"
          ? {
              hint:
                "Session was created but the page has not finished loading. " +
                "Use page_wait_for({ target: 'mini_app' }) then webview_snapshot.",
            }
          : {}),
      },
    };
  }

  const id = payload.webviewId || defaultWebviewId;
  if (!id || !webviewSessions.has(id)) {
    return { success: false, error: "No active webview session" };
  }
  const entry = webviewSessions.get(id);
  const win = entry.window;
  if (!win || win.isDestroyed()) {
    return { success: false, error: "Webview session is no longer available" };
  }

  if (action === "snapshot") {
    const maxHtmlChars = Number(payload.maxHtmlChars) || 80000;
    const maxTextChars = Number(payload.maxTextChars) || 12000;
    const includeScreenshot = Boolean(payload.includeScreenshot);
    const html = await execJsWithTimeout(
      win,
      "document.documentElement.outerHTML",
      8000,
      "snapshot(html)",
    );
    const text = await execJsWithTimeout(
      win,
      "document.body ? document.body.innerText : ''",
      8000,
      "snapshot(text)",
    );
    const visualState = await execJsWithTimeout(win, `(() => {
      function isVisible(el) {
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }
      const brokenHidden = Array.from(document.querySelectorAll('.hidden')).filter(isVisible);
      const overlays = Array.from(document.querySelectorAll('#modal-overlay, .modal-overlay')).filter(isVisible);
      const main = document.getElementById('content') || document.querySelector('main');
      const warnings = [];
      if (brokenHidden.length > 0) {
        warnings.push(brokenHidden.length + ' element(s) have class "hidden" but are still visible — add .hidden { display: none } to CSS');
      }
      if (overlays.length > 0 && main && !main.innerText.trim()) {
        warnings.push('Modal overlay is visible but main content is empty — UI may look blank/blurred to the user');
      }
      const boot = window.__paprBoot
        ? {
            moduleRan: !!window.__paprBoot.moduleRan,
            errors: (window.__paprBoot.errors || []).slice(0, 5),
            phases: window.__paprBoot.phases || {},
          }
        : null;
      if (boot && !boot.moduleRan) {
        warnings.push('Boot watchdog: entry script module has not executed — app code is not running');
      }
      if (boot && boot.errors.length > 0) {
        warnings.push('Boot watchdog errors: ' + boot.errors.join(' | '));
      }
      return {
        brokenHiddenCount: brokenHidden.length,
        visibleOverlayCount: overlays.length,
        mainContentEmpty: main ? !main.innerText.trim() : null,
        warnings,
        boot,
        userWouldSeeBlankUi: brokenHidden.length > 0 || (overlays.length > 0 && main && !main.innerText.trim()),
      };
    })()`, 8000, "snapshot(visualState)");
    let screenshot = null;
    if (includeScreenshot) {
      try {
        screenshot = await captureWebviewScreenshot(win);
      } catch {
        screenshot = null;
      }
    }
    return {
      success: true,
      data: {
        webviewId: id,
        url: win.webContents.getURL(),
        title: win.webContents.getTitle(),
        html: typeof html === "string" ? html.slice(0, maxHtmlChars) : "",
        text: typeof text === "string" ? text.slice(0, maxTextChars) : "",
        visualState,
        ...(screenshot ? { screenshot } : {}),
      },
    };
  }

  if (action === "execute") {
    const script = payload.script;
    if (typeof script !== "string" || script.length === 0) {
      return { success: false, error: "script is required for execute" };
    }
    try {
      const raw = await execJsWithTimeout(
        win,
        wrapWebviewUserScript(script),
        15000,
        "execute",
      );
      if (raw && typeof raw === "object" && raw.__paprExecOk === false) {
        return {
          success: false,
          error: raw.error || "Script failed in preview session",
        };
      }
      const result =
        raw && typeof raw === "object" && raw.__paprExecOk === true
          ? raw.value
          : raw;
      return {
        success: true,
        data: {
          webviewId: id,
          url: win.webContents.getURL(),
          result,
        },
      };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      return { success: false, error: message };
    }
  }

  if (action === "get_console") {
    const limit = Number(payload.limit) || 100;
    const logs = entry.consoleLogs.slice(-limit);
    if (payload.clearAfterRead) {
      entry.consoleLogs.length = 0;
    }
    return { success: true, data: { webviewId: id, logs } };
  }

  if (action === "get_network") {
    const limit = Number(payload.limit) || 100;
    const logs = entry.networkLogs.slice(-limit);
    if (payload.clearAfterRead) {
      entry.networkLogs.length = 0;
    }
    return { success: true, data: { webviewId: id, logs } };
  }

  if (action === "wait_for") {
    const rawTimeout = Number(payload.timeout);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(rawTimeout, 30000)
        : 30000;
    const pollMs = 250;
    const deadline = Date.now() + timeoutMs;

    if (payload.time !== undefined && payload.time !== null) {
      const seconds = Math.min(
        Math.max(Number(payload.time) || 1, 0.1),
        30,
      );
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      return {
        success: true,
        data: { webviewId: id, waited: seconds, unit: "seconds" },
      };
    }

    const hasText =
      typeof payload.text === "string" && payload.text.length > 0;
    const hasTextGone =
      typeof payload.textGone === "string" && payload.textGone.length > 0;
    const hasSelector =
      typeof payload.selector === "string" && payload.selector.length > 0;

    if (!hasText && !hasTextGone && !hasSelector) {
      return {
        success: false,
        error: "wait_for requires text, textGone, selector, or time",
      };
    }

    while (Date.now() < deadline) {
      if (hasText) {
        const found = await win.webContents.executeJavaScript(
          `(function(){var t=${JSON.stringify(payload.text)};return !!(document.body&&document.body.innerText&&document.body.innerText.includes(t));})()`,
        );
        if (found) {
          return {
            success: true,
            data: { webviewId: id, found: payload.text },
          };
        }
      } else if (hasTextGone) {
        const gone = await win.webContents.executeJavaScript(
          `(function(){var t=${JSON.stringify(payload.textGone)};return !(document.body&&document.body.innerText&&document.body.innerText.includes(t));})()`,
        );
        if (gone) {
          return {
            success: true,
            data: { webviewId: id, gone: payload.textGone },
          };
        }
      } else if (hasSelector) {
        const found = await win.webContents.executeJavaScript(
          `(function(){return !!document.querySelector(${JSON.stringify(payload.selector)});})()`,
        );
        if (found) {
          return {
            success: true,
            data: { webviewId: id, found: payload.selector },
          };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    return {
      success: false,
      error: `Preview wait timed out after ${timeoutMs}ms`,
      data: { webviewId: id, url: win.webContents.getURL() },
    };
  }

  return { success: false, error: `Unknown webview action: ${action}` };
}

// Minimal window setup - just load the UI
async function waitForGatewayFullyReady(
  maxAttempts = 120,
  intervalMs = 500,
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ready = await new Promise((resolve) => {
      const req = http.get(`http://localhost:${GATEWAY_PORT}/health`, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body).status === "ok");
          } catch {
            resolve(false);
          }
        });
      });
      req.on("error", () => resolve(false));
      req.setTimeout(3000, () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ready) {
      console.log(`[Electron] Gateway fully ready (attempt ${attempt})`);
      return true;
    }
    if (attempt === 1 || attempt % 10 === 0) {
      console.log(
        `[Electron] Waiting for Gateway routes... (${attempt}/${maxAttempts})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  console.warn("[Electron] Gateway not fully ready — loading UI anyway");
  return false;
}

async function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) {
      mainWindow.show();
    }
    mainWindow.focus();
    return;
  }

  const preloadPath = path.join(__dirname, "preload.cjs");
  console.log(`[Electron] Preload script path: ${preloadPath}`);

  // Platform-specific window configuration
  const isMac = process.platform === "darwin";
  const isWindows = process.platform === "win32";

  const baseConfig = {
    width: 1400,
    height: 900,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: preloadPath,
    },
  };

  // macOS: Use native traffic lights with custom styling
  const macConfig = {
    ...baseConfig,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 16 },
    transparent: true, // Enable window transparency for Liquid Glass
    backgroundColor: "#00000000", // Fully transparent background
    vibrancy: "under-window", // macOS native blur of desktop behind window
    visualEffectState: "active", // Keep blur active even when window loses focus
  };

  // Windows: Use native caption buttons with overlay
  // Windows: Use theme-aware colors for titlebar overlay
  const isDarkMode = nativeTheme.shouldUseDarkColors;
  const windowsConfig = {
    ...baseConfig,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: isDarkMode ? "#1C1C1E" : "#F5F5F7", // Dark or light background based on theme
      symbolColor: isDarkMode ? "#FFFFFF" : "#000000", // White icons in dark, black icons in light
      height: 52, // Match tab bar height
    },
    transparent: false, // Use solid background on Windows
    backgroundColor: isDarkMode ? "#1C1C1E" : "#F5F5F7", // Match titlebar color
    // Enable window resizing
    resizable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
  };

  // Linux: Simple frameless with transparency
  const linuxConfig = {
    ...baseConfig,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
  };

  mainWindow = new BrowserWindow(
    isMac ? macConfig : isWindows ? windowsConfig : linuxConfig
  );

  // Hide default menu
  Menu.setApplicationMenu(null);

  // Update Windows titlebar colors when theme changes
  if (isWindows) {
    nativeTheme.on('updated', () => {
      const isDarkMode = nativeTheme.shouldUseDarkColors;
      mainWindow.setTitleBarOverlay({
        color: isDarkMode ? "#1C1C1E" : "#F5F5F7",
        symbolColor: isDarkMode ? "#FFFFFF" : "#000000",
        height: 52,
      });
    });
  }

  // Enable context menu for text inputs (copy/paste/etc)
  mainWindow.webContents.on('context-menu', (event, params) => {
    const { selectionText, isEditable, inputFieldType } = params;
    
    // Only show menu for editable fields (inputs, textareas) or when text is selected
    if (!isEditable && !selectionText) return;
    
    const menu = Menu.buildFromTemplate([
      ...(selectionText ? [{
        label: 'Copy',
        role: 'copy',
      }] : []),
      ...(isEditable ? [
        {
          label: 'Cut',
          role: 'cut',
          enabled: !!selectionText
        },
        {
          label: 'Paste',
          role: 'paste',
        }
      ] : []),
      ...(isEditable && selectionText ? [
        { type: 'separator' },
        {
          label: 'Select All',
          role: 'selectAll',
        }
      ] : [])
    ]);
    
    menu.popup({ window: mainWindow });
  });


  const uiUrl = IS_PRODUCTION ? `http://localhost:${GATEWAY_PORT}` : UI_DEV_URL;

  const loadStartTime = Date.now();
  if (IS_PRODUCTION) {
    await waitForGatewayFullyReady();
  }
  console.log(`[Electron] Loading UI from: ${uiUrl} at ${new Date(loadStartTime).toISOString()}`);

  // Add error handler for load failures
  mainWindow.webContents.on(
    "did-fail-load",
    (event, errorCode, errorDescription, validatedUrl) => {
      console.error(
        `[Electron] Failed to load UI: ${errorCode} - ${errorDescription}`,
      );
      console.error(`[Electron] Attempted URL: ${validatedUrl || uiUrl}`);
      console.error(
        `[Electron] Is Gateway running? Check port ${GATEWAY_PORT}`,
      );
    },
  );

  // Capture preload script errors (often the cause of blank window)
  mainWindow.webContents.on("preload-error", (event, preloadPath, error) => {
    console.error("[Electron] Preload script error:", preloadPath, error);
  });

  // Capture renderer process crashes
  mainWindow.webContents.on("render-process-gone", (event, details) => {
    console.error("[Electron] Render process gone:", details.reason, details);
  });

  // Forward renderer console to terminal (helps debug when window is blank)
  const openDevTools = process.env.ELECTRON_OPEN_DEVTOOLS === "1";
  if (openDevTools) {
    console.log("[Electron] Opening DevTools (ELECTRON_OPEN_DEVTOOLS=1)");
    mainWindow.webContents.openDevTools();
  }
  mainWindow.webContents.on("console-message", (event, level, message) => {
    const levelName = ["verbose", "info", "warning", "error"][level] || "log";
    if (levelName === "error" || levelName === "warning" || openDevTools) {
      try {
        console.log(`[Renderer ${levelName}]`, message);
      } catch (err) {
        // EPIPE can occur when stdout is disconnected (e.g. launched from GUI)
        if (err?.code !== "EPIPE") throw err;
      }
    }
  });

  // Load UI with retry logic — in dev mode, Vite may not be ready yet
  // when concurrently spawns both processes in parallel.
  const loadUIWithRetry = async (attempt = 1, maxAttempts = 30) => {
    try {
      await mainWindow.loadURL(uiUrl);
      console.log(`[Electron] UI loaded successfully on attempt ${attempt}`);
    } catch (err) {
      const isConnectionError =
        err?.code === "ERR_FAILED" ||
        err?.code === "ERR_CONNECTION_REFUSED" ||
        err?.errno === -2 ||
        err?.errno === -102;

      if (isConnectionError && attempt < maxAttempts) {
        const delayMs = Math.min(500 * attempt, 2000);
        console.log(
          `[Electron] UI not ready yet (${err?.code || "unknown"}), retrying in ${delayMs}ms (attempt ${attempt}/${maxAttempts})...`,
        );
        setTimeout(() => loadUIWithRetry(attempt + 1, maxAttempts), delayMs);
      } else {
        console.error("[Electron] loadURL failed:", err);
      }
    }
  };
  loadUIWithRetry();

  // Track page load timing
  mainWindow.webContents.on('did-start-loading', () => {
    console.log(`[Electron] Page started loading at +${Date.now() - loadStartTime}ms`);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    console.log(`[Electron] Page finished loading at +${Date.now() - loadStartTime}ms`);
  });

  mainWindow.webContents.on('dom-ready', () => {
    console.log(`[Electron] DOM ready at +${Date.now() - loadStartTime}ms`);
  });

  // Intercept window.open() calls from mini-app iframes (target="_blank" links, etc.)
  // and open them in the system default browser instead of a new Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Allow internal gateway URLs to open normally (e.g. webview windows)
    const isInternal =
      url.startsWith(`http://localhost:${GATEWAY_PORT}`) ||
      url.startsWith(`http://127.0.0.1:${GATEWAY_PORT}`);
    if (!isInternal) {
      shell.openExternal(url).catch((err) => {
        console.error(`[Electron] Failed to open external URL: ${url}`, err);
      });
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  // Keep DevTools development-only, or when ELECTRON_OPEN_DEVTOOLS=1 for debugging
  if (!IS_PRODUCTION || openDevTools) {
    mainWindow.webContents.openDevTools();
  }

  // Handle window close button
  // Windows: Close button should quit the app (standard behavior)
  // macOS: Close button should hide the window (app stays in dock)
  mainWindow.on("close", (event) => {
    if (process.platform === "darwin") {
      // During Cmd+Q / app.quit(), allow destroy() to proceed — don't intercept
      if (isQuitting) {
        return;
      }
      // macOS: Hide window but keep app running (standard macOS behavior)
      event.preventDefault();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
      }
    }
    // Windows/Linux: Let the window close normally, which triggers app.quit()
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// ---------------------------------------------------------------------------
//  Gateway Process Supervisor
//
//  Manages the Gateway subprocess lifecycle with:
//  - Auto-restart with exponential backoff
//  - Circuit breaker (max 5 restarts in 5 minutes)
//  - HTTP health probes (ping /health every 10s)
//  - Tiered user notifications (silent → banner → dialog)
// ---------------------------------------------------------------------------

function readActiveWorkspacePointerOrgId() {
  return readActiveWorkspacePointer()?.organizationId;
}

function readActiveWorkspacePointer() {
  try {
    const fs = require("fs");
    const pathMod = require("path");
    const osMod = require("os");
    const pointerPath = pathMod.join(
      osMod.homedir(),
      PAPR_BASE_DIRNAME,
      ".active-workspace.json",
    );
    if (!fs.existsSync(pointerPath)) {
      return undefined;
    }
    const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf-8"));
    if (
      typeof pointer?.organizationId !== "string" ||
      typeof pointer?.namespaceId !== "string"
    ) {
      return undefined;
    }
    return pointer;
  } catch {
    return undefined;
  }
}

function paprApiKeyMatchesNamespaceBound(apiKey, organizationId, namespaceId) {
  const trimmed = apiKey.trim();
  const prefix = `sk-org-${organizationId}-namespace-${namespaceId}-`;
  if (trimmed.startsWith(prefix)) {
    return true;
  }
  const match = trimmed.match(/^sk-org-([^-]+)-namespace-([^-]+)(?:-.+)?$/);
  if (!match) {
    // Legacy keys omit embedded namespace — trust vault slot / GraphQL binding.
    return true;
  }
  return match[2] === namespaceId;
}

function paprApiKeyMatchesActiveWorkspace(apiKey) {
  const trimmed = apiKey.trim();
  const match = trimmed.match(/^sk-org-([^-]+)-namespace-([^-]+)(?:-.+)?$/);
  if (!match) {
    return false;
  }

  const orgId = process.env.PAPR_ORG_ID?.trim();
  const namespaceId = process.env.PAPR_NAMESPACE_ID?.trim();
  if (orgId && namespaceId) {
    return paprApiKeyMatchesNamespaceBound(apiKey, orgId, namespaceId);
  }

  const pointer = readActiveWorkspacePointer();
  if (!pointer) {
    return true;
  }

  return paprApiKeyMatchesNamespaceBound(
    apiKey,
    pointer.organizationId,
    pointer.namespaceId,
  );
}

// Pure logic functions — imported from separate file for unit testing
const {
  calculateBackoff,
  isCircuitBroken,
  pruneTimestamps,
  getNotificationType,
  shouldKillProcess,
  parseHealthResponse,
  getHealthObservation,
  shouldKillUnhealthyGateway,
  parseGatewaySyncBusyState,
  isGatewaySyncBusyGraceActive,
  selectOrphanPidsToKill,
  isOwnGatewayProcess,
  isValidTransition,
} = require("./supervisor-logic.cjs");

class GatewayProcessSupervisor {
  constructor(options) {
    this.gatewayScript = options.gatewayScript;
    this.gatewayArgs = options.gatewayArgs ?? [];
    this.electronNodePath = options.electronNodePath;
    this.gatewayEnv = options.gatewayEnv;
    this.readActiveWorkspaceEnv = options.readActiveWorkspaceEnv ?? null;
    this.port = options.port;
    this.customKeysStorage = options.customKeysStorage;
    this.settingsStorage = options.settingsStorage ?? null;
    this.getActiveOrganizationId = options.getActiveOrganizationId;

    // State
    this.state = "stopped";
    this.process = null;
    this.restartCount = 0;
    this.restartTimestamps = [];
    this.healthCheckTimer = null;
    this.healthFailures = 0;
    this.hasEverBeenHealthy = false;
    this.gatewayReadyNotified = false;
    // Last status pushed to the renderer, so a renderer that reloaded after the
    // push can ask for it. Every notification here is one-shot and latched.
    this.lastStatus = null;
    this.backoffTimer = null;
    this.isStopping = false;

    // Config
    this.BACKOFF_BASE_MS = 500;
    this.BACKOFF_MAX_MS = 30000;
    this.CIRCUIT_BREAKER_MAX = 5;
    this.CIRCUIT_BREAKER_WINDOW_MS = 5 * 60 * 1000;
    this.HEALTH_INTERVAL_MS = 10000;
    this.HEALTH_FAILURE_THRESHOLD = 8;
    this.HEALTH_REQUEST_TIMEOUT_MS = 30000;
    this.SILENT_RESTART_THRESHOLD = 2;
    this.BANNER_RESTART_THRESHOLD = 4;
  }

  getProcess() {
    return this.process;
  }

  _transitionTo(newState) {
    if (!isValidTransition(this.state, newState)) {
      console.warn(`[Supervisor] Invalid transition: ${this.state} → ${newState}`);
      return;
    }
    console.log(`[Supervisor] ${this.state} → ${newState}`);
    this.state = newState;
  }

  async start() {
    this.isStopping = false;
    this.gatewayReadyNotified = false;
    this._transitionTo("starting");
    this._sendStatusToRenderer("starting", "Gateway is starting...");
    this._killOrphans();
    this._spawnProcess();
    await this._waitForReady();
    if (this.isStopping) return;
    this._transitionTo("running");
    this._startHealthCheck();
  }

  async stop() {
    this.isStopping = true;
    this._stopHealthCheck();
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
    if (this.process && !this.process.killed) {
      const pid = this.process.pid;
      console.log("[Supervisor] Stopping Gateway process (PID: %s)...", pid);
      try {
        // Send SIGTERM for graceful shutdown
        this.process.kill("SIGTERM");
        
        // Wait for process to exit gracefully (up to 3 seconds)
        await new Promise((resolve) => {
          let attempts = 0;
          const checkInterval = setInterval(() => {
            attempts++;
            if (!this.process || this.process.killed) {
              clearInterval(checkInterval);
              console.log("[Supervisor] Gateway stopped gracefully");
              resolve();
            } else if (attempts >= 30) { // 30 * 100ms = 3 seconds
              clearInterval(checkInterval);
              console.log("[Supervisor] Gateway didn't stop gracefully, force killing...");
              if (this.process && !this.process.killed) {
                this.process.kill("SIGKILL");
              }
              resolve();
            }
          }, 100);
        });
      } catch (error) {
        console.warn("[Supervisor] Error stopping Gateway:", error.message);
      }
      this.process = null;
      gatewayProcess = null;
    }
    this._transitionTo("stopped");
  }

  /** PIDs we must never SIGKILL while clearing the port. */
  _protectedPids() {
    return [process.pid, process.ppid, this.process?.pid].filter(Boolean);
  }

  /** Listening PIDs on the gateway port. Listeners only — a client socket is not an orphan. */
  _findPortListeners() {
    try {
      if (process.platform === "win32") {
        const output = execSync(`netstat -ano | findstr :${this.port}`, {
          encoding: "utf8",
          timeout: 5000,
        });
        // findstr matches any state; keep only LISTENING rows.
        const listening = output
          .split(/\r?\n/)
          .map((line) => line.match(/LISTENING\s+(\d+)/))
          .filter(Boolean)
          .map((match) => match[1])
          .join("\n");
        return selectOrphanPidsToKill(listening, this._protectedPids());
      }
      const output = execSync(`lsof -ti:${this.port} -sTCP:LISTEN`, {
        encoding: "utf8",
        timeout: 5000,
      });
      return selectOrphanPidsToKill(output, this._protectedPids());
    } catch {
      // Non-zero exit means nothing matched — that is the healthy case.
      return [];
    }
  }

  _killOrphans() {
    try {
      console.log("[Supervisor] Checking for orphaned Gateway processes...");

      const pids = this._findPortListeners();
      if (pids.length === 0) {
        return;
      }

      console.log(
        `[Supervisor] Found ${pids.length} listener(s) on port ${this.port}: ${pids.join(", ")}`,
      );

      for (const pid of pids) {
        // Only our own leftover gateway. Another app on this port (e.g. the packaged Papr Work
        // while a dev build starts) is not an orphan: killing it quits that app.
        const command = this._processCommand(pid);
        if (!isOwnGatewayProcess(command, this.gatewayScript)) {
          console.warn(
            `[Supervisor] Port ${this.port} is used by another app (PID ${pid}: ${(command || "unknown").slice(0, 160)}). ` +
              "Not killing it; set GATEWAY_PORT to run this build alongside it.",
          );
          continue;
        }
        try {
          if (process.platform === "win32") {
            execSync(`taskkill /PID ${pid} /F`, { timeout: 5000 });
          } else {
            execSync(`kill -9 ${pid}`, { timeout: 5000 });
          }
          console.log(`[Supervisor] Killed orphaned process ${pid}`);
        } catch (killErr) {
          console.warn(`[Supervisor] Failed to kill PID ${pid}:`, killErr.message);
        }
      }

      // Spawning before the port is actually released just trades a self-kill for
      // an EADDRINUSE crash loop, so confirm it drained before returning.
      const freed = this._waitForPortFree();
      console.log(
        freed
          ? "[Supervisor] Orphaned processes cleanup complete"
          : `[Supervisor] Port ${this.port} still held after cleanup — spawning anyway`,
      );
    } catch (error) {
      console.warn("[Supervisor] Cleanup warning:", error.message);
    }
  }

  /** The command line of a PID, or null if it can't be read. */
  _processCommand(pid) {
    try {
      if (process.platform === "win32") {
        return execSync(
          `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine"`,
          { encoding: "utf8", timeout: 5000 },
        ).trim();
      }
      return execSync(`ps -p ${Number(pid)} -o command=`, { encoding: "utf8", timeout: 5000 }).trim();
    } catch {
      return null;
    }
  }

  /** Poll until no listener holds the port. Bounded so startup can never hang here. */
  _waitForPortFree(timeoutMs = 2000, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this._findPortListeners().length === 0) {
        return true;
      }
      if (Date.now() + intervalMs >= deadline) {
        return false;
      }
      // _killOrphans is synchronous and runs before spawn, so block the thread
      // rather than spinning it — SIGKILL'd sockets usually drain in one tick.
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        intervalMs,
      );
    }
  }

  _resolveSpawnEnv() {
    const workspaceEnv =
      typeof this.readActiveWorkspaceEnv === "function"
        ? this.readActiveWorkspaceEnv()
        : {};
    return { ...this.gatewayEnv, ...workspaceEnv };
  }

  _spawnProcess() {
    console.log(`[Supervisor] Starting Gateway on port ${this.port}...`);
    console.log(
      `[Supervisor] Gateway spawn: ${this.electronNodePath} ${this.gatewayScript} ${this.gatewayArgs.join(" ")}`.trim(),
    );

    const spawnEnv = this._resolveSpawnEnv();

    this.process = spawn(
      this.electronNodePath,
      [this.gatewayScript, ...this.gatewayArgs],
      {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      env: spawnEnv,
      },
    );

    this.hasEverBeenHealthy = false;
    this.healthFailures = 0;
    this.gatewayReadyNotified = false;
    this._sendStatusToRenderer("starting", "Gateway is starting...");

    // Update module-level reference for backward compatibility
    gatewayProcess = this.process;
    if (setGatewayProcess) {
      setGatewayProcess(this.process);
    }

    this._setupIpcHandlers();

    this.process.on("error", (err) => this._onProcessError(err));
    this.process.on("exit", (code) => this._onProcessExit(code));
  }

  _setupIpcHandlers() {
    const proc = this.process;
    const storage = this.customKeysStorage;
    const settings = this.settingsStorage;

    proc.on("message", async (msg) => {
      // Guard: if process was replaced during async handling, skip
      if (proc !== this.process) return;

      if (isRequestKeysMessage(msg)) {
        // Paired with the gateway's "Slow key IPC: Nms round trip" line. Together
        // they localise a stall: a long round trip against a short handler means
        // the message sat in this process's queue rather than being slow to serve,
        // i.e. main's event loop was blocked by something else entirely.
        const handlerStartedAt = Date.now();
        console.log("[Electron] Gateway requested keys:", msg.keys);

        const resolvedKeys = {};
        for (const keyName of msg.keys || []) {
          try {
            if (keyName === "PAPR_API_KEY" && resolveActivePaprApiKey) {
              let value = await resolveActivePaprApiKey(storage);
              if (
                !value &&
                ensureActiveNamespaceApiKey &&
                settings
              ) {
                console.log(
                  "[Electron] PAPR_API_KEY missing for active workspace — syncing namespace key…",
                );
                value = await ensureActiveNamespaceApiKey(storage, settings);
              }
              if (value) {
                const pointer = readActiveWorkspacePointer();
                const boundOk =
                  !pointer ||
                  paprApiKeyMatchesNamespaceBound(
                    value,
                    pointer.organizationId,
                    pointer.namespaceId,
                  );
                if (boundOk) {
                  resolvedKeys[keyName] = value;
                  console.log(`[Electron]   ✓ Resolved ${keyName}`);
                } else {
                  console.warn(
                    "[Electron]   ✗ PAPR_API_KEY resolved with wrong namespace scope — omitting",
                  );
                }
              } else {
                const envFallback = process.env[keyName];
                if (
                  envFallback &&
                  paprApiKeyMatchesActiveWorkspace(envFallback)
                ) {
                  resolvedKeys[keyName] = envFallback;
                  console.log(`[Electron]   ✓ Resolved ${keyName} from env fallback`);
                } else if (envFallback) {
                  console.warn(
                    "[Electron]   ✗ Ignoring PAPR_API_KEY env fallback — wrong namespace for active workspace",
                  );
                } else {
                  console.log(`[Electron]   ✗ Key ${keyName} not found`);
                }
              }
              continue;
            }

            const value = await storage.getKeyByName(keyName);
            if (value !== null) {
              if (
                keyName === "PAPR_API_KEY" &&
                !paprApiKeyMatchesActiveWorkspace(value)
              ) {
                console.warn(
                  "[Electron]   ✗ PAPR_API_KEY in keychain is for a different namespace — omitting until sync completes",
                );
              } else {
                resolvedKeys[keyName] = value;
                console.log(`[Electron]   ✓ Resolved ${keyName}`);
              }
            } else {
              const envFallback = process.env[keyName];
              if (
                envFallback &&
                (keyName !== "PAPR_API_KEY" ||
                  paprApiKeyMatchesActiveWorkspace(envFallback))
              ) {
                resolvedKeys[keyName] = envFallback;
                console.log(`[Electron]   ✓ Resolved ${keyName} from env fallback`);
              } else if (envFallback && keyName === "PAPR_API_KEY") {
                console.warn(
                  "[Electron]   ✗ Ignoring PAPR_API_KEY env fallback — wrong namespace for active workspace",
                );
              } else {
                console.log(`[Electron]   ✗ Key ${keyName} not found`);
              }
            }
          } catch (error) {
            console.error(`[Electron]   ✗ Error resolving ${keyName}:`, error);
          }
        }

        // Include OAuth tokens if available
        const oauthTokens = {};
        try {
          const { getOAuthTokenStorage } =
            await import("../../dist/electron/electron/ipc/oauth.js");
          const oauthStorage = getOAuthTokenStorage();

          if (oauthStorage) {
            // The gateway prefers OAuth whenever a token is present, so honouring
            // an "API key" choice means withholding the token here. Sending it and
            // filtering downstream would silently lose to that precedence.
            const prefersApiKey = (provider) =>
              settings?.getProviderAuthPreference?.(provider) === "apiKey";

            const openaiToken = oauthStorage.getTokenByProvider("openai");
            if (prefersApiKey("openai")) {
              console.log(
                "[Electron]   ↷ OpenAI OAuth withheld — user chose API key",
              );
            } else if (openaiToken && !oauthStorage.isTokenExpired(openaiToken)) {
              oauthTokens.openai = {
                accessToken: openaiToken.accessToken,
                expiresAt: openaiToken.expiresAt,
              };
              console.log("[Electron]   ✓ OpenAI OAuth token available");
            }

            const claudeToken = oauthStorage.getTokenByProvider("anthropic");
            if (prefersApiKey("anthropic")) {
              console.log(
                "[Electron]   ↷ Claude OAuth withheld — user chose API key",
              );
            } else if (claudeToken && !oauthStorage.isTokenExpired(claudeToken)) {
              console.log(`[Electron]   Claude OAuth token details: length=${claudeToken.accessToken.length}, prefix=${claudeToken.accessToken.substring(0, 30)}...`);
              oauthTokens.anthropic = {
                accessToken: claudeToken.accessToken,
                expiresAt: claudeToken.expiresAt,
              };
              console.log("[Electron]   ✓ Claude OAuth token available");
            } else {
              if (!claudeToken) {
                console.log("[Electron]   ✗ No Claude OAuth token found");
              } else {
                console.log("[Electron]   ✗ Claude OAuth token expired");
              }
            }
          }
        } catch (error) {
          console.error("[Electron] Failed to load OAuth tokens:", error);
        }

        const handlerMs = Date.now() - handlerStartedAt;
        if (handlerMs >= 250) {
          console.warn(
            `[Electron] Slow key resolution: handled in ${handlerMs}ms`,
          );
        }

        if (proc === this.process) {
          proc.send({
            type: "KEYS_RESPONSE",
            requestId: msg.requestId,
            keys: resolvedKeys,
            // Always send (possibly {}) so gateway clears stale oauth cache when tokens are missing/expired
            oauthTokens,
          });
        }
      } else if (isRequestPermissionMessage(msg)) {
        console.log("[Electron] Gateway requested permission:", msg.request);
        try {
          if (!requestPermissionFromGateway) {
            throw new Error("Permission IPC module not initialized");
          }
          const response = await requestPermissionFromGateway(msg.request);
          if (proc === this.process) {
            proc.send({ type: "PERMISSION_RESPONSE", requestId: msg.requestId, response });
          }
        } catch (error) {
          console.error("[Electron]   ✗ Error requesting permission:", error);
          if (proc === this.process) {
            proc.send({ type: "PERMISSION_RESPONSE", requestId: msg.requestId, response: { approved: false } });
          }
        }
      } else if (isRequestWebviewTestMessage(msg)) {
        try {
          const response = await handleWebviewTestRequest(msg.request);
          if (proc === this.process) {
            proc.send({ type: "WEBVIEW_TEST_RESPONSE", requestId: msg.requestId, response });
          }
        } catch (error) {
          if (proc === this.process) {
            proc.send({
              type: "WEBVIEW_TEST_RESPONSE",
              requestId: msg.requestId,
              response: { success: false, error: error instanceof Error ? error.message : String(error) },
            });
          }
        }
      } else if (
        msg &&
        msg.type === "FORCE_OAUTH_REFRESH" &&
        typeof msg.requestId === "string" &&
        (msg.provider === "anthropic" || msg.provider === "openai")
      ) {
        // The provider refused a subscription token that has not expired
        // (renewed elsewhere, e.g. by Claude Code). Renew it now so the turn
        // that hit the 401 can carry on (gateway keyResolver.forceOAuthRefreshViaIPC).
        let response;
        try {
          const { forceRefreshOAuthToken } =
            await import("../../dist/electron/electron/ipc/oauth.js");
          const result = await forceRefreshOAuthToken(
            msg.provider,
            typeof msg.rejectedToken === "string" ? msg.rejectedToken : undefined,
          );
          response = { success: result.success, accessToken: result.accessToken, error: result.error };
        } catch (error) {
          response = { success: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (proc === this.process) {
          proc.send({ type: "FORCE_OAUTH_REFRESH_RESPONSE", requestId: msg.requestId, response });
        }
      } else if (msg && msg.type === "REQUEST_APP_DEMO_RENDER" && typeof msg.requestId === "string") {
        // App preview video: record the agent-written scene to MP4 (offscreen + WebCodecs).
        let response;
        try {
          const r = msg.request || {};
          const demos = path.resolve(path.dirname(String(r.videoPath || "")));
          const stillPaths = Array.isArray(r.stills) ? r.stills.map((x) => x && x.path) : [];
          const composePaths = Array.isArray(r.compose) ? r.compose.flatMap((x) => [x && x.raw, x && x.path]) : [];
          const ok = [r.scenePath, r.videoPath, r.posterPath, ...stillPaths, ...composePaths].every(
            (f) => typeof f === "string" && path.resolve(path.dirname(f)) === demos && path.basename(demos) === "demos",
          );
          if (!ok) throw new Error("invalid demo paths");
          response = { success: true, data: await renderAppDemoVideo(r) };
        } catch (error) {
          response = { success: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (proc === this.process) {
          proc.send({ type: "APP_DEMO_RENDER_RESPONSE", requestId: msg.requestId, response });
        }
      } else if (isRequestPlatformBrowserMessage(msg)) {
        try {
          const response = await handlePlatformBrowserRequest(msg.request);
          if (proc === this.process) {
            proc.send({
              type: "PLATFORM_BROWSER_RESPONSE",
              requestId: msg.requestId,
              response,
            });
          }
        } catch (error) {
          if (proc === this.process) {
            proc.send({
              type: "PLATFORM_BROWSER_RESPONSE",
              requestId: msg.requestId,
              response: {
                success: false,
                error: error instanceof Error ? error.message : String(error),
              },
            });
          }
        }
      } else if (msg && msg.type === "REFRESH_PAPR_API_KEY" && typeof msg.requestId === "string") {
        // Gateway got 401 for the stored key (rotated server-side). Re-run the
        // startup sync: authenticates with the Auth0/Parse session, stores the
        // new key and pushes it to the gateway before we reply.
        const reply = (body) => {
          if (proc === this.process && proc.connected) {
            proc.send({ type: "REFRESH_PAPR_API_KEY_RESULT", requestId: msg.requestId, ...body });
          }
        };
        try {
          if (!ensureActiveNamespaceApiKey || !resolveActivePaprApiKey) {
            reply({ ok: false, error: "Papr login module not loaded" });
          } else {
            const before = (await resolveActivePaprApiKey(storage))?.trim() || "";
            const after = (
              await ensureActiveNamespaceApiKey(storage, settings, { refreshFromParse: true })
            )?.trim() || "";
            console.log(`[Electron] PAPR_API_KEY refresh after 401: ${after && after !== before ? "new key" : "unchanged"}`);
            reply({ ok: !!after, changed: !!after && after !== before });
          }
        } catch (error) {
          // Key revoked and only a fresh sign-in may mint a new one: tell the
          // person once instead of retrying a dead key in the background.
          const signInRequired = !!error && error.code === "PAPR_SIGN_IN_REQUIRED";
          if (signInRequired) notifyPaprSignInRequired();
          reply({ ok: false, signInRequired, error: error instanceof Error ? error.message : String(error) });
        }
      } else if (msg.type === "CUSTOM_KEYS_LIST") {
        try {
          const organizationId = this.getActiveOrganizationId?.()?.trim();
          if (organizationId && storage?.ensureOrganizationVault) {
            await storage.ensureOrganizationVault(organizationId);
          }
          const keys = await storage.listKeys();
          //console.log(`[Electron] Loaded ${keys.length} keys from storage:`, keys.map(k => k.name));
          if (proc === this.process) {
            proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId, keys });
            //console.log(`[Electron] Sent CUSTOM_KEYS_RESPONSE with ${keys.length} keys`);
          }
        } catch (error) {
          console.error("[Electron] custom-keys:list error:", error);
          if (proc === this.process) proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId, error: error instanceof Error ? error.message : String(error) });
        }
      } else if (msg.type === "CUSTOM_KEYS_GET_BY_NAME") {
        try {
          const organizationId = this.getActiveOrganizationId?.()?.trim();
          if (organizationId && storage?.ensureOrganizationVault) {
            await storage.ensureOrganizationVault(organizationId);
          }
          const value = await storage.getKeyByName(msg.name);
          const found = value ? "found" : "not found";
          const preview = value ? `${value.substring(0, 10)}...` : "null";
          //console.log(`[Electron] Key "${msg.name}" ${found} (preview: ${preview})`);
          if (proc === this.process) {
            proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId, value });
            //console.log(`[Electron] Sent CUSTOM_KEYS_RESPONSE with value ${found}`);
          }
        } catch (error) {
          console.error("[Electron] custom-keys:get-by-name error:", error);
          if (proc === this.process) proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId, error: error instanceof Error ? error.message : String(error) });
        }
      } else if (msg.type === "CUSTOM_KEYS_ADD") {
        try {
          const key = await storage.addKey(msg.input);
          if (proc === this.process) proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId, key });
        } catch (error) {
          console.error("[Electron] custom-keys:add error:", error);
          if (proc === this.process) proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId, error: error instanceof Error ? error.message : String(error) });
        }
      } else if (msg.type === "CUSTOM_KEYS_DELETE") {
        try {
          await storage.deleteKey(msg.keyId);
          if (proc === this.process) proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId });
        } catch (error) {
          console.error("[Electron] custom-keys:delete error:", error);
          if (proc === this.process) proc.send({ type: "CUSTOM_KEYS_RESPONSE", requestId: msg.requestId, error: error instanceof Error ? error.message : String(error) });
        }
      } else if (msg.type === "CUSTOM_KEYS_SYNC_SHARED") {
        try {
          const organizationId = this.getActiveOrganizationId?.()?.trim();
          if (organizationId && storage?.ensureOrganizationVault) {
            await storage.ensureOrganizationVault(organizationId);
          }
          const result = await storage.syncSharedMirrors(msg.keys ?? []);
          if (proc === this.process) {
            proc.send({
              type: "CUSTOM_KEYS_RESPONSE",
              requestId: msg.requestId,
              result,
            });
          }
        } catch (error) {
          console.error("[Electron] custom-keys:sync-shared error:", error);
          if (proc === this.process) {
            proc.send({
              type: "CUSTOM_KEYS_RESPONSE",
              requestId: msg.requestId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } else if (msg.type === "CUSTOM_KEYS_RECONCILE_SHARE") {
        try {
          const organizationId = this.getActiveOrganizationId?.()?.trim();
          if (organizationId && storage?.ensureOrganizationVault) {
            await storage.ensureOrganizationVault(organizationId);
          }
          const reconcileResult = await storage.reconcileShareSyncResult({
            conflicts: msg.conflicts ?? [],
            syncedNames: msg.syncedNames ?? [],
          });
          if (proc === this.process) {
            proc.send({
              type: "CUSTOM_KEYS_RESPONSE",
              requestId: msg.requestId,
              reconcileResult,
            });
          }
        } catch (error) {
          console.error("[Electron] custom-keys:reconcile-share error:", error);
          if (proc === this.process) {
            proc.send({
              type: "CUSTOM_KEYS_RESPONSE",
              requestId: msg.requestId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    });
  }

  _onProcessError(err) {
    console.error("[Supervisor] Gateway failed to start:", err);
  }

  _onProcessExit(code) {
    console.log(`[Supervisor] Gateway exited with code: ${code}`);
    this._stopHealthCheck();
    this.process = null;
    gatewayProcess = null;

    if (this.isStopping) return;

    this._scheduleRestart();
  }

  _scheduleRestart() {
    const now = Date.now();
    this.restartTimestamps.push(now);
    this.restartTimestamps = pruneTimestamps(this.restartTimestamps, now, this.CIRCUIT_BREAKER_WINDOW_MS);

    if (isCircuitBroken(this.restartTimestamps, now, this.CIRCUIT_BREAKER_WINDOW_MS, this.CIRCUIT_BREAKER_MAX)) {
      // Force state to backoff first so backoff→failed is valid
      if (this.state === "running" || this.state === "starting") {
        this.state = "backoff";
        console.log(`[Supervisor] ${this.state} → backoff (forced for circuit breaker)`);
      }
      this._transitionTo("failed");
      this._notifyUser("circuit_broken");
      return;
    }

    this.restartCount++;
    const delay = calculateBackoff(this.restartCount - 1, this.BACKOFF_BASE_MS, this.BACKOFF_MAX_MS);

    console.log(`[Supervisor] Scheduling restart #${this.restartCount} in ${delay}ms`);

    // Transition to backoff
    if (this.state !== "backoff") {
      if (this.state === "running" || this.state === "starting") {
        this._transitionTo("backoff");
      }
    }

    this._notifyUser(this.restartCount);

    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null;
      if (this.isStopping) return;
      this._performRestart();
    }, delay);
  }

  async _performRestart() {
    this.gatewayReadyNotified = false;
    this._transitionTo("starting");
    this._sendStatusToRenderer("restarting", "Gateway is restarting...");
    this._killOrphans();
    this._spawnProcess();
    await this._waitForReady();
    if (this.isStopping) return;
    this._transitionTo("running");
    this.restartCount = 0; // Reset on successful start
    this._startHealthCheck();

    // Notify UI that gateway is fully ready (legacy "running" kept for compat)
    this._sendStatusToRenderer("ready", "Gateway is ready");
    this._sendStatusToRenderer("running", "Gateway reconnected");
  }

  /** Restart gateway after workspace pointer change (Electron-side recovery). */
  async restartForWorkspaceSwitch() {
    if (this.isStopping) {
      return;
    }
    console.log("[Supervisor] Restarting gateway for workspace switch recovery...");
    this._stopHealthCheck();
    if (this.process && !this.process.killed) {
      try {
        this.process.kill("SIGTERM");
      } catch {
        // Process may already be exiting
      }
      await new Promise((resolve) => {
        let attempts = 0;
        const timer = setInterval(() => {
          attempts++;
          if (!this.process || this.process.killed || attempts >= 30) {
            clearInterval(timer);
            resolve();
          }
        }, 100);
      });
      this.process = null;
      gatewayProcess = null;
    }
    await this._performRestart();
  }

  _readSyncBusyGraceHealth() {
    try {
      const fs = require("fs");
      const env =
        typeof this.readActiveWorkspaceEnv === "function"
          ? this.readActiveWorkspaceEnv()
          : null;
      const paprHome = env?.PAPR_HOME;
      if (!paprHome) {
        return null;
      }
      const busyPath = path.join(
        paprHome,
        "data",
        ".gateway-sync-busy.json",
      );
      if (!fs.existsSync(busyPath)) {
        return null;
      }
      const state = parseGatewaySyncBusyState(
        fs.readFileSync(busyPath, "utf8"),
      );
      if (!isGatewaySyncBusyGraceActive(state)) {
        return null;
      }
      return { alive: true, ready: false, syncBusy: true };
    } catch {
      return null;
    }
  }

  _startHealthCheck() {
    this.healthFailures = 0;
    this._stopHealthCheck();
    this.healthCheckTimer = setInterval(() => {
      const observedProcess = this.process;
      let settled = false;
      const report = (health, requestOutcome = "response") => {
        if (settled || this.process !== observedProcess) return;
        settled = true;
        this._onHealthCheckResult(health, requestOutcome);
      };
      const req = http.get(`http://localhost:${this.port}/health`, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          const health = parseHealthResponse(body);
          report(health);
        });
      });
      req.on("error", () => {
        const busyGrace = this._readSyncBusyGraceHealth();
        report(busyGrace ?? { alive: false, ready: false }, "error");
      });
      req.setTimeout(this.HEALTH_REQUEST_TIMEOUT_MS, () => {
        const busyGrace = this._readSyncBusyGraceHealth();
        // Record the timeout before destroy emits a secondary socket error.
        report(busyGrace ?? { alive: false, ready: false }, "timeout");
        req.destroy();
      });
    }, this.HEALTH_INTERVAL_MS);
  }

  _stopHealthCheck() {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
  }

  _onHealthCheckResult(health, requestOutcome = "response") {
    const observation = getHealthObservation(health, requestOutcome, this.lastDiagnosticHealthFailed);
    if (observation) {
      const event = {
        id: `${this.process?.pid}:${Date.now()}:${++this.healthObservationSequence || (this.healthObservationSequence = 1)}`,
        timestamp: new Date().toISOString(), ...observation,
        gatewayPid: this.process?.pid,
      };
      if (this.process?.connected) this.process.send({ type: "HEALTH_OBSERVATION", event }, () => {});
    }
    this.lastDiagnosticHealthFailed = observation?.status === "failed";
    if (health.ready) {
      this.hasEverBeenHealthy = true;
      if (!this.gatewayReadyNotified) {
        this.gatewayReadyNotified = true;
        this._sendStatusToRenderer("ready", "Gateway is ready");
      }
    }

    const result = shouldKillUnhealthyGateway(
      this.healthFailures,
      health,
      this.hasEverBeenHealthy,
      this.HEALTH_FAILURE_THRESHOLD,
    );
    this.healthFailures = result.newCount;

    if (result.shouldKill) {
      console.error(`[Supervisor] Health check failed ${this.HEALTH_FAILURE_THRESHOLD} times, killing gateway`);
      this._stopHealthCheck();
      if (this.process) {
        this.process.kill("SIGKILL");
        // _onProcessExit will handle restart scheduling
      }
    } else if (health.syncBusy && requestOutcome !== "response") {
      console.log(
        `[Supervisor] Health request ${requestOutcome === "timeout" ? "timed out" : "failed"} during sync — restart grace active`,
      );
    } else if (!health.alive && this.hasEverBeenHealthy) {
      const lagSuffix =
        typeof health.eventLoopLagMs === "number"
          ? `, last eventLoopLagMs=${health.eventLoopLagMs}`
          : "";
      console.warn(
        `[Supervisor] Health check failed (${this.healthFailures}/${this.HEALTH_FAILURE_THRESHOLD})${lagSuffix}`,
      );
    } else if (health.alive && !health.ready) {
      console.log("[Supervisor] Gateway still starting (services loading)...");
    }
  }

  _notifyUser(restartCountOrEvent) {
    if (restartCountOrEvent === "circuit_broken") {
      // Show modal dialog
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const options = {
        type: "error",
        title: "Gateway Failed",
        message: "The Gateway process has failed repeatedly and cannot recover.",
        detail: "The internal service that powers Paprwork has crashed multiple times. You can try restarting it, or quit the application.",
        buttons: ["Restart", "Quit"],
        defaultId: 0,
        cancelId: 1,
      };

      const showDialog = win
        ? dialog.showMessageBox(win, options)
        : dialog.showMessageBox(options);

      showDialog.then(({ response }) => {
        if (response === 0) {
          // Reset and try again
          this.restartTimestamps = [];
          this.restartCount = 0;
          this.state = "failed"; // Ensure we can transition failed→starting
          this._performRestart();
        } else {
          app.quit();
        }
      });
      return;
    }

    const count = restartCountOrEvent;
    const type = getNotificationType(count, this.SILENT_RESTART_THRESHOLD, this.BANNER_RESTART_THRESHOLD);

    if (type === "silent") {
      console.log(`[Supervisor] Silent restart #${count}`);
      return;
    }

    if (type === "banner") {
      this._sendStatusToRenderer("restarting", `Gateway is restarting (attempt ${count})...`);
    }
  }

  _sendStatusToRenderer(status, message) {
    // Recorded before the send, and regardless of whether a window is there to
    // receive it: the case this exists for is a renderer that was not listening.
    this.lastStatus = { status, message };
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("gateway:status", { status, message });
    }
  }

  /** The last status pushed, for a renderer that missed the push. */
  getLastStatus() {
    return this.lastStatus;
  }

  _waitForReady(maxAttempts = 240, intervalMs = 500) {
    return new Promise((resolve) => {
      let attempts = 0;
      let resolved = false;
      let startingNotified = false;

      const check = setInterval(() => {
        if (this.isStopping) {
          clearInterval(check);
          resolve();
          return;
        }
        attempts++;
        const observedProcess = this.process;
      let settled = false;
      const report = (health) => {
        if (settled || this.process !== observedProcess) return;
        settled = true;
        this._onHealthCheckResult(health);
      };
      const req = http.get(`http://localhost:${this.port}/health`, (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => {
            if (resolved) return;
            const health = parseHealthResponse(body);
            if (health.alive && !health.ready && !startingNotified) {
              startingNotified = true;
              this._sendStatusToRenderer("starting", "Gateway is starting...");
            }
            if (health.ready) {
              resolved = true;
              clearInterval(check);
              this.gatewayReadyNotified = true;
              this._sendStatusToRenderer("ready", "Gateway is ready");
              console.log("[Supervisor] Gateway is ready (health probe)");
              resolve();
            } else if (attempts >= maxAttempts) {
              resolved = true;
              clearInterval(check);
              console.error(
                `[Supervisor] Gateway failed to become ready after ${maxAttempts} attempts (alive=${health.alive}, ready=${health.ready})`,
              );
              if (health.alive) {
                this._sendStatusToRenderer(
                  "starting",
                  "Gateway is still starting (slow load)...",
                );
              }
              resolve();
            } else if (health.alive && attempts % 10 === 0) {
              console.log(
                `[Supervisor] Waiting for Gateway ready... (${attempts}/${maxAttempts})`,
              );
            } else if (!health.alive) {
              console.log(`[Supervisor] Waiting for Gateway... (${attempts}/${maxAttempts})`);
            }
          });
        });
        req.on("error", () => {
          if (resolved) return;
          if (attempts >= maxAttempts) {
            resolved = true;
            clearInterval(check);
            console.error(`[Supervisor] Gateway failed to respond after ${maxAttempts} attempts`);
            resolve();
          } else {
            console.log(`[Supervisor] Waiting for Gateway... (${attempts}/${maxAttempts})`);
          }
        });
        req.setTimeout(5000, () => {
          req.destroy();
        });
        req.end();
      }, intervalMs);
    });
  }
}

// ---------------------------------------------------------------------------
//  Auto-Updater
//
//  Checks GitHub Releases for new versions on launch and periodically.
//  Sends status to renderer via IPC so the UI can show an update banner.
// ---------------------------------------------------------------------------

const { mergeUpdateStatusCache } = require("./updaterStatusCache.cjs");

const { formatUpdateError } = require("./updateErrorFormat.cjs");

/** @type {import("./updaterStatusCache.cjs").UpdateStatusPayload | null} */
let cachedUpdateStatusPayload = null;

/** Register before the renderer loads — UpdateBanner calls getStatus on mount. */
function registerUpdaterIpcHandlers() {
  ipcMain.handle("updater:get-status", () => cachedUpdateStatusPayload);
}

/**
 * Synchronously kill Gateway before ShipIt swaps the app bundle.
 * Graceful async cleanup races ShipIt; skipping cleanup leaves native module
 * file locks inside the .app and the update never installs or relaunches.
 */
function fastKillChildProcessesForUpdate() {
  if (!supervisor) {
    return;
  }

  supervisor.isStopping = true;
  supervisor._stopHealthCheck();
  if (supervisor.backoffTimer) {
    clearTimeout(supervisor.backoffTimer);
    supervisor.backoffTimer = null;
  }

  const proc = supervisor.getProcess();
  if (proc && !proc.killed) {
    console.log("[AutoUpdater] SIGKILL Gateway before update (PID:", proc.pid, ")");
    try {
      proc.kill("SIGKILL");
    } catch (error) {
      console.warn("[AutoUpdater] Gateway SIGKILL failed:", error.message);
    }
  }

  supervisor.process = null;
  gatewayProcess = null;
  if (setGatewayProcess) {
    setGatewayProcess(null);
  }

  supervisor._killOrphans();
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = true;
  // Only install when the user explicitly clicks "Restart to update".
  // autoInstallOnAppQuit races with before-quit cleanup and can corrupt ShipIt installs.
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.logger = null; // We handle logging ourselves

  autoUpdater.on("checking-for-update", () => {
    console.log("[AutoUpdater] Checking for updates...");
    sendUpdateStatus("checking");
  });

  autoUpdater.on("update-available", (info) => {
    console.log(`[AutoUpdater] Update available: v${info.version}`);
    sendUpdateStatus("available", { version: info.version, releaseNotes: info.releaseNotes });
  });

  autoUpdater.on("update-not-available", () => {
    console.log("[AutoUpdater] App is up to date");
    sendUpdateStatus("not-available");
  });

  autoUpdater.on("download-progress", (progress) => {
    sendUpdateStatus("downloading", { percent: Math.round(progress.percent) });
  });

  autoUpdater.on("update-downloaded", (info) => {
    console.log(`[AutoUpdater] Update downloaded: v${info.version}`);
    // The renderer raises an app.update_ready notice; route() decides whether the OS pops.
    sendUpdateStatus("ready", { version: info.version });
  });

  autoUpdater.on("error", (err) => {
    console.error("[AutoUpdater] Error:", err.message);
    const formatted = formatUpdateError(err.message);
    sendUpdateStatus("error", formatted);
  });

  // IPC: renderer can request "install now" (quit & install)
  ipcMain.on("updater:install", () => {
    console.log("[AutoUpdater] User requested install, quitting and installing...");
    isInstallingUpdate = true;
    isQuitting = true;

    fastKillChildProcessesForUpdate();

    // quitAndInstall must perform the quit itself. Pre-destroying windows on macOS
    // hides the UI while the process stays alive in the dock, which can block ShipIt.
    setTimeout(() => {
      autoUpdater.quitAndInstall(false, true);
    }, 300);
  });

  // IPC: renderer can manually trigger a check
  ipcMain.on("updater:check", () => {
    console.log("[AutoUpdater] Manual check requested");
    
    // Check if running in development/unpackaged mode
    if (!app.isPackaged) {
      console.log("[AutoUpdater] Skipping check - app is not packaged");
      sendUpdateStatus("error", formatUpdateError(
        "Updates are only available in packaged builds. Running from source doesn't support auto-updates."
      ));
      return;
    }
    
    autoUpdater.checkForUpdates().catch((err) => {
      console.error("[AutoUpdater] Manual check failed:", err.message);
      sendUpdateStatus("error", formatUpdateError(err.message));
    });
  });

  // Check on launch (after a short delay to not block startup)
  setTimeout(() => {
    // Skip auto-check in development mode
    if (!app.isPackaged) {
      console.log("[AutoUpdater] Skipping initial check - app is not packaged");
      return;
    }
    
    autoUpdater.checkForUpdates().catch((err) => {
      console.error("[AutoUpdater] Initial check failed:", err.message);
      sendUpdateStatus("error", formatUpdateError(err.message));
    });
  }, 5000);

  // Check every 4 hours
  setInterval(() => {
    // Skip auto-check in development mode
    if (!app.isPackaged) {
      return;
    }
    
    autoUpdater.checkForUpdates().catch((err) => {
      console.error("[AutoUpdater] Periodic check failed:", err.message);
    });
  }, 4 * 60 * 60 * 1000);
}

function sendUpdateStatus(status, data) {
  const payload = { status, ...(data || {}) };
  const merged = mergeUpdateStatusCache(cachedUpdateStatusPayload, payload);
  const changed = merged !== cachedUpdateStatusPayload;
  cachedUpdateStatusPayload = merged;
  if (changed && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("updater:status", merged);
  }
}

let supervisor = null;

// App lifecycle
// ---------------------------------------------------------------------------
//  System Integration for Mini-Apps
//
//  Generic system:invoke handler that allows mini-apps to call whitelisted
//  Electron APIs like shell.openExternal, dialog.showSaveDialog, etc.
// ---------------------------------------------------------------------------

function initializeSystemInvokeHandler(mainWindow) {
  const { Notification, clipboard } = require('electron');
  const fs = require('fs/promises');
  const os = require('os');
  
  // Whitelist of allowed Electron APIs
  const ALLOWED_APIS = {
    'shell.openExternal': async (url) => {
      await shell.openExternal(url);
      return { success: true };
    },
    
    'shell.showItemInFolder': async (fullPath) => {
      shell.showItemInFolder(fullPath);
      return { success: true };
    },
    
    'shell.trashItem': async (fullPath) => {
      await shell.trashItem(fullPath);
      return { success: true };
    },
    
    'dialog.showSaveDialog': async (options) => {
      const result = await dialog.showSaveDialog(mainWindow, options);
      if (result.canceled) {
        return { canceled: true };
      }
      
      // If content provided, write the file
      if (options.content) {
        await fs.writeFile(result.filePath, options.content);
      }
      
      return { filePath: result.filePath, success: true };
    },
    
    'dialog.showOpenDialog': async (options) => {
      const result = await dialog.showOpenDialog(mainWindow, options);
      if (result.canceled) {
        return { canceled: true };
      }
      return { filePaths: result.filePaths, success: true };
    },
    
    'dialog.showMessageBox': async (options) => {
      const result = await dialog.showMessageBox(mainWindow, options);
      return { response: result.response, checkboxChecked: result.checkboxChecked };
    },
    
    'clipboard.writeText': async (text) => {
      clipboard.writeText(text);
      return { success: true };
    },
    
    'clipboard.readText': async () => {
      return { text: clipboard.readText() };
    },
    
    // notification.show is handled in the renderer: it becomes a notice (notifications:app) so
    // route() caps it at Priority, dedupes it and only pops the OS when Paprwork is in the background.
    
    'app.getPath': async (name) => {
      return { path: app.getPath(name) };
    },
    
    'chat.open': async (options) => {
      // Send message to renderer to open a new chat tab or embedded app agent
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('chat:open', {
          message: options?.message || '',
          model: options?.model || null,
          provider: options?.provider || null,
          mode: options?.mode || (options?.subAgentId ? 'app-agent' : 'main'),
          appId: options?.appId || null,
          subAgentId: options?.subAgentId || null,
          send: options?.send === true,
          title: typeof options?.title === 'string' ? options.title.slice(0, 80) : null,
        });
        return { success: true };
      }
      throw new Error('Main window not available');
    },
  };

  // OS notification decided by route() in the gateway. macOS, Windows and Linux (libnotify).
  // Not in ALLOWED_APIS: mini-apps go through notifications:app, which caps and dedupes them.
  // Open OS notifications by notice key. Holding them also keeps macOS from garbage
  // collecting the object, which silently drops its click handler.
  const openNotices = new Map();
  // Show previews "When unlocked": hide the text while the screen is locked.
  let screenLocked = false;
  powerMonitor.on('lock-screen', () => { screenLocked = true; });
  powerMonitor.on('unlock-screen', () => { screenLocked = false; });
  ipcMain.handle('notice:open-os-settings', async () => {
    const url = process.platform === 'darwin' ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
      : process.platform === 'win32' ? 'ms-settings:notifications' : '';
    if (url) await shell.openExternal(url).catch(() => {});
    return { ok: !!url };
  });
  // Are Papr Work's notifications allowed in macOS? Electron has no API for it, so read Notification
  // Center's prefs: the entry whose path is this app bundle. `auth` holds what macOS granted (alert = 4);
  // 0 means not allowed. No entry: macOS hasn't been asked yet. Elsewhere we can't tell (gray dot).
  ipcMain.handle('notice:os-access', async () => {
    if (process.platform !== 'darwin') return { state: 'unknown' };
    try {
      const bundle = process.execPath.replace(/\/Contents\/MacOS\/[^/]+$/, '');
      const xml = execSync('/usr/bin/defaults export com.apple.ncprefs -', { encoding: 'utf8', timeout: 3000, maxBuffer: 16 * 1024 * 1024 });
      const at = xml.indexOf(`<string>${bundle}</string>`);
      if (at < 0) return { state: 'unknown' };
      const start = xml.lastIndexOf('<dict>', at); // keys are sorted: auth comes before bundle-id
      const m = /<key>auth<\/key>\s*<integer>(\d+)<\/integer>/.exec(xml.slice(start, at));
      if (!m) return { state: 'unknown' };
      return { state: Number(m[1]) & 4 ? 'on' : 'off' };
    } catch { return { state: 'unknown' }; }
  });
  ipcMain.handle('notice:close-os', async (_event, keys) => {
    for (const key of Array.isArray(keys) ? keys : []) {
      const n = openNotices.get(key);
      if (n) { openNotices.delete(key); try { n.close(); } catch { /* already gone */ } }
    }
    return { ok: true };
  });
  ipcMain.handle('notice:show-os', async (_event, payload) => {
    const { Notification } = require('electron');
    if (!Notification.isSupported() || !payload || typeof payload.title !== 'string') return { shown: false };
    const key = typeof payload.key === 'string' ? payload.key : '';
    if (key && openNotices.has(key)) { try { openNotices.get(key).close(); } catch { /* gone */ } }
    const n = new Notification({
      title: payload.title.slice(0, 200),
      body: typeof payload.body === 'string' && payload.previews !== 'never' && !(payload.previews === 'unlocked' && screenLocked)
        ? payload.body.slice(0, 500) : '',
      urgency: payload.level === 'urgent' ? 'critical' : 'normal',
      // route() decides sound (per source); older gateways only sent the level.
      silent: typeof payload.sound === 'boolean' ? !payload.sound : payload.level === 'fyi',
    });
    n.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('notice:open', { key, owner: payload.owner });
    });
    n.on('close', () => { if (key && openNotices.get(key) === n) openNotices.delete(key); });
    if (key) openNotices.set(key, n);
    n.show();
    return { shown: true };
  });

  // Register IPC handler
  ipcMain.handle('system:invoke', async (event, method, args) => {
    try {
      console.log(`[Electron] system:invoke: ${method}`, args);
      
      // Check if method is whitelisted
      const handler = ALLOWED_APIS[method];
      if (!handler) {
        const allowedMethods = Object.keys(ALLOWED_APIS).join(', ');
        throw new Error(`Electron API not allowed: ${method}. Whitelist: ${allowedMethods}`);
      }
      
      // Call the handler with args (handle both array and single object)
      const argsArray = Array.isArray(args) ? args : [args];
      const result = await handler(...argsArray);
      return result;
    } catch (error) {
      console.error(`[Electron] system:invoke error:`, error);
      throw error;
    }
  });
  
  console.log('[Electron] System invoke handler initialized ✓');
}

// ---------------------------------------------------------------------------
//  App Lifecycle
// ---------------------------------------------------------------------------

// Storage instances (shared between app.whenReady and second-instance handler)
let customKeysStorage;
let keyPermissionsStorage;
let settingsStorage;

/** Deep links received before auth IPC is ready (macOS open-url can fire pre-ready). */
const pendingDeepLinks = [];
/** True after Gateway + main window are ready — auth callbacks need both. */
let authDeepLinksReady = false;

function handlePaprChatDeepLink(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "chat" || parsed.pathname !== "/open") {
      return false;
    }
    if (!mainWindow || mainWindow.isDestroyed()) {
      return false;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
    mainWindow.webContents.send("chat:open", {
      message: parsed.searchParams.get("message") || "",
      model: null,
      provider: null,
      mode: "main",
      appId: null,
      subAgentId: null,
    });
    console.log("[Electron] Opened chat from deep link");
    return true;
  } catch (err) {
    console.error("[Electron] Chat deep link failed:", err);
    return false;
  }
}

async function flushPendingDeepLinks() {
  if (pendingDeepLinks.length === 0) {
    return;
  }

  let index = 0;
  while (index < pendingDeepLinks.length) {
    const url = pendingDeepLinks[index];

    if (url.startsWith((PAPR_URL + "auth/callback"))) {
      if (
        !authDeepLinksReady ||
        !handlePaprAuthCallback ||
        !customKeysStorage ||
        !settingsStorage
      ) {
        return;
      }
      pendingDeepLinks.splice(index, 1);
      if (trackPaprLoginDeepLinkFlushStarted) {
        trackPaprLoginDeepLinkFlushStarted(pendingDeepLinks.length + 1);
      }
      console.log("[Electron] Flushing auth deep link");
      try {
        await handlePaprAuthCallback(url, customKeysStorage, settingsStorage);
      } catch (err) {
        console.error("[Electron] Auth deep link handler failed:", err);
      }
      continue;
    }

    // Server sign-in finished (apps.papr.ai/oauth/callback): the gateway is already
    // polling the session, just bring Papr to the front.
    // papr://connections/connect?platform=reddit ("Connect Reddit" on an app's setup
    // page): also open the Connected Platforms sign-in for that platform.
    if (url.startsWith(PAPR_URL + "connections/")) {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      pendingDeepLinks.splice(index, 1);
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      try {
        const parsed = new URL(url);
        const platform = (parsed.searchParams.get("platform") || "").trim();
        if (parsed.pathname === "/connect" && /^[a-z][a-z0-9-]{1,60}$/.test(platform)) {
          mainWindow.webContents.send("platform:connect-open", { platform });
        }
      } catch {
        /* malformed link: focusing is enough */
      }
      continue;
    }

    // papr://open?ns=…&slug=…&view=… ("Open in Papr" from Claude / the web): no credential in
    // the link; uses this Mac's sign-in, or lands right after the person signs in.
    if (url.startsWith(PAPR_URL + "open")) {
      if (!authDeepLinksReady || !handlePaprOpenLink || !settingsStorage) {
        return;
      }
      pendingDeepLinks.splice(index, 1);
      try {
        await handlePaprOpenLink(url, settingsStorage);
      } catch (err) {
        console.error("[Electron] Open deep link handler failed:", err);
      }
      continue;
    }

    if (url.startsWith((PAPR_URL + "auth/handoff"))) {
      // Claude "Continue on your Mac" (one-time code). Needs storage like the login callback.
      if (!authDeepLinksReady || !handlePaprHandoffLink || !customKeysStorage || !settingsStorage) {
        return;
      }
      pendingDeepLinks.splice(index, 1);
      console.log("[Electron] Flushing Claude handoff deep link");
      try {
        await handlePaprHandoffLink(url, customKeysStorage, settingsStorage);
      } catch (err) {
        console.error("[Electron] Handoff deep link handler failed:", err);
      }
      continue;
    }

    if (url.startsWith((PAPR_URL + "chat/"))) {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      pendingDeepLinks.splice(index, 1);
      console.log("[Electron] Flushing chat deep link");
      handlePaprChatDeepLink(url);
      continue;
    }

    // "Open Papr Work" on the post-checkout page (dashboard /billing/success):
    // bring Papr forward on Settings -> Billing so the new plan is right there.
    if (url.startsWith((PAPR_URL + "billing"))) {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      pendingDeepLinks.splice(index, 1);
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      // papr://billing?plan=cloud_plus&track=team (papr.ai/pricing plan buttons): the
      // renderer validates and remembers the choice, then offers "Continue to checkout".
      let plan;
      let track;
      try {
        const params = new URL(url).searchParams;
        plan = params.get("plan") || undefined;
        track = params.get("track") || undefined;
      } catch {
        /* malformed link: just open Billing */
      }
      mainWindow.webContents.send("notification:open-settings", { target: "billing", plan, track });
      continue;
    }

    // "Open Papr Work" button on the browser sign-in success page.
    if (url.startsWith((PAPR_URL + "focus"))) {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      pendingDeepLinks.splice(index, 1);
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      continue;
    }

    console.warn("[Electron] Unknown deep link, dropping:", url.split("?")[0]);
    pendingDeepLinks.splice(index, 1);
  }
}

function queueDeepLink(url) {
  if (typeof url !== "string" || !url.startsWith(PAPR_URL)) {
    return;
  }
  console.log("[Electron] Queued deep link:", url.split("?")[0], {
    authDeepLinksReady,
    pending: pendingDeepLinks.length + 1,
  });
  pendingDeepLinks.push(url);
  if (trackPaprLoginDeepLinkQueued) {
    trackPaprLoginDeepLinkQueued({
      deepLinkReady: authDeepLinksReady,
      pendingCount: pendingDeepLinks.length,
    });
  }
  void flushPendingDeepLinks();
}

// Single instance lock - prevent multiple instances on Windows/Linux
// When a second instance tries to start, send its command line args to the first instance
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  console.log('[Electron] Another instance is already running, quitting');
  app.quit();
} else {
  // Handle second instance attempting to launch (e.g., from deep link on Windows)
  app.on('second-instance', async (event, commandLine, workingDirectory) => {
    console.log('[Electron] Second instance detected, focusing existing window');
    
    // Focus the existing window
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    
    // Check if the second instance was launched with a deep link
    const url = commandLine.find(arg => arg.startsWith(PAPR_URL));
    if (url) {
      console.log('[Electron] Second instance opened with deep link:', url);
      queueDeepLink(url);
    }
  });

  // macOS: capture papr:// callbacks before app.whenReady (Electron best practice)
  app.on('open-url', (event, url) => {
    event.preventDefault();
    queueDeepLink(url);
  });
}

// Windows shows no toast without an AppUserModelID matching the installer (electron-builder appId).
if (process.platform === "win32") app.setAppUserModelId("com.paprwork.v2");

app.whenReady().then(async () => {
  const appStartTime = Date.now();
  console.log("[Electron] ===========================================");
  console.log("[Electron] App starting fresh - PID:", process.pid);
  console.log("[Electron] Start time:", new Date(appStartTime).toISOString());
  console.log("[Electron] ===========================================");

  registerUpdaterIpcHandlers();

  // Media permissions for locally-hosted mini-apps.
  //
  // Electron denies getUserMedia by default when no handler is registered, so
  // every mini-app saw "Permission denied" no matter what macOS had granted.
  // That made a live microphone meter impossible to build, and the Meetings
  // app recorded silence with nothing in the UI able to detect it.
  //
  // Scoped to the local gateway origin: remote content still gets denied, and
  // macOS TCC remains the outer gate — this only stops Electron from refusing
  // before the OS is ever asked.
  {
    const { session } = require("electron");
    const LOCAL_APP_ORIGIN = "http://localhost:18789";
    const MEDIA_PERMISSIONS = new Set(["media", "audioCapture", "videoCapture"]);

    // Published apps open directly on apps.papr.ai in the desktop "Web" view
    // (after the session seed), so that origin needs the same mic/camera grant.
    // Exact origin match only — subdomains and lookalike hosts stay denied.
    const PUBLISHED_APP_ORIGINS = new Set(["https://apps.papr.ai"]);
    const originOf = (url) => { try { return new URL(url).origin; } catch { return ""; } };
    const isLocalApp = (url) =>
      typeof url === "string" &&
      (url.startsWith(LOCAL_APP_ORIGIN) || PUBLISHED_APP_ORIGINS.has(originOf(url)));

    mediaPermissionRequest = (webContents, permission, callback, details) => {
      // Write-only clipboard (navigator.clipboard.writeText). Denying it broke
      // every "Copy" button in the renderer, e.g. the Claude setup command.
      if (permission === "clipboard-sanitized-write") return callback(true);
      if (!MEDIA_PERMISSIONS.has(permission)) return callback(false);
      const url = details?.requestingUrl || webContents?.getURL?.() || "";
      const allowed = isLocalApp(url);
      if (!allowed) console.warn("[Electron] Denied", permission, "for", url);
      callback(allowed);
    };
    session.defaultSession.setPermissionRequestHandler(mediaPermissionRequest);

    // permissions.query() consults this separately; without it a mini-app reads
    // state "denied" and can show a misleading "check System Settings" message
    // before it has even tried.
    mediaPermissionCheck = (_webContents, permission, requestingOrigin) => {
      if (permission === "clipboard-sanitized-write") return true;
      if (!MEDIA_PERMISSIONS.has(permission)) return false;
      return isLocalApp(requestingOrigin);
    };
    session.defaultSession.setPermissionCheckHandler(mediaPermissionCheck);
  }

  // Register custom URL protocol for papr:// deep links
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      const registered = app.setAsDefaultProtocolClient(PAPR_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
      console.log('[Electron] Protocol handler registered (dev mode):', registered);
    }
  } else {
    const registered = app.setAsDefaultProtocolClient(PAPR_SCHEME);
    console.log('[Electron] Protocol handler registered (production):', registered);
  }
  
  console.log('[Electron] isDefaultProtocolClient for', PAPR_URL, app.isDefaultProtocolClient(PAPR_SCHEME));

  // Load ESM modules first
  await loadESMModules();

  // Initialize storage and IPC (use outer scope variables for second-instance handler)
  console.log("[Electron] Startup: opening key storage (Keychain)…");
  customKeysStorage = new CustomKeysStorage();
  keyPermissionsStorage = new KeyPermissionsStorage();
  settingsStorage = new SettingsStorage(undefined, {
    defaultTelemetryEnabled: app.isPackaged,
  });

  await customKeysStorage.initialize();
  console.log("[Electron] Startup: key storage ready");
  const paprProfileForKeys = settingsStorage.getPaprProfile();
  if (migrateOrgVaultIsolation) {
    const migrationResult = await migrateOrgVaultIsolation(
      path.join(app.getPath("userData"), "data"),
      paprProfileForKeys?.organizationId,
    );
    if (migrationResult.ran) {
      console.log(
        "[Electron] Org vault isolation migration complete:",
        migrationResult,
      );
    }
  }
  if (migrateIntegrationKeysToSharedDefault) {
    const sharedMigration = await migrateIntegrationKeysToSharedDefault(
      path.join(app.getPath("userData"), "data"),
    );
    if (sharedMigration.ran) {
      console.log(
        "[Electron] Integration keys shared-default migration complete:",
        sharedMigration,
      );
      await customKeysStorage.initialize();
    }
  }
  if (paprProfileForKeys?.organizationId) {
    await customKeysStorage.setActiveOrganization(paprProfileForKeys.organizationId);
  }
  console.log("[Electron] Startup: org key migrations complete");
  // Note: KeyPermissionsStorage and SettingsStorage auto-initialize via electron-store

  // Register Papr IPC before any slow network (namespace API key, OAuth). macOS
  // "activate" can open the window while those await; handlers must exist first.
  initializePaprLoginIPC(customKeysStorage, settingsStorage, {
    onSignInRequired: () => notifyPaprSignInRequired(),
    // Hand-offs from Claude land in the main window (re-created if it was closed), never in a
    // hidden preview window from webview_launch_app.
    getMainWindow: async () => {
      await createMainWindow();
      return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    },
    trackLoginEvent: (eventName, properties) => {
      if (telemetryClientInstance) {
        telemetryClientInstance.trackFireAndForget(eventName, properties);
      }
    },
  });
  electronStartupReady = true;
  console.log("[Electron] Startup: Papr login IPC registered");

  if (initializeTelemetryIPC) {
    initializeTelemetryIPC(settingsStorage);
  }

  if (initializeReplicaE2eTestsIPC) {
    initializeReplicaE2eTestsIPC();
  }

  if (initializeChatAttachmentsIPC) {
    initializeChatAttachmentsIPC();
  }

  ipcMain.handle("app:get-version", () => app.getVersion());

  // Gateway status is pushed once and latched, so a renderer that reloaded after
  // the push has no way to learn it. Let it ask instead of infer.
  ipcMain.handle("gateway:get-status", () => supervisor?.getLastStatus() ?? null);

  ipcMain.handle("agent-preview:show", (_event, webviewId) =>
    showWebviewSession(webviewId),
  );
  ipcMain.handle("agent-preview:is-active", (_event, webviewId) => ({
    active: isWebviewSessionActive(webviewId),
  }));
  ipcMain.handle("agent-preview:capture-thumbnail", async (_event, webviewId) =>
    captureWebviewThumbnail(webviewId),
  );
  // App cover: capture the visible app iframe area of the caller's window as a small JPEG.
  // The page is already painted, so this is a cheap GPU readback (no extra render).
  ipcMain.handle("app-cover:capture-rect", async (event, rect) => {
    try {
      const r = rect && typeof rect === "object" ? rect : null;
      if (!r || !(r.width > 40) || !(r.height > 40)) return { success: false, error: "bad_rect" };
      const image = await event.sender.capturePage({
        x: Math.max(0, Math.round(r.x)),
        y: Math.max(0, Math.round(r.y)),
        width: Math.round(r.width),
        height: Math.round(r.height),
      });
      const size = image.getSize();
      if (size.width <= 0 || size.height <= 0) return { success: false, error: "empty" };
      const scaled = size.width > 640 ? image.resize({ width: 640, quality: "good" }) : image;
      return { success: true, dataUrl: `data:image/jpeg;base64,${scaled.toJPEG(72).toString("base64")}` };
    } catch (err) {
      return { success: false, error: String(err && err.message ? err.message : err) };
    }
  });

  registerPlatformBrowserIPC(ipcMain, () => mainWindow);

  // Which credential to use when a provider has both OAuth and an API key.
  // Lives in main because main decides which tokens the gateway ever sees.
  ipcMain.handle("provider-auth:get-preference", (_event, provider) => {
    if (provider !== "openai" && provider !== "anthropic") {
      throw new TypeError(`Unsupported provider: ${provider}`);
    }
    return { preference: settingsStorage.getProviderAuthPreference(provider) };
  });

  ipcMain.handle(
    "provider-auth:set-preference",
    (_event, provider, preference) => {
      if (provider !== "openai" && provider !== "anthropic") {
        throw new TypeError(`Unsupported provider: ${provider}`);
      }
      if (preference !== "oauth" && preference !== "apiKey") {
        throw new TypeError(`Unsupported preference: ${preference}`);
      }
      settingsStorage.setProviderAuthPreference(provider, preference);
      // The gateway caches keys and OAuth tokens per provider, so drop the stale
      // entry or it keeps using the credential the user just switched away from.
      if (supervisor?.getProcess() && !supervisor.getProcess().killed) {
        try {
          supervisor.getProcess().send({
            type: "INVALIDATE_KEY_CACHE",
            keyName:
              provider === "anthropic"
                ? "ANTHROPIC_API_KEY"
                : "OPENAI_API_KEY",
          });
        } catch (error) {
          console.warn(
            "[Electron] Could not invalidate gateway key cache:",
            error.message,
          );
        }
      }
      return { success: true, preference };
    },
  );

  // Reconcile workspace pointer + API key before any writes to namespace-scoped paths
  if (ensureActiveWorkspaceReconciled) {
    try {
      const workspaceReconcileStartedAt = Date.now();
      console.log("[Electron] Startup: reconciling workspace pointer…");
      await ensureActiveWorkspaceReconciled(settingsStorage);
      console.log(
        `[Electron] Startup: workspace reconcile finished (${Date.now() - workspaceReconcileStartedAt}ms)`,
      );
    } catch (error) {
      console.warn(
        "[Electron] Startup workspace reconciliation failed:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  // Backfill gateway settings with Papr user id before telemetry + gateway spawn
  const paprProfile = settingsStorage.getPaprProfile();
  if (paprProfile?.userId && paprProfile.email && syncProfileToGatewaySettings) {
    await syncProfileToGatewaySettings(
      paprProfile.email,
      paprProfile.userId,
      paprProfile.displayName,
      paprProfile.profileImage,
      paprProfile.organizationId,
      paprProfile.workspaceId,
      paprProfile.workspaceName,
    );
  }

  if (TelemetryClientClass && isTelemetrySendingEnabledFn) {
    telemetryClientInstance = new TelemetryClientClass({
      getEffectiveEnabled: () =>
        isTelemetrySendingEnabledFn(() =>
          settingsStorage.getTelemetryEnabled(),
        ),
      getAnonymousInstallId: () =>
        settingsStorage.getOrCreateTelemetryInstallId(),
      getPaprUserId: () => settingsStorage.getPaprProfile()?.userId ?? "",
      // Without these, every Electron-side lifecycle event (app_started,
      // app_quit, system_suspend/resume) lands unattributed, which makes
      // org-level MAU, retention, and the install→activation funnel
      // impossible to compute per customer. Read per event, not cached: the
      // user can switch workspace without restarting the app.
      getNamespaceId: () => readActiveWorkspacePointer()?.namespaceId ?? "",
      getOrganizationId: () =>
        readActiveWorkspacePointer()?.organizationId ??
        settingsStorage.getPaprProfile()?.organizationId ??
        "",
      getOrganizationName: () =>
        readActiveWorkspacePointer()?.organizationName ?? "",
      getIsPackaged: () => app.isPackaged,
      appVersion: app.getVersion(),
    });
    telemetryClientInstance.trackFireAndForget("paprwork_app_started");
  }

  initializeCustomKeysIPC(customKeysStorage, {
    getActiveOrganizationId: () =>
      readActiveWorkspacePointerOrgId() ||
      settingsStorage.getPaprProfile()?.organizationId,
  });

  // Initialize OAuth IPC handlers (pass customKeysStorage for syncing)
  console.log("[Electron] Startup: initializing OAuth IPC…");
  await initializeOAuthIPC(customKeysStorage, {
    trackOAuthEvent: (eventName, properties) => {
      if (telemetryClientInstance) {
        telemetryClientInstance.trackFireAndForget(eventName, properties);
      }
    },
  });

  registerCloudPreviewSessionIPC(ipcMain, session);

  // Check Python installation on Windows (for non-technical users)
  if (process.platform === 'win32') {
    checkPythonInstallation().catch(err => {
      console.error('[Electron] Python check failed:', err);
    });
  }

  const readActiveWorkspaceEnv = () => {
    try {
      const fs = require("fs");
      const pathMod = require("path");
      const osMod = require("os");
      const pointerPath = pathMod.join(osMod.homedir(), PAPR_BASE_DIRNAME, ".active-workspace.json");
      if (!fs.existsSync(pointerPath)) {
        return {};
      }
      const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf-8"));
      if (!pointer?.paprHome || !pointer?.userDataPath) {
        return {};
      }
      const workspaceId = settingsStorage.getPaprProfile()?.workspaceId?.trim();
      return {
        PAPR_HOME: pointer.paprHome,
        PAPR_USER_DATA: pointer.userDataPath,
        PAPR_ORG_ID: pointer.organizationId,
        PAPR_NAMESPACE_ID: pointer.namespaceId,
        ...(workspaceId ? { PAPR_WORKSPACE_ID: workspaceId } : {}),
      };
    } catch {
      return {};
    }
  };

  const readWorkspaceSettingsPath = () => {
    const fs = require("fs");
    const pathMod = require("path");
    const osMod = require("os");
    const workspaceEnv = readActiveWorkspaceEnv();
    if (workspaceEnv.PAPR_HOME) {
      return pathMod.join(workspaceEnv.PAPR_HOME, "data", "settings.json");
    }
    return pathMod.join(osMod.homedir(), PAPR_BASE_DIRNAME, "data", "settings.json");
  };

  const activeWorkspaceEnv = readActiveWorkspaceEnv();
  const workspaceSettingsPath = readWorkspaceSettingsPath();

  function readPackagedGatewayEnv() {
    if (!app.isPackaged) {
      return readDevGatewayRolloutDefaults();
    }

    /** @type {Record<string, string>} */
    let baked = {};
    try {
      const envPath = path.join(process.resourcesPath, "packaged-gateway-env.json");
      if (require("fs").existsSync(envPath)) {
        const parsed = JSON.parse(require("fs").readFileSync(envPath, "utf-8"));
        if (typeof parsed === "object" && parsed !== null) {
          baked = parsed;
        }
      }
    } catch (err) {
      console.warn(
        "[Electron] Failed to load packaged gateway env:",
        err instanceof Error ? err.message : String(err),
      );
    }

    /** @type {Record<string, string>} */
    let defaults = {};
    try {
      const defaultsPath = path.join(
        process.resourcesPath,
        "packaged-gateway-env.defaults.json",
      );
      if (require("fs").existsSync(defaultsPath)) {
        const parsed = JSON.parse(require("fs").readFileSync(defaultsPath, "utf-8"));
        if (typeof parsed === "object" && parsed !== null) {
          defaults = parsed;
        }
      }
    } catch (err) {
      console.warn(
        "[Electron] Failed to load packaged gateway defaults:",
        err instanceof Error ? err.message : String(err),
      );
    }

    const keys = [
      "PAPR_APP_REPO_WRITER_URL",
          "PAPR_MEMORY_SERVER_URL",
      "PAPR_TURSO_REPLICA_SYNC",
      "PAPR_TURSO_REPLICA_SYNC_ALLOW_PRODUCTION",
    ];
    /** @type {Record<string, string>} */
    const merged = { ...defaults };
    for (const key of keys) {
      const value = baked[key];
      if (typeof value === "string" && value.trim()) {
        merged[key] = value.trim();
      }
    }

    const usedDefaults = keys.filter(
      (key) => merged[key] && !(typeof baked[key] === "string" && baked[key].trim()),
    );
    if (usedDefaults.length > 0) {
      console.warn(
        "[Electron] Packaged gateway env incomplete — using defaults for:",
        usedDefaults.join(", "),
      );
    }

    return merged;
  }

  /**
   * Dev builds (`npm run dev`) have no packaged-gateway-env.json, so the Plan A
   * rollout keys only existed if a developer copied them into `.env`. Without
   * them `tursoReplicaRolloutMode()` is "off": legacy databases can never cut
   * over ("cannot push before cutover"), and Publish reports success while the
   * cloud schema/rows stay frozen. Fall back to the same committed defaults the
   * packaged app ships so dev and production run the same sync engine. Values
   * already set in the environment (e.g. PAPR_TURSO_REPLICA_SYNC=off) still win.
   */
  function readDevGatewayRolloutDefaults() {
    const rolloutKeys = [
      "PAPR_TURSO_REPLICA_SYNC",
      "PAPR_TURSO_REPLICA_SYNC_ALLOW_PRODUCTION",
    ];
    try {
      const defaultsPath = path.join(
        __dirname,
        "../resources/packaged-gateway-env.defaults.json",
      );
      if (!require("fs").existsSync(defaultsPath)) {
        return {};
      }
      const parsed = JSON.parse(require("fs").readFileSync(defaultsPath, "utf-8"));
      /** @type {Record<string, string>} */
      const out = {};
      for (const key of rolloutKeys) {
        if (typeof parsed?.[key] === "string" && parsed[key].trim()) {
          out[key] = parsed[key].trim();
        }
      }
      return out;
    } catch (err) {
      console.warn(
        "[Electron] Failed to load dev gateway rollout defaults:",
        err instanceof Error ? err.message : String(err),
      );
      return {};
    }
  }

  const packagedGatewayEnv = readPackagedGatewayEnv();

  // Build gateway environment (telemetry flags align with main-process resolution)
  const gatewayTelemetryOn =
    isTelemetrySendingEnabledFn != null
      ? isTelemetrySendingEnabledFn(() =>
          settingsStorage.getTelemetryEnabled(),
        )
      : settingsStorage.getTelemetryEnabled();
  const gatewayEnv = {
    ...process.env,
    ...activeWorkspaceEnv,
    GATEWAY_PORT: String(GATEWAY_PORT),
    NODE_ENV: IS_PRODUCTION ? "production" : "development",
    ELECTRON_RUN_AS_NODE: "1",
    CLOUD_SYNC_ENABLED: (() => {
      try {
        if (require("fs").existsSync(workspaceSettingsPath)) {
          const data = JSON.parse(require("fs").readFileSync(workspaceSettingsPath, "utf-8"));
          if (data?.preferences?.cloudSyncEnabled === false) return "false";
        }
        return "true";
      } catch {
        return "true";
      }
    })(),
    CLOUD_AUTO_PUBLISH_ENABLED: (() => {
      try {
        if (require("fs").existsSync(workspaceSettingsPath)) {
          const data = JSON.parse(require("fs").readFileSync(workspaceSettingsPath, "utf-8"));
          if (data?.preferences?.cloudAutoPublishEnabled === false) return "false";
        }
        return "true";
      } catch {
        return "true";
      }
    })(),
    PAPRWORK_TELEMETRY_ENABLED: gatewayTelemetryOn ? "true" : "false",
    PAPRWORK_TELEMETRY_ANONYMOUS_ID:
      settingsStorage.getOrCreateTelemetryInstallId(),
    PAPRWORK_TELEMETRY_PAPR_USER_ID:
      settingsStorage.getPaprProfile()?.userId ?? "",
    PAPRWORK_APP_VERSION: app.getVersion(),
    PAPRWORK_IS_PACKAGED: app.isPackaged ? "true" : "false",
    // Packaged app has no .env.local — keep in sync with DEFAULT_AGENT_STREAM_MAX_CONCURRENT.
    AGENT_STREAM_MAX_CONCURRENT:
      process.env.AGENT_STREAM_MAX_CONCURRENT ?? "6",
  };
  for (const [key, value] of Object.entries(packagedGatewayEnv)) {
    if (typeof value === "string" && value.trim() && !gatewayEnv[key]) {
      gatewayEnv[key] = value.trim();
    }
  }
  if (
    gatewayEnv.PAPR_API_KEY &&
    !paprApiKeyMatchesActiveWorkspace(gatewayEnv.PAPR_API_KEY)
  ) {
    console.warn(
      "[Electron] Stripping stale PAPR_API_KEY from gateway env — wrong namespace for active workspace",
    );
    delete gatewayEnv.PAPR_API_KEY;
  }
  if (IS_PRODUCTION) {
    const asarUnpacked = path.join(__dirname, "../..").replace("app.asar", "app.asar.unpacked");
    const esbuildBinName = process.platform === "win32" ? "esbuild.exe" : "esbuild";
    const esbuildBin = path.join(asarUnpacked, "node_modules/@esbuild", `${process.platform}-${process.arch}`, "bin", esbuildBinName);
    if (require("fs").existsSync(esbuildBin)) {
      gatewayEnv.ESBUILD_BINARY_PATH = esbuildBin;
      console.log(`[Electron] esbuild binary: ${esbuildBin}`);
    }
  }

  // Start Gateway with process supervisor
  const gatewayRoot = path.join(__dirname, "../..");
  const isDevGateway = process.env.NODE_ENV === "development";
  let gatewayScript;
  let gatewayArgs = [];

  // Always spawn dist/gateway directly so the child keeps Electron IPC.
  // tsx watch wraps the gateway in a subprocess that breaks process.send ↔ main.
  // npm run dev already runs build:gateway before electron:dev.
  gatewayScript = path.join(gatewayRoot, "dist/gateway/index.js");
  if (isDevGateway) {
    console.log("[Electron] Dev mode: Gateway via dist/gateway/index.js (IPC-safe)");
  }

  supervisor = new GatewayProcessSupervisor({
    gatewayScript,
    gatewayArgs,
    electronNodePath: process.execPath,
    gatewayEnv,
    readActiveWorkspaceEnv,
    port: GATEWAY_PORT,
    customKeysStorage,
    settingsStorage,
    getActiveOrganizationId: () =>
      readActiveWorkspacePointerOrgId() ||
      settingsStorage.getPaprProfile()?.organizationId,
  });

  if (setGatewayRestartAfterWorkspaceSwitch) {
    setGatewayRestartAfterWorkspaceSwitch(() => supervisor.restartForWorkspaceSwitch());
  }

  registerGeolocationPermissionHandlers({
    fallbackCheck: (...a) => (mediaPermissionCheck ? mediaPermissionCheck(...a) : false),
    fallbackRequest: (wc, perm, cb, d) =>
      mediaPermissionRequest ? mediaPermissionRequest(wc, perm, cb, d) : cb(false),
    getMainWindow: () => mainWindow,
    settingsStorage,
  });

  console.log("[Electron] Startup: spawning gateway…");
  await supervisor.start();

  if (ensureActiveNamespaceApiKey) {
    try {
      const namespaceKeySyncStartedAt = Date.now();
      console.log(
        "[Electron] Startup: syncing namespace API key from Parse (gateway ready)…",
      );
      await ensureActiveNamespaceApiKey(customKeysStorage, settingsStorage, {
        refreshFromParse: true,
      });
      console.log(
        `[Electron] Startup: namespace API key sync finished (${Date.now() - namespaceKeySyncStartedAt}ms)`,
      );
      // Key is good: clear a "Sign in to Papr again" notice left from an earlier run.
      try {
        lastPaprSignInNoticeAt = 0;
        if (gatewayProcess?.connected) gatewayProcess.send({ type: "PAPR_SIGNED_IN" });
      } catch {
        /* gateway restarting: it re-checks on its own */
      }
    } catch (error) {
      console.warn(
        "[Electron] Startup namespace API key sync failed:",
        error instanceof Error ? error.message : error,
      );
      // Revoked key or ended session: ask the person to sign in once, instead
      // of letting the gateway retry a dead key all day.
      if (error && error.code === "PAPR_SIGN_IN_REQUIRED") notifyPaprSignInRequired();
    }
  }

  console.log("[Electron] Startup: opening main window…");
  await createMainWindow();
  authDeepLinksReady = true;
  console.log("[Electron] Startup: complete");

  // Process auth deep links after Gateway + window are ready (callback needs both)
  const coldStartUrl = process.argv.find((arg) => arg.startsWith(PAPR_URL));
  if (coldStartUrl) {
    queueDeepLink(coldStartUrl);
  }
  await flushPendingDeepLinks();

  setupAutoUpdater();

  // Initialize permissions IPC after window is created
  initializePermissionsIPC(keyPermissionsStorage, settingsStorage, mainWindow);

  // Initialize Ollama IPC handlers
  if (initializeOllamaIPC) {
    initializeOllamaIPC(mainWindow);
  }

  // Initialize system:invoke handler for mini-app system integration
  initializeSystemInvokeHandler(mainWindow);

  // System power state monitoring (sleep/wake/lock/unlock)
  // Works on macOS, Windows, and Linux
  powerMonitor.on('suspend', () => {
    console.log('[Electron] System suspending (sleep)');
    
    // Notify Gateway that system is going to sleep
    if (gatewayProcess && !gatewayProcess.killed) {
      try {
        gatewayProcess.send({
          type: 'SYSTEM_SUSPEND',
          timestamp: Date.now()
        });
      } catch (err) {
        console.warn('[Electron] Failed to notify Gateway of suspend:', err.message);
      }
    }

    // Notify renderer (UI) that system is suspending
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('system:suspend', { timestamp: Date.now() });
    }

    // Track telemetry
    if (telemetryClientInstance) {
      telemetryClientInstance.trackFireAndForget('paprwork_system_suspend');
    }
  });

  powerMonitor.on('resume', () => {
    console.log('[Electron] System resumed (wake)');
    
    // Notify Gateway that system woke up
    if (gatewayProcess && !gatewayProcess.killed) {
      try {
        gatewayProcess.send({
          type: 'SYSTEM_RESUME',
          timestamp: Date.now()
        });
      } catch (err) {
        console.warn('[Electron] Failed to notify Gateway of resume:', err.message);
      }
    }

    // Notify renderer (UI) that system resumed
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('system:resume', { timestamp: Date.now() });
    }

    // Track telemetry
    if (telemetryClientInstance) {
      telemetryClientInstance.trackFireAndForget('paprwork_system_resume');
    }
  });

  // Lock screen events (macOS, Windows only)
  powerMonitor.on('lock-screen', () => {
    console.log('[Electron] Screen locked');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('system:lock-screen', { timestamp: Date.now() });
    }
  });

  powerMonitor.on('unlock-screen', () => {
    console.log('[Electron] Screen unlocked');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('system:unlock-screen', { timestamp: Date.now() });
    }
  });
}).catch((error) => {
  // Without this, EINTR / module-load failures become UnhandledPromiseRejectionWarning
  // and leave Electron half-started with no Gateway (blank UI / disconnected).
  console.error("[Electron] Fatal startup failure:", error);
  dialog.showErrorBox(
    "Papr Work failed to start",
    error instanceof Error ? error.message : String(error),
  );
  app.quit();
});

app.on("window-all-closed", () => {
  // Windows/Linux: Quit when all windows closed (standard behavior)
  // macOS: Keep app running (standard macOS behavior - app in dock)
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", async () => {
  if (isInstallingUpdate) {
    console.log("[Electron] Ignoring dock activate during update install");
    return;
  }

  if (!electronStartupReady) {
    return;
  }

  // macOS: Re-create window when dock icon clicked and no windows open
  if (mainWindow === null) {
    await createMainWindow();
  } else if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
});

app.on("before-quit", async (event) => {
  // ShipIt needs an immediate quit — async cleanup races the bundle swap.
  if (isInstallingUpdate) {
    console.log("[Electron] Installing update — fast quit (skipping async cleanup)");
    isQuitting = true;
    fastKillChildProcessesForUpdate();
    return;
  }

  if (isQuitting) {
    console.log("[Electron] Already quitting, allowing quit to proceed");
    // Close all windows to ensure app actually quits
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    return; // Don't prevent - let it quit
  }
  
  // First time through - prevent quit and do cleanup
  event.preventDefault();
  isQuitting = true;
  console.log("[Electron] App is quitting - starting cleanup...");
  
  try {
    // Tell renderer to stop trying to reconnect
    if (mainWindow && !mainWindow.isDestroyed()) {
      console.log("[Electron] Notifying renderer of shutdown...");
      mainWindow.webContents.send('app:shutting-down');
    }
    
    if (telemetryClientInstance) {
      telemetryClientInstance.trackFireAndForget("paprwork_app_quit");
    }
    
    // Cleanup OAuth servers before stopping gateway
    if (cleanupOAuthServers) {
      console.log("[Electron] Cleaning up OAuth servers...");
      cleanupOAuthServers();
    }
    // Cleanup Papr login callback server
    if (cleanupPaprLogin) {
      console.log("[Electron] Cleaning up Papr login server...");
      cleanupPaprLogin();
    }
    
    // Cleanup Ollama (stop managed instance)
    if (cleanupOllama) {
      console.log("[Electron] Cleaning up Ollama...");
      await cleanupOllama();
    }
    
    // Stop Gateway supervisor (AWAIT to ensure it completes)
    if (supervisor) {
      console.log("[Electron] Stopping Gateway supervisor...");
      await supervisor.stop();
    }
    
    console.log("[Electron] Cleanup complete, destroying windows and quitting");
    
    // Destroy all windows before quitting (important on macOS)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
      mainWindow = null;
    }
    
    // Now call app.quit() to trigger quit again (this time isQuitting=true so it proceeds)
    app.quit();
  } catch (error) {
    console.error("[Electron] Error during cleanup:", error);
    // Destroy window and quit anyway after error
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
      mainWindow = null;
    }
    app.quit();
  }
});

app.on("will-quit", (event) => {
  console.log("[Electron] App will quit - final cleanup");

  if (isInstallingUpdate) {
    console.log("[Electron] Installing update — final Gateway kill for ShipIt");
    fastKillChildProcessesForUpdate();
    return;
  }
  
  // Force stop Gateway if somehow still running
  if (supervisor && supervisor.getProcess() && !supervisor.getProcess().killed) {
    console.log("[Electron] Force stopping Gateway on will-quit");
    try {
      supervisor.getProcess().kill("SIGKILL");
    } catch (error) {
      console.warn("[Electron] Error force-stopping Gateway:", error.message);
    }
  }
});

process.on("SIGINT", () => {
  if (isQuitting) return;
  console.log("[Electron] Received SIGINT, shutting down...");
  isQuitting = true;
  if (supervisor) supervisor.stop();
  // Give supervisor time to stop, then quit
  setTimeout(() => app.quit(), 500);
});

process.on("SIGTERM", () => {
  if (isQuitting) return;
  console.log("[Electron] Received SIGTERM, shutting down...");
  isQuitting = true;
  if (supervisor) supervisor.stop();
  // Give supervisor time to stop, then quit
  setTimeout(() => app.quit(), 500);
});
