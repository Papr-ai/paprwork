/**
 * New chat screen (paprwork#1179). Replaces the old 4-starter welcome.
 *
 *   NewChatHomeTop     Connect your tools pill, then the greeting
 *   (InputBar)         rendered by ChatContainer between the two, so it never remounts
 *   NewChatHomeBottom  Your apps / Team / Discover: the same lists and cards as the Apps
 *                      page, but Get installs into this chat and Open opens beside it
 *
 * Tools and apps load in the background; if either fails that part hides and the
 * input still works.
 */

import { useMemo, useState } from "react";
import type { Artifact } from "../../stores/artifactsStore";
import "../Apps/AppsView.css";
import "./NewChatHome.css";
import { useProfileStore } from "../../stores/profileStore";
import { useChatStore } from "../../stores/chatStore";
import { ServiceLogo } from "../Settings/McpServiceRow";
import { CommunityAppsView } from "../Apps/CommunityAppsView";
import { AppRow } from "../Apps/HomeRows";
import { rowLine } from "../../utils/homeStatus";
import { usePaprNamespace } from "../../hooks/usePaprNamespace";
import { useTabStore } from "../../stores/tabStore";
import { useSettingsNavigationStore } from "../../stores/settingsNavigationStore";
import { useHomeCatalog, useHomeServers, useInstalledLookup, useRecentApps, useTeamAppCount } from "../../hooks/useNewChatHomeData";
import { discoverPicks, greeting, pillState, toolsWantedBy } from "../../utils/newChatHome";
import type { CommunityCatalogEntry } from "../../../src/core/types/communityCatalog";
import { trackEvent } from "../../lib/telemetry";
import { useProgressiveList } from "../../hooks/useProgressiveList";

/** New chat screen clicks (which surface, which tab). No app names. */
const homeAction = (action: string, extra: Record<string, string> = {}) =>
  trackEvent("paprwork_new_chat_home_action", { action, ...extra } as never);

/** Shared by top + bottom so both halves agree on what is suggested. */
export function useNewChatHome() {
  const tools = useHomeServers();
  const catalog = useHomeCatalog();
  const installed = useInstalledLookup();
  const chatCount = useChatStore((s) => s.chats.length);
  const picks = useMemo(() => discoverPicks(catalog.entries ?? undefined), [catalog.entries]);
  const pill = useMemo(
    () => pillState(tools.servers ?? [], toolsWantedBy(picks, tools.servers ?? [])),
    [tools.servers, picks],
  );
  const isNewUser = installed.appCount === 0 && chatCount <= 1;
  return { tools, catalog, installed, picks, pill, isNewUser };
}

export type NewChatHomeModel = ReturnType<typeof useNewChatHome>;

/** Connect your tools opens Settings › Connections: one connect experience, not two. */
function openConnections() {
  const { createTab, switchToTab } = useTabStore.getState();
  useSettingsNavigationStore.getState().navigate({ tab: "connections" as never });
  switchToTab(createTab("settings", "settings", "Settings"));
  window.setTimeout(
    () => window.dispatchEvent(new CustomEvent("papr:open-settings", { detail: { tab: "connections" } })),
    60,
  );
}

export function NewChatHomeTop({ home }: { home: NewChatHomeModel }) {
  const name = useProfileStore((s) => s.name);
  const { pill, tools } = home;
  const ready = tools.servers !== null && (pill.connected.length > 0 || pill.suggested.length > 0);

  return (
    <div className="nch-top" data-testid="new-chat-home">
      <div className="nch-top__pill">
        {ready && (
          <button
            type="button"
            className={`nch-pill${pill.quiet ? " nch-pill--quiet" : ""}`}
            onClick={() => { homeAction("connect_tools_pill", { pill: pill.quiet ? "connected" : "suggested" }); openConnections(); }}
            data-testid="connect-tools-pill"
          >
            <span className="nch-logos">
              {(pill.quiet ? pill.connected : pill.suggested).slice(0, 3).map((s) => (
                <ServiceLogo key={s.id} server={s} size="sm" />
              ))}
            </span>
            {pill.quiet ? (
              <>
                <span>{pill.connected.length} connected</span>
                <span aria-hidden="true">·</span>
                <span className="nch-pill__more">Add more</span>
              </>
            ) : (
              <>
                <span>Connect your tools</span>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M5 12h14M13 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </>
            )}
          </button>
        )}
      </div>
      <h2 className="nch-greeting">{greeting(name, home.isNewUser)}</h2>
    </div>
  );
}

type HomeTab = "mine" | "team" | "discover";

/** All your apps, most recent first, a page at a time as you scroll. */
function YourApps({ apps, onOpen }: { apps: Artifact[]; onOpen: (a: Artifact) => void }) {
  const { visible, hasMore, sentinelRef } = useProgressiveList(apps, 12);
  return (
    <div className="nch-mine">
      {visible.map((a) => (
        <AppRow
          key={a.id}
          app={a}
          line={rowLine(a, undefined, false)}
          renaming={false}
          onOpen={() => onOpen(a)}
          onRename={() => undefined}
          onRenameDone={() => undefined}
          menu={null}
        />
      ))}
      {hasMore ? <div ref={sentinelRef} className="nch-more" aria-hidden="true" /> : null}
    </div>
  );
}

export function NewChatHomeBottom({
  home,
  onGet,
  onOpenApp,
}: {
  home: NewChatHomeModel;
  onGet: (entry: CommunityCatalogEntry, localAppId: string | null) => void;
  onOpenApp: (appId: string, title: string) => void;
}) {
  const papr = usePaprNamespace();
  const recent = useRecentApps(Number.POSITIVE_INFINITY);
  const teamCount = useTeamAppCount(papr.isLoggedIn ? papr.namespaceId : null);
  // Team only when your team actually shares something; otherwise it's an empty tab.
  const showTeam = papr.isLoggedIn && Boolean(papr.namespaceId) && teamCount > 0;
  const tabs: [HomeTab, string][] = [
    ...(recent.length ? ([["mine", "Your apps"]] as [HomeTab, string][]) : []),
    ...(showTeam ? ([["team", "Team"]] as [HomeTab, string][]) : []),
    ["discover", "Discover"],
  ];
  const [picked, setPicked] = useState<HomeTab | null>(null);
  // Discover first; Your apps and Team are a click away.
  const tab: HomeTab = picked && tabs.some(([k]) => k === picked) ? picked : "discover";
  const getInChat = (e: CommunityCatalogEntry) => {
    homeAction("get_app", { tab, installed: home.installed.localAppId(e) ? "yes" : "no" });
    onGet(e, home.installed.localAppId(e));
  };
  const seeAll = () =>
    tab === "mine"
      ? (() => {
          const { createTab, switchToTab } = useTabStore.getState();
          switchToTab(createTab("apps", "apps", "Apps"));
        })()
      : window.dispatchEvent(new CustomEvent("papr-open-community-apps"));

  return (
    <div className="nch-bottom">
      {/* apps-view + ah: the Apps page tokens, so these are the same cards, not lookalikes. */}
      <section className="nch-discover apps-view ah" aria-label="Apps">
        <div className="nch-discover__h">
          {tabs.length === 1 ? (
            <h3 className="nch-discover__t">{tabs[0][1]}</h3>
          ) : (
          <div className="nch-tabs" role="tablist">
            {tabs.map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={k === tab}
                className={`nch-tab${k === tab ? " is-on" : ""}`}
                onClick={() => { homeAction("tab", { tab: k }); setPicked(k); }}
              >
                {label}
              </button>
            ))}
          </div>
          )}
          <button type="button" className="nch-link" onClick={() => { homeAction("see_all", { tab }); seeAll(); }}>
            See all
          </button>
        </div>
        {tab === "mine" ? (
          <YourApps apps={recent} onOpen={(a) => { homeAction("open_app", { tab: "mine" }); onOpenApp(a.id, a.title); }} />
        ) : tab === "team" ? (
          <CommunityAppsView
            key={`nch-team-${papr.namespaceId}`}
            scope="namespace"
            namespaceId={papr.namespaceId}
            namespaceName={papr.namespaceName}
            loadingLabel="Loading team apps..."
            searchQuery=""
            hideToolbar
            bare
            onGetInChat={getInChat}
            onOpenInChat={onOpenApp}
          />
        ) : (
          <CommunityAppsView
            key="nch-discover"
            scope="global"
            hideFeatured
            loadingLabel="Loading Discover..."
            searchQuery=""
            hideToolbar
            bare
            onGetInChat={getInChat}
            onOpenInChat={onOpenApp}
          />
        )}
      </section>
    </div>
  );
}
