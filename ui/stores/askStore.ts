/**
 * Open asks to you, from the server (collab:asks). One copy for the whole app: Pen's badge, Today and
 * Tasks all read it, so they can't disagree. null until the server answers (local notices stand in).
 * Reloads when an ask changes, when a notice changes, when the window comes back, on reconnect, and every minute while visible.
 */
import { create } from "zustand";
import { gateway } from "../src/lib/gateway";
import { toFeedAsk, type FeedAsk } from "../components/Focus/page/asks";

interface AskState { asks: FeedAsk[] | null; load: () => Promise<void>; clear: () => void }

export const useAskStore = create<AskState>((set) => ({
  asks: null,
  load: async () => {
    try {
      const r = await gateway.send("collab:asks", {});
      const rows = r.success ? (r.data as { asks?: Record<string, unknown>[] | null }).asks : null;
      if (Array.isArray(rows)) set({ asks: rows.map(toFeedAsk) });
    } catch { /* keep what we had */ }
  },
  clear: () => set({ asks: null }),
}));

/** How often the open window re-checks the server for asks answered elsewhere. */
export const ASK_POLL_MS = 60_000;

let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
/** Start once (the rail mounts it). Notice churn is bursty, so reloads are coalesced. */
export function startAskSync(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  const load = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { timer = null; void useAskStore.getState().load(); }, 250); };
  void useAskStore.getState().load();
  window.addEventListener("gateway-broadcast", (e) => {
    const t = (e as CustomEvent).detail?.type;
    if (t === "collab:mention" || t === "notifications:changed" || t === "collab:card") load();
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  window.addEventListener("papr-workspace-switch-complete", () => { useAskStore.getState().clear(); load(); });
  gateway.onConnectionChange((connected) => { if (connected) load(); });
  // Asks answered elsewhere (web, another device) send no signal here: check the server every minute while you're looking.
  setInterval(() => { if (!document.hidden) load(); }, ASK_POLL_MS);
}
