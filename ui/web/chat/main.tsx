/** apps.papr.ai/chat entry: Papr Work's chat components in #chat-root (cloudAppDiscoverHtml.ts, view "chat"). */
import { createRoot } from "react-dom/client";
import "../../styles/liquid-glass.css";
import "../../components/Chat/ChatContainer.css";
import "./webChat.css";
import { installWebElectronApi } from "../settings/webElectronApi";
import { WebChat } from "./WebChat";

installWebElectronApi();

const el = document.getElementById("chat-root");
if (el) createRoot(el).render(<WebChat />);
