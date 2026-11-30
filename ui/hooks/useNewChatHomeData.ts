/**
 * Data for the new chat screen (paprwork#1179): one-click tools and Community apps.
 *
 * Both load quietly. If either fails (offline, signed out) its part of the screen
 * hides and the input keeps working.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { gateway } from "../src/lib/gateway";
import { getGatewayHttpBase } from "../utils/gatewayHttpBase";
import { readCommunityCatalogCache, writeCommunityCatalogCache } from "../utils/communityCatalogCache";
import { fetchCloudLineageIndex } from "../utils/cloudCatalogInstall";
import { resolveLocalAppIdForCatalogEntry, type CloudLineageIndex } from "../utils/communityAppLocalOpen";
import { useArtifacts } from "./useArtifacts";
import type { CommunityCatalog, CommunityCatalogEntry } from "../../src/core/types/communityCatalog";
import type { HomeServer } from "../utils/newChatHome";

const POLL_MS = 2_000;

export function useHomeServers() {
  const [servers, setServers] = useState<HomeServer[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${getGatewayHttpBase()}/api/mcp/servers`);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { servers?: HomeServer[] };
      setServers(Array.isArray(body.servers) ? body.servers : []);
    } catch {
      setServers((s) => s ?? []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const pending = (servers ?? []).some((s) => s.state === "awaiting_user" || s.state === "connecting");
  useEffect(() => {
    if (!pending) return;
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [pending, load]);

  const connect = useCallback(
    async (id: string) => {
      setBusy(id);
      setError(null);
      try {
        const res = await fetch(`${getGatewayHttpBase()}/api/mcp/servers/${encodeURIComponent(id)}/connect`, { method: "POST" });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error || "Couldn't start sign-in. Try again.");
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Couldn't start sign-in. Try again.");
      } finally {
        setBusy(null);
        void load();
      }
    },
    [load],
  );

  return { servers, busy, error, connect, reload: load };
}

export function useHomeCatalog() {
  const [entries, setEntries] = useState<CommunityCatalogEntry[] | null>(
    () => readCommunityCatalogCache("global", null, { allowStale: true })?.entries ?? null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await gateway.send("bundle:fetch-community-catalog", { scope: "global" });
        const catalog = res?.data as CommunityCatalog | undefined;
        if (!live || !catalog || !Array.isArray(catalog.entries)) return;
        writeCommunityCatalogCache("global", null, catalog);
        setEntries(catalog.entries);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  return { entries, failed };
}

/** Which Community apps are already on this computer (publisher copy or an installed copy). */
export function useInstalledLookup() {
  const { artifacts, loadArtifacts } = useArtifacts("apps");
  const [lineage, setLineage] = useState<CloudLineageIndex | null>(null);

  useEffect(() => {
    void fetchCloudLineageIndex().then((i) => i && setLineage(i));
  }, []);

  const ids = useMemo(() => new Set(artifacts.filter((a) => a.type === "app").map((a) => a.id)), [artifacts]);

  const localAppId = useCallback(
    (entry: CommunityCatalogEntry) => resolveLocalAppIdForCatalogEntry(entry, ids, lineage),
    [ids, lineage],
  );

  const refresh = useCallback(async () => {
    await loadArtifacts({ forceRefresh: true });
    const i = await fetchCloudLineageIndex(true);
    if (i) setLineage(i);
  }, [loadArtifacts]);

  return { localAppId, refresh, appCount: ids.size };
}
