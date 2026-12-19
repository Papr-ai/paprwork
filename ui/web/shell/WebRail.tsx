/**
 * The Papr Work rail on apps.papr.ai: the desktop's own rail pieces (RailItem, AgentGlyph,
 * ProfileFooter with its workspace switcher), pointed at web pages instead of desktop tabs.
 * + and Chats open the web chat (/chat); work that needs the Mac hands off to Papr Work from there.
 */
import { RailItem } from "../../components/Sidebar/RailItem";
import { RailIcons } from "../../components/Sidebar/railIcons";
import { ProfileFooter } from "../../components/Sidebar/ProfileFooter";
import { AgentGlyph } from "../../components/Agent/AgentGlyph";
import { useAgentIdentity, useAgentName } from "../../components/Agent/agentIdentityStore";

export type WebView = "focus" | "mine" | "discover" | "settings" | "chat";
const go = (href: string) => () => window.location.assign(href);

export function WebRail({ view }: { view: WebView }) {
  const agentName = useAgentName();
  const look = useAgentIdentity((s) => s.look);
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
        onClick={() => { try { sessionStorage.removeItem("papr.webchat.v1"); } catch { /* private mode */ } window.location.assign("/chat"); }}
        icon={<span className="rail-btn__new-orb"><RailIcons.plus /></span>}
      />
      <span className="rail__sep" aria-hidden="true" />
      <RailItem label="Chats" active={view === "chat"} onClick={go("/chat")} icon={<RailIcons.chats />} />
      <RailItem label="Apps" active={view === "mine" || view === "discover"} onClick={go("/my-apps")} icon={<RailIcons.apps />} />
      <span className="rail__grow" />
      <ProfileFooter onOpenProfile={go("/settings#profile")} onOpenSettings={go("/settings")} />
    </nav>
  );
}
