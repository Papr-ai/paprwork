/**
 * Your apps for the web rail's Apps peek (same RailPeek as the desktop rail). Same list as
 * /my-apps (app:list → memory /v1/cloud/apps/accessible); a row opens the app live.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { gateway } from "../settings/webGateway";
import type { PeekGroup, PeekRow } from "../../components/Sidebar/RailPeek";
import { relativeTime } from "../../components/Sidebar/RailPeek";

interface WebApp { id: string; title: string; updatedAt?: string; liveUrl?: string }
const RECENT = 30;
const REFRESH_MS = 60_000;

export function useWebApps() {
  const [apps, setApps] = useState<WebApp[] | null>(null);
  const last = useRef(0);
  const refresh = useCallback(() => {
    if (Date.now() - last.current < REFRESH_MS) return;
    last.current = Date.now();
    gateway.send("app:list", {})
      .then((r) => setApps(Array.isArray(r.data) ? (r.data as WebApp[]) : []))
      .catch(() => setApps((a) => a ?? []));
  }, []);
  useEffect(refresh, [refresh]);
  const groups = useMemo<PeekGroup[]>(() => [{
    title: "Recent",
    rows: [...(apps ?? [])]
      .sort((a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0))
      .slice(0, RECENT)
      .map<PeekRow>((a) => ({
        id: a.id,
        title: a.title,
        sub: relativeTime(a.updatedAt),
        onOpen: () => window.location.assign(a.liveUrl || "/my-apps"),
      })),
  }], [apps]);
  return { groups, loaded: apps !== null, refresh };
}
