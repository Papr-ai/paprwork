/**
 * The Papr Work rail on apps.papr.ai: the desktop's own rail pieces (RailItem, RailPeek, AgentGlyph,
 * ProfileFooter with its workspace switcher), pointed at web pages instead of desktop tabs.
 * Hovering shows the same peeks as the desktop: Focus (your three), Chats (recent web chats) and
 * Apps (your apps, opened live). + and Chats open the web chat (/chat).
 * On phones the rail is a bottom bar with no hover, so tapping Chats opens that list as a sheet.
 */
import { useEffect, useState } from "react";
import { RailItem } from "../../components/Sidebar/RailItem";
import { RailPeek } from "../../components/Sidebar/RailPeek";
import { FocusPeek } from "../../components/Sidebar/FocusPeek";
import { RailIcons } from "../../components/Sidebar/railIcons";
import { ProfileFooter } from "../../components/Sidebar/ProfileFooter";
import { AgentGlyph } from "../../components/Agent/AgentGlyph";
import { useAgentIdentity, useAgentName } from "../../components/Agent/agentIdentityStore";
import { openWebChat, useWebChats } from "./useWebChats";
import { useWebApps } from "./useWebApps";

export type WebView = "focus" | "mine" | "discover" | "settings" | "chat";
const go = (href: string) => () => window.location.assign(href);
const isPhone = () => window.matchMedia("(max-width: 640px)").matches;

export function WebRail({ view }: { view: WebView }) {
  const agentName = useAgentName();
  const look = useAgentIdentity((s) => s.look);
  const chats = useWebChats();
  const apps = useWebApps();
  const [sheet, setSheet] = useState(false);
  useEffect(() => {
    if (!sheet) return;
    const close = (e: Event) => { if (!(e.target as Element).closest?.(".rail-item--chats")) setSheet(false); };
    const shut = () => setSheet(false);
    window.addEventListener("pointerdown", close);
    window.addEventListener("papr-webchat-open", shut);
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("papr-webchat-open", shut); };
  }, [sheet]);
  return (
    <nav className="sidebar rail rail--web" aria-label="Main">
      <div className="rail__drag" aria-hidden="true" />
      <RailItem
        variant="agent"
        label={`Focus · ${agentName}`}
        ariaLabel="Focus"
        active={view === "focus"}
        onClick={go("/")}
        icon={<AgentGlyph size={look === "papr" ? 28 : 36} />}
        peek={<FocusPeek status={<>{agentName}&apos;s picks</>} onOpen={go("/")} />}
      />
      <RailItem
        variant="new"
        label="New chat"
        ariaLabel="New chat"
        onClick={() => openWebChat()}
        icon={<span className="rail-btn__new-orb"><RailIcons.plus /></span>}
      />
      <span className="rail__sep" aria-hidden="true" />
      <RailItem
        label="Chats"
        className={`rail-item--chats${sheet ? " is-open" : ""}`}
        active={view === "chat"}
        onClick={() => {
          if (isPhone()) { chats.refresh(); setSheet((s) => !s); return; }
          openWebChat();
        }}
        icon={<RailIcons.chats />}
        badge={Boolean(chats.badge)}
        badgeTone={chats.badge}
        onPeekOpen={chats.refresh}
        peek={<RailPeek title="Chats" groups={chats.groups} empty="No chats yet. Start one with +." footer={{ label: "New chat", onClick: () => openWebChat() }} />}
      />
      <RailItem
        label="Apps"
        active={view === "mine" || view === "discover"}
        onClick={go("/my-apps")}
        icon={<RailIcons.apps />}
        onPeekOpen={apps.refresh}
        peek={
          <RailPeek
            title="Apps"
            groups={apps.groups}
            empty={apps.loaded ? "No apps yet. Ask Pen to build one." : "Loading your apps…"}
            footer={{ label: "See all apps", onClick: go("/my-apps") }}
          />
        }
      />
      <span className="rail__grow" />
      <ProfileFooter onOpenProfile={go("/settings#profile")} onOpenSettings={go("/settings")} />
    </nav>
  );
}
