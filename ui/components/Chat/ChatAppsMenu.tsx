/**
 * Apps pill at the bottom left of the input once a chat has started (paprwork#1179).
 *
 * The new chat shows Your apps / Team / Discover as a full panel under the input. After
 * the first message that panel is gone (a shelf below the last message gets buried as the
 * thread grows), so the same three lists open from here as a popover above the input:
 *
 *   Your apps   open beside this chat
 *   Team        open if it's on this computer, otherwise Get into this chat
 *   Discover    same
 *   footer      "See all in a new chat" -> a fresh chat with the full panel
 */

import { useMemo, useRef, useState, type RefObject } from "react";
import "./ChatAppsMenu.css";
import "../Apps/AppsHome.css";
import { DropGlyph } from "../Apps/HomeTiles";
import { useDismissOnOutsideClick } from "../../hooks/useDismissOnOutsideClick";
import { useHomeCatalog, useInstalledLookup, useRecentApps, useTeamEntries } from "../../hooks/useNewChatHomeData";
import { usePaprNamespace } from "../../hooks/usePaprNamespace";
import { useChat } from "../../hooks/useChat";
import { useTabStore } from "../../stores/tabStore";
import { discoverPicks } from "../../utils/newChatHome";
import { trackEvent } from "../../lib/telemetry";
import type { CommunityCatalogEntry } from "../../../src/core/types/communityCatalog";

type Tab = "mine" | "team" | "discover";
const ROWS = 5;

interface Row {
  key: string;
  name: string;
  icon?: string | null;
  meta: string;
  tag: "Open" | "Get" | null;
  go: () => void;
}

type Props = {
  onGet: (entry: CommunityCatalogEntry, localAppId: string | null) => void;
  onOpenApp: (appId: string, title: string) => void;
};

export function ChatAppsMenu({ onGet, onOpenApp }: Props) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  useDismissOnOutsideClick(open, () => setOpen(false), btnRef, popRef);

  return (
    <div className="chat-apps">
      <button
        ref={btnRef}
        type="button"
        className={`chat-apps__pill${open ? " is-on" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="chat-apps-pill"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => { if (!open) trackEvent("paprwork_new_chat_home_action", { action: "apps_pill", surface: "chat_input" } as never); setOpen((o) => !o); }}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
        </svg>
        <span>Apps</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && <AppsPopover popRef={popRef} close={() => setOpen(false)} onGet={onGet} onOpenApp={onOpenApp} />}
    </div>
  );
}

/** Mounted only while open, so the catalog loads when someone looks, not with every chat. */
function AppsPopover({ popRef, close, onGet, onOpenApp }: Props & { popRef: RefObject<HTMLDivElement | null>; close: () => void }) {
  const [picked, setPicked] = useState<Tab | null>(null);
  const papr = usePaprNamespace();
  const recent = useRecentApps(ROWS);
  const team = useTeamEntries(papr.isLoggedIn ? papr.namespaceId : null);
  const catalog = useHomeCatalog();
  const installed = useInstalledLookup();
  const picks = useMemo(() => discoverPicks(catalog.entries ?? undefined, ROWS), [catalog.entries]);
  const { createChat } = useChat();

  const tabs: [Tab, string][] = [
    ...(recent.length ? ([["mine", "Your apps"]] as [Tab, string][]) : []),
    ...(team.length ? ([["team", "Team"]] as [Tab, string][]) : []),
    ["discover", "Discover"],
  ];
  const tab: Tab = picked && tabs.some(([k]) => k === picked) ? picked : tabs[0][0];

  const done = (fn: () => void) => () => {
    close();
    fn();
  };
  const entryRow = (e: CommunityCatalogEntry, meta: string): Row => {
    const local = installed.localAppId(e);
    return { key: e.catalogId, name: e.name, icon: e.icon, meta, tag: local ? "Open" : "Get", go: done(() => onGet(e, local)) };
  };
  const rows: Row[] =
    tab === "mine"
      ? recent.map((a) => ({ key: a.id, name: a.title, icon: a.icon, meta: "", tag: null, go: done(() => onOpenApp(a.id, a.title)) }))
      : tab === "team"
        ? team.slice(0, ROWS).map((e) => entryRow(e, e.author ? `Shared by ${e.author}` : e.description))
        : picks.map((e) => entryRow(e, e.description));

  const seeAllInNewChat = done(() => {
    void createChat().then((id) => {
      if (!id) return;
      const { createTab, switchToTab } = useTabStore.getState();
      switchToTab(createTab("chat", id, "New Chat", {}, { forceNew: true }));
    });
  });

  return (
    <div ref={popRef} className="chat-apps__pop ah" role="dialog" aria-label="Apps" data-testid="chat-apps-menu">
      {tabs.length > 1 && (
        <div className="chat-apps__tabs" role="tablist">
          {tabs.map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={k === tab}
              className={`chat-apps__tab${k === tab ? " is-on" : ""}`}
              onClick={() => setPicked(k)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {rows.length ? (
        rows.map((r) => (
          <button key={r.key} type="button" className="chat-apps__row" onClick={() => {
            trackEvent("paprwork_new_chat_home_action", { action: r.tag === "Get" ? "get_app" : "open_app", tab, surface: "apps_pill" } as never);
            r.go();
          }}>
            <DropGlyph icon={r.icon} title={r.name} size={30} />
            <span className="chat-apps__t">
              <span className="chat-apps__n">{r.name}</span>
              {r.meta ? <span className="chat-apps__m">{r.meta}</span> : null}
            </span>
            {r.tag ? <span className={`chat-apps__tag${r.tag === "Get" ? " is-get" : ""}`}>{r.tag}</span> : null}
          </button>
        ))
      ) : (
        <p className="chat-apps__empty">{catalog.failed ? "Couldn't load apps." : "Loading apps…"}</p>
      )}
      <div className="chat-apps__f">
        <span>Opens beside this chat</span>
        <button type="button" onClick={seeAllInNewChat}>
          See all in a new chat
        </button>
      </div>
    </div>
  );
}
