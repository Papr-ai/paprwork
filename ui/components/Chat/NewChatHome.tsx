/**
 * New chat screen (paprwork#1179). Replaces the old 4-starter welcome.
 *
 *   NewChatHomeTop     Connect your tools pill, then the greeting
 *   (InputBar)         rendered by ChatContainer between the two, so it never remounts
 *   NewChatHomeBottom  Discover: Community apps you can Get into this chat
 *
 * Tools and apps load in the background; if either fails that part hides and the
 * input still works.
 */

import { useMemo, useState } from "react";
import "./NewChatHome.css";
import { useProfileStore } from "../../stores/profileStore";
import { useChatStore } from "../../stores/chatStore";
import { ServiceLogo } from "../Settings/McpServiceRow";
import { ConnectToolsSheet } from "./ConnectToolsSheet";
import { DiscoverCard } from "./DiscoverCard";
import { useHomeCatalog, useHomeServers, useInstalledLookup } from "../../hooks/useNewChatHomeData";
import { discoverPicks, greeting, pillState, toolsWantedBy } from "../../utils/newChatHome";
import type { CommunityCatalogEntry } from "../../../src/core/types/communityCatalog";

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

export function NewChatHomeTop({ home }: { home: NewChatHomeModel }) {
  const name = useProfileStore((s) => s.name);
  const [open, setOpen] = useState(false);
  const { pill, tools } = home;
  const ready = tools.servers !== null && (pill.connected.length > 0 || pill.suggested.length > 0);

  return (
    <div className="nch-top" data-testid="new-chat-home">
      <div className="nch-top__pill">
        {ready && (
          <button
            type="button"
            className={`nch-pill${pill.quiet ? " nch-pill--quiet" : ""}`}
            onClick={() => setOpen(true)}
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
      {open && <ConnectToolsSheet home={home} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function NewChatHomeBottom({
  home,
  onGet,
}: {
  home: NewChatHomeModel;
  onGet: (entry: CommunityCatalogEntry, localAppId: string | null) => void;
}) {
  const { catalog, picks, installed, tools } = home;
  const loading = catalog.entries === null && !catalog.failed;
  if (!loading && picks.length === 0) return <div className="nch-bottom" />;

  const seeAll = () => window.dispatchEvent(new CustomEvent("papr-open-community-apps"));

  return (
    <div className="nch-bottom">
      <section className="nch-discover" aria-label="Discover apps">
        <div className="nch-discover__h">
          <h3>Discover</h3>
          <button type="button" className="nch-link" onClick={seeAll}>
            See all
          </button>
        </div>
        <div className="nch-grid">
          {loading
            ? [0, 1, 2].map((i) => <div key={i} className="nch-card nch-card--skel" aria-hidden="true" />)
            : picks.map((e) => (
                <DiscoverCard
                  key={e.catalogId}
                  entry={e}
                  servers={tools.servers ?? []}
                  installed={Boolean(installed.localAppId(e))}
                  onGet={() => onGet(e, installed.localAppId(e))}
                />
              ))}
        </div>
      </section>
    </div>
  );
}
