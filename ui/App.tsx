/**
 * App - Main application root
 * Paprwork v2 with Sidebar + TabBar + ContentArea layout
 */

import { useEffect, useState } from "react";
import { AppLayout } from "./components/Layout/AppLayout";
import { Sidebar } from "./components/Sidebar/Sidebar";
import { AgentPersonalizeSheet } from "./components/Agent/AgentPersonalizeSheet";
import { TabBar } from "./components/Tabs/TabBar";
import { ContentArea } from "./components/Layout/ContentArea";
import { CommandPalette } from "./components/CommandPalette/CommandPalette";
import { AuthFlow, type AuthFlowStage } from "./components/Auth/AuthFlow";
import { fetchRemoteOnboarding } from "./utils/onboardingRemote";
import {
  getLocalAuthFlowStep,
  isAuthFlowCompleteLocal,
  resumeStageWhenLoggedIn,
} from "./utils/authFlowPersistence";
import { KeyPermissionModal } from "./components/Permissions/KeyPermissionModal";
import { PlatformConnectModal } from "./components/Platforms/PlatformConnectModal";
import { initPlatformConnectListener } from "./components/Platforms/platformConnectStore";
import { useChat } from "./hooks/useChat";
import { useTabs } from "./hooks/useTabs";
import { useTabStore } from "./stores/tabStore";
import {
  usePermissionStore,
  initPermissionListener,
} from "./stores/permissionStore";
import { initJobPermissionListener } from "./stores/jobPermissionStore";
import { initPaprQuotaListener } from "./stores/paprQuotaStore";
import { initProposalNoticeListener } from "./stores/proposalNoticeListener";
import { initNoticeListener } from "./stores/noticeStore";
import { initNoticeOs } from "./stores/noticeOs";
import { initJobLiveLogsListener } from "./stores/jobLiveLogsStore";
import { initSubagentJobStore } from "./stores/subagentJobStore";
import { ConnectionIndicator } from "./components/ConnectionIndicator/ConnectionIndicator";
import { useAppStatePersistence } from "./hooks/useAppStatePersistence";
import { useCloudMemoryStatus } from "./hooks/useCloudMemoryStatus";
import { usePaprCloudFeatureContext } from "./hooks/usePaprCloudFeatureContext";
import { CloudFeatureLockModal } from "./components/common/CloudFeatureLockModal";
import { useChatStore } from "./stores/chatStore";
import { writeNewChatDefaultModel } from "./utils/chatModelMemory";
import {
  initializeAmplitudeBrowser,
  setTelemetryPaprUserId,
} from "./lib/telemetry";
import { gateway } from "./src/lib/gateway";
import { openAppWithDraftChat } from "./utils/openCloudInstalledAppWithChat";
import { deliverAppHandoff } from "./utils/deliverAppHandoff";
import { ensureGatewayRecoveryRegistered } from "./lib/agentStreamRecovery";
import {
  appAgentMainChatTabTitle,
  buildAppAgentMainChatMessage,
  findAppTabId,
} from "./utils/openAppAgentMainChat";
import { dispatchPaprOnboardingSend } from "./utils/paprOnboardingSend";
import "./styles/liquid-glass.css";
import "./App.css";
import {
  attachWorkspaceSwitchBroadcastListener,
  isWorkspaceSwitchReloading,
  parseWorkspaceKeyFromSwitchEvent,
  parseWorkspaceSwitchLabels,
  reloadUiForWorkspaceSwitch,
} from "./lib/workspaceSwitchReload";
import { WorkspaceSwitchOverlay } from "./components/Layout/WorkspaceSwitchOverlay";
import { CloudAppInstallOverlay } from "./components/Layout/CloudAppInstallOverlay";
import { buildWorkspaceUiCacheKey } from "./lib/workspaceUiCache";
import { useProfileStore } from "./stores/profileStore";

type ChatOpenPayload = {
  message?: string;
  welcomeMessage?: string;
  model?: string | null;
  provider?: string | null;
  /** "handoff": opened from Claude — show `appId` beside the new chat. */
  mode?: "main" | "app-agent" | "handoff";
  appId?: string;
  /** Hand-off only: the view the Claude card named (e.g. "outreach:c_123"), passed to papr.onHandoff. */
  view?: string | null;
  /** Hand-off only: "claude" or "web". */
  source?: string | null;
  subAgentId?: string;
  /** Send `message` immediately (same as install / onboarding), instead of drafting it. */
  send?: boolean;
  /** Chat tab title; defaults to "New Chat". */
  title?: string | null;
};

// Check if Papr authentication is required (commercial build vs open source)
const REQUIRE_PAPR_AUTH = (import.meta as any).env?.VITE_REQUIRE_PAPR_AUTH === 'true';

export function App() {
  // Track React initialization timing
  // const appStartTime = performance.now();
  //console.log(`[React] App component mounting at ${appStartTime.toFixed(2)}ms`);

  // ALL HOOKS MUST COME BEFORE ANY CONDITIONAL RETURNS
  
  // Track authentication state (for commercial builds)
  // Check this FIRST before loading anything else
  const [isAuthenticated, setIsAuthenticated] = useState(!REQUIRE_PAPR_AUTH);
  const [authChecked, setAuthChecked] = useState(false);
  /** Papr signed out, or signed in but pre-app connect/recommend not finished. */
  const [needsAuthFlow, setNeedsAuthFlow] = useState(REQUIRE_PAPR_AUTH);
  const [authFlowResume, setAuthFlowResume] = useState<
    { initialStage: AuthFlowStage; paprSignedIn: boolean } | undefined
  >(undefined);
  // Check authentication immediately (before loading preferences/SQLite)
  useEffect(() => {
    if (!REQUIRE_PAPR_AUTH) {
      setAuthChecked(true);
      setNeedsAuthFlow(false);
      return;
    }

    const checkAuth = async () => {
      try {
        const result = await window.electronAPI.papr.checkLoginStatus();
        const loggedIn = Boolean(result.success && result.isLoggedIn);

        if (!loggedIn) {
          setIsAuthenticated(false);
          setNeedsAuthFlow(true);
          setAuthFlowResume(undefined);
          return;
        }

        const remote = await fetchRemoteOnboarding();
        const flowComplete =
          isAuthFlowCompleteLocal() || remote?.completed === true;

        if (flowComplete) {
          setIsAuthenticated(true);
          setNeedsAuthFlow(false);
          setAuthFlowResume(undefined);
          return;
        }

        const initialStage = resumeStageWhenLoggedIn(
          getLocalAuthFlowStep(),
          remote?.step,
        );
        setIsAuthenticated(false);
        setNeedsAuthFlow(true);
        setAuthFlowResume({ initialStage, paprSignedIn: true });
      } catch (err) {
        console.error("[App] Failed to check authentication:", err);
        setIsAuthenticated(false);
        setNeedsAuthFlow(true);
      } finally {
        setAuthChecked(true);
      }
    };

    void checkAuth();
  }, []);

  // Initialize SQLite persistence for tabs/favorites (fast!)
  useAppStatePersistence();
  useCloudMemoryStatus();
  usePaprCloudFeatureContext();

  // Load UI preferences from settings BEFORE first render
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [sqliteLoaded, setSqliteLoaded] = useState(false);
  
  useEffect(() => {
    const loadUIPreferences = async () => {
      try {
        const response = await gateway.send('settings:get', {}) as {
          success: boolean;
          data?: {
            uiPreferences?: {
              lastModelId?: string;
            };
          };
        };
        
        if (response.success && response.data?.uiPreferences) {
          const { lastModelId } = response.data.uiPreferences;
          
          // Seeds *new* chats only. Existing chats resolve their own model from
          // their per-chat selection or their history, never from this value.
          if (lastModelId) {
            writeNewChatDefaultModel(lastModelId);
          }
          
          console.log('[App] UI preferences loaded from settings:', { lastModelId });
        } else {
          console.log('[App] No UI preferences found in settings, using defaults');
        }
        
        setPreferencesLoaded(true);
      } catch (error) {
        console.error('[App] Failed to load UI preferences:', error);
        setPreferencesLoaded(true); // Continue anyway
      }
    };
    
    loadUIPreferences();
  }, []);

  useEffect(() => {
    ensureGatewayRecoveryRegistered();
  }, []);

  // Hydrate sidebar profile from cache, then refresh Papr plan/org context in background
  useEffect(() => {
    void useProfileStore.getState().loadProfile();
  }, []);

  // Listen for SQLite load completion
  useEffect(() => {
    const handleSqliteLoaded = () => {
      console.log('[App] SQLite persistence loaded');
      setSqliteLoaded(true);
    };
    
    window.addEventListener('papr-sqlite-loaded', handleSqliteLoaded);
    
    // If already loaded (race condition), mark as loaded
    if ((window as any).__paprSqliteLoaded) {
      setSqliteLoaded(true);
    }
    
    return () => window.removeEventListener('papr-sqlite-loaded', handleSqliteLoaded);
  }, []);

  const { createChat } = useChat();
  const { createTab, switchToTab, createArtifactFromChat } = useTabs();
  const { activeRequest, claimedByChat, respond } = usePermissionStore();
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  // The rail is always visible; clear the legacy collapsed flag from the old hide/show toggle.
  useEffect(() => {
    try {
      localStorage.removeItem("paprwork-sidebar-collapsed");
    } catch {
      // Ignore storage errors
    }
  }, []);
  
  useEffect(() => {
    // Add platform class to body for platform-specific CSS
    const platform = navigator.platform.toLowerCase();
    if (platform.includes('mac')) {
      document.body.classList.add('platform-darwin');
    } else if (platform.includes('win')) {
      document.body.classList.add('platform-win32');
    } else {
      document.body.classList.add('platform-linux');
    }
  }, []);

  // Reload chats/jobs when Papr org or namespace workspace changes
  useEffect(() => {
    attachWorkspaceSwitchBroadcastListener();
    const onWorkspaceChanged = (event: Event) => {
      if (isWorkspaceSwitchReloading()) {
        return;
      }
      const detail = (event as CustomEvent).detail;
      const targetWorkspaceKey = parseWorkspaceKeyFromSwitchEvent(detail);
      const { organizationName, namespaceName } = parseWorkspaceSwitchLabels(detail);
      void reloadUiForWorkspaceSwitch({
        waitForGateway: true,
        targetWorkspaceKey,
        organizationName,
        namespaceName,
      });
    };
    window.addEventListener("papr-workspace-switch-starting", onWorkspaceChanged);
    window.addEventListener("papr-namespace-changed", onWorkspaceChanged);
    window.addEventListener("papr-organization-changed", onWorkspaceChanged);
    return () => {
      window.removeEventListener("papr-workspace-switch-starting", onWorkspaceChanged);
      window.removeEventListener("papr-namespace-changed", onWorkspaceChanged);
      window.removeEventListener("papr-organization-changed", onWorkspaceChanged);
    };
  }, []);

  // Reload workspace-scoped UI after Papr login (namespace may differ from boot state)
  useEffect(() => {
    const handleLoginSuccess = async () => {
      let targetWorkspaceKey: string | undefined;
      let organizationName: string | undefined;
      let namespaceName: string | undefined;
      try {
        const workspace = await window.electronAPI.papr.getActiveWorkspace();
        if (workspace.success && workspace.pointer) {
          targetWorkspaceKey = buildWorkspaceUiCacheKey(
            workspace.pointer.organizationId,
            workspace.pointer.namespaceId,
          );
          organizationName = workspace.pointer.organizationName;
          namespaceName = workspace.pointer.namespaceName;
        }
      } catch {
        /* noop */
      }
      void reloadUiForWorkspaceSwitch({
        waitForGateway: false,
        targetWorkspaceKey,
        organizationName,
        namespaceName,
      });
    };
    // Listen via the DOM event the preload fanout dispatches once per login,
    // instead of adding another IPC subscriber.
    const onAuthSuccess = () => {
      void handleLoginSuccess();
    };
    window.addEventListener("papr-auth-success", onAuthSuccess);
    return () => {
      window.removeEventListener("papr-auth-success", onAuthSuccess);
    };
  }, []);

  // Cold boot: reload workspace-scoped UI when already logged in (profile may differ from last session cache)
  useEffect(() => {
    if (!authChecked || !isAuthenticated) {
      return;
    }
    let cancelled = false;
    const reloadForColdBoot = async () => {
      try {
        const workspace = await window.electronAPI.papr.getActiveWorkspace();
        if (cancelled || !workspace.success || !workspace.pointer) {
          return;
        }
        const { pointer } = workspace;
        void reloadUiForWorkspaceSwitch({
          waitForGateway: false,
          targetWorkspaceKey: buildWorkspaceUiCacheKey(
            pointer.organizationId,
            pointer.namespaceId,
          ),
          organizationName: pointer.organizationName,
          namespaceName: pointer.namespaceName,
        });
      } catch {
        /* noop */
      }
    };
    void reloadForColdBoot();
    return () => {
      cancelled = true;
    };
  }, [authChecked, isAuthenticated]);

  // Initialize Amplitude telemetry (events only, no session replay)
  useEffect(() => {
    const initTelemetry = async () => {
      console.log('[Telemetry] Starting initialization...');
      
      try {
        // Get telemetry settings
        console.log('[Telemetry] Getting settings...');
        const telemetryResult = await window.electronAPI.telemetry.getEnabled();
        console.log('[Telemetry] Settings result:', telemetryResult);
        const telemetryEnabled = telemetryResult?.enabled ?? false;

        if (!telemetryEnabled) {
          console.log('[Telemetry] Disabled by user');
          return;
        }

        // Get install ID from settings
        console.log('[Telemetry] Getting install ID...');
        const settingsResponse = await gateway.send('settings:get', {}) as {
          success: boolean;
          data?: {
            telemetry?: {
              installId?: string;
            };
          };
        };
        console.log('[Telemetry] Settings response:', { hasData: !!settingsResponse.data, hasTelemetry: !!settingsResponse.data?.telemetry });
        const installId = settingsResponse.data?.telemetry?.installId;

        if (!installId) {
          console.warn('[Telemetry] No install ID found');
          return;
        }

        console.log('[Telemetry] Install ID:', installId.substring(0, 8) + '...');

        // Get app version
        const appVersion = await window.electronAPI.getAppVersion();
        console.log('[Telemetry] App version:', appVersion);

        // Check for Papr user ID (identified analytics for authenticated users)
        let paprUserId: string | undefined;
        try {
          const profileResult = await window.electronAPI.papr?.getProfile?.();
          if (profileResult?.profile?.userId) {
            paprUserId = profileResult.profile.userId;
            console.log('[Telemetry] Papr user:', paprUserId.substring(0, 8) + '...');
          }
        } catch {
          // No Papr profile — anonymous tracking only
        }

        // Initialize Amplitude (events only) - now static import
        console.log('[Telemetry] Calling initializeAmplitudeBrowser...');
        await initializeAmplitudeBrowser(installId, telemetryEnabled, appVersion, paprUserId);

        console.log('[Telemetry] ✅ Amplitude initialized with event tracking' + (paprUserId ? ' (identified)' : ' (anonymous)'));
      } catch (error) {
        console.error('[Telemetry] ❌ Failed to initialize:', error);
        console.error('[Telemetry] Error details:', {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined
        });
      }
    };

    initTelemetry();
  }, []);

  // Re-identify telemetry when Papr login state changes mid-session
  useEffect(() => {
    const paprApi = window.electronAPI?.papr;
    if (!paprApi) {
      return;
    }

    const handleLoginSuccess = async (data?: {
      email?: string;
      name?: string;
      userId?: string;
    }) => {
      void useProfileStore.getState().loadProfile({ force: true });

      let userId = data?.userId;
      if (!userId) {
        try {
          const profileResult = await paprApi.getProfile();
          userId = profileResult?.profile?.userId;
        } catch {
          return;
        }
      }
      if (userId) {
        setTelemetryPaprUserId(userId);
      }
    };

    const handleLogoutSuccess = () => {
      setTelemetryPaprUserId(null);
      if (REQUIRE_PAPR_AUTH) {
        console.log("[App] Papr logout — returning to auth wall (commercial build)");
        setIsAuthenticated(false);
        setNeedsAuthFlow(true);
        setAuthFlowResume(undefined);
      }
    };

    // Login/logout success arrive as DOM events from the preload fanout.
    // Subscribe only via DOM listeners, not IPC: the fanout already dispatches both.
    const onAuthSuccess = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string }>).detail;
      void handleLoginSuccess(detail);
    };
    window.addEventListener("papr-auth-success", onAuthSuccess);
    window.addEventListener("papr-logout-success", handleLogoutSuccess);

    return () => {
      window.removeEventListener("papr-auth-success", onAuthSuccess);
      window.removeEventListener("papr-logout-success", handleLogoutSuccess);
    };
  }, []);

  // Cmd+K to open command palette
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Rail search button opens the same palette as Cmd+K
  useEffect(() => {
    const openPalette = () => setCommandPaletteOpen(true);
    window.addEventListener("papr-open-command-palette", openPalette);
    return () => window.removeEventListener("papr-open-command-palette", openPalette);
  }, []);

  // Initialize permission listeners
  useEffect(() => {
    initPermissionListener();
    initJobPermissionListener();
    initPaprQuotaListener();
    initProposalNoticeListener();
    initNoticeListener();
    initNoticeOs();
    initJobLiveLogsListener();
    initSubagentJobStore();
    initPlatformConnectListener();
  }, []);

  // Mini-apps: window.paprAPI.invoke('chat.open', ...) → main → preload → papr-chat-open
  useEffect(() => {
    const handleChatOpen = (event: Event) => {
      const detail = (event as CustomEvent<ChatOpenPayload>).detail ?? {};
      console.log("[App] chat:open from mini-app:", detail);

      void (async () => {
        const isAppAgent =
          detail.mode === "app-agent" ||
          (Boolean(detail.subAgentId) && Boolean(detail.appId));

        if (isAppAgent && detail.appId && detail.subAgentId) {
          try {
            const appResp = await gateway.send("app:get", { appId: detail.appId });
            const appData = appResp.data as {
              title?: string;
              agentChat?: { welcomeMessage?: string };
            };

            const agentResp = await gateway.send("subagent:get", {
              agentId: detail.subAgentId,
            });
            const agent = agentResp.data as {
              name?: string;
            };

            const appTitle = appData.title?.trim() || "Mini-app";
            const subAgentName = agent.name ?? detail.subAgentId;

            const chatId = await createChat();
            if (!chatId) return;

            const chatTabId = createTab(
              "chat",
              chatId,
              appAgentMainChatTabTitle(appTitle, subAgentName),
            );

            const appTabId = findAppTabId(
              useTabStore.getState().tabs,
              detail.appId,
            );
            if (appTabId) {
              createArtifactFromChat(chatTabId, appTabId, { autoSwitch: false });
            }

            switchToTab(chatTabId);

            const userMessage = detail.message?.trim();
            if (userMessage) {
              const penMessage = buildAppAgentMainChatMessage({
                appId: detail.appId,
                appTitle,
                subAgentId: detail.subAgentId,
                subAgentName,
                userMessage,
                welcomeMessage:
                  detail.welcomeMessage?.trim() ||
                  appData.agentChat?.welcomeMessage,
              });
              window.setTimeout(() => {
                dispatchPaprOnboardingSend(penMessage, chatId);
              }, 300);
            }
          } catch (err) {
            console.error("[App] Failed to open app agent chat:", err);
          }
          return;
        }

        if (detail.mode === "handoff" && detail.appId) {
          try {
            // The card just wrote rows in the cloud (e.g. the campaign): pull them before the app opens.
            await gateway.send("app:pull-data", { appId: detail.appId }).catch(() => undefined);
            const appResp = await gateway.send("app:get", { appId: detail.appId });
            const appTitle = (appResp.data as { title?: string } | undefined)?.title?.trim();
            if (appTitle) {
              await openAppWithDraftChat(createChat, {
                appId: detail.appId,
                appTitle,
                draft: detail.message ?? "",
                chatTabTitle: detail.title?.trim() || appTitle,
              });
              // Already open = no reload: tell the app where the card sent the user (papr.onHandoff).
              deliverAppHandoff(detail.appId, { view: detail.view, source: detail.source });
              return;
            }
          } catch (err) {
            console.warn("[App] Handoff app not on this Mac, opening a plain chat:", err);
          }
        }

        const chatId = await createChat();
        if (!chatId) return;
        // An explicit "open a chat with this prompt" click: never fold into an
        // existing blank tab, or the prompt lands on a chat nobody is looking at.
        const msg = detail.message?.trim();
        const tabId = createTab("chat", chatId, detail.title?.trim() || "New Chat", {}, { forceNew: Boolean(msg) });
        const modelId = detail.model?.trim();
        if (modelId) {
          useChatStore.getState().setLastSelectedModel(chatId, modelId);
        }
        switchToTab(tabId);
        if (msg && detail.send) {
          // Same path as install/onboarding: wait for ChatContainer to mount, then send.
          window.setTimeout(() => dispatchPaprOnboardingSend(msg, chatId), 300);
        } else if (msg) {
          useChatStore.getState().setDraftMessage(chatId, msg);
        }
      })();
    };

    window.addEventListener("papr-chat-open", handleChatOpen);
    return () => window.removeEventListener("papr-chat-open", handleChatOpen);
  }, [createChat, createTab, switchToTab, createArtifactFromChat]);

  useEffect(() => {
    const handlePlatformBrowserOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ platformId?: string; chatTabId?: string }>)
        .detail;
      const platformId = detail?.platformId ?? "linkedin";
      import("./lib/openPlatformBrowserTab").then(({ openPlatformBrowserTab }) => {
        openPlatformBrowserTab(platformId, {
          mergeWithChatTabId: detail?.chatTabId,
        });
      });
    };

    window.addEventListener("papr-platform-browser-open", handlePlatformBrowserOpen);
    return () =>
      window.removeEventListener("papr-platform-browser-open", handlePlatformBrowserOpen);
  }, []);

  // Show authentication wall IMMEDIATELY if required (before loading anything else)
  if (REQUIRE_PAPR_AUTH && !authChecked) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100vh', background: '#1a1a2e' }}>
        <div style={{ width: 24, height: 24, border: '2px solid rgba(255,255,255,0.2)', borderTopColor: '#0080FF', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  if (REQUIRE_PAPR_AUTH && needsAuthFlow) {
    return (
      <>
      {/* Onboarding's Recommend step installs apps while gated — show the same
          install progress modal Team/Community use, or nothing looks like it's happening. */}
      <CloudAppInstallOverlay />
      <AuthFlow
        resume={authFlowResume}
        onComplete={() => {
          setIsAuthenticated(true);
          setNeedsAuthFlow(false);
          setAuthFlowResume(undefined);
        }}
      />
      </>
    );
  }

  // Don't render app until preferences AND SQLite are loaded
  if (!preferencesLoaded || !sqliteLoaded) {
    return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', color: '#fff' }}>
      Loading {!preferencesLoaded && 'preferences'}{!preferencesLoaded && !sqliteLoaded && ' and '}{!sqliteLoaded && 'app state'}...
    </div>;
  }

  return (
    <>
      <WorkspaceSwitchOverlay />
      <CloudAppInstallOverlay />
      <AppLayout
        sidebar={<Sidebar />}
        topBar={<TabBar />}
        content={<ContentArea />}
      />
      {activeRequest && !claimedByChat && (
        <KeyPermissionModal request={activeRequest} onResponse={respond} />
      )}
      <PlatformConnectModal />
      <CommandPalette
        isOpen={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
      />
      <AgentPersonalizeSheet />
      <CloudFeatureLockModal />
      <ConnectionIndicator />
    </>
  );
}

export default App;
