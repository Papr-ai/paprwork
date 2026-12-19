/** apps.papr.ai/chat entry: mounts WebChat into #chat-root (cloudAppDiscoverHtml.ts, view "chat"). */
import { createRoot } from "react-dom/client";
import "./webChat.css";
import { WebChat } from "./WebChat";

const el = document.getElementById("chat-root");
if (el) createRoot(el).render(<WebChat />);
