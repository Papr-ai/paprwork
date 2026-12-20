/**
 * The Papr Work rail on apps.papr.ai: the desktop's own rail pieces (RailItem, RailPeek, AgentGlyph,
 * ProfileFooter with its workspace switcher), pointed at web pages instead of desktop tabs.
 * + and Chats open the web chat (/chat); Chats peeks your recent chats like the desktop rail.
 * On phones the rail is a bottom bar with no hover, so tapping Chats opens that list as a sheet.
 */
import { useEffect, useState } from "react";
import { RailItem } from "../../components/Sidebar/RailItem";
import { RailPeek } from "../../components/Sidebar/RailPeek";
import { RailIcons } from "../../components/Sidebar/railIcons";
import { ProfileFooter } from "../../components/Sidebar/ProfileFooter";
import { AgentGlyph } from "../../components/Agent/AgentGlyph";
import { useAgentIdentity, useAgentName } from "../../components/Agent/agentIdentityStore";
import { openWebChat, useWebChats } from "./useWebChats";

export type WebView = "focus" | "mine" | "discover" | "settings" | "chat";
const go = (href: string) => () => window.location.assign(href);
const isPhone = () => window.matchMedia("(max-width: 640px)").matches;

export function WebRail({ view }: { view: WebView }) {
  const agentName = useAgentName();
  const look = useAgentIdentity((s) => s.look);
  const chats = useWebChats();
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
        peek={<RailPeek title="Chats" groups={chats.groups} empty="No chats yet. Start one with +." />}
      />
      <RailItem label="Apps" active={view === "mine" || view === "discover"} onClick={go("/my-apps")} icon={<RailIcons.apps />} />
      <span className="rail__grow" />
      <ProfileFooter onOpenProfile={go("/settings#profile")} onOpenSettings={go("/settings")} />
    </nav>
  );
}
