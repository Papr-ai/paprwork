/**
 * Data for the new chat screen (paprwork#1179): which tools are connected (for the pill),
 * the Community catalog (for tool suggestions), and your apps.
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
import { teamSharedEntries } from "../components/Apps/TeamAppsCollection";
import type { Artifact } from "../stores/artifactsStore";
import type { CommunityCatalog, CommunityCatalogEntry } from "../../src/core/types/communityCatalog";
import type { HomeServer } from "../utils/newChatHome";

const POLL_MS = 2_000;

export function useHomeServers() {
  const [servers, setServers] = useState<HomeServer[] | null>(null);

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

  return { servers, reload: load };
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

/** Most recently opened apps on this computer (Your apps tab). */
export function useRecentApps(limit: number): Artifact[] {
  const { artifacts } = useArtifacts("apps");
  return useMemo(
    () =>
      artifacts
        .filter((a) => a.type === "app" && (a.status ?? "active") !== "archived")
        .sort((a, b) => String(b.lastOpenedAt ?? b.updatedAt ?? "").localeCompare(String(a.lastOpenedAt ?? a.updatedAt ?? "")))
        .slice(0, limit),
    [artifacts, limit],
  );
}

/**
 * Apps your team shares (not yours), alphabetical. The Team tab only shows when there are
 * some, so the new chat never opens on an empty list. Paints from cache, then refreshes.
 */
export function useTeamEntries(namespaceId: string | null | undefined): CommunityCatalogEntry[] {
  const [entries, setEntries] = useState<CommunityCatalogEntry[]>(() => {
    const c = namespaceId ? readCommunityCatalogCache("namespace", namespaceId, { allowStale: true }) : null;
    return c ? teamSharedEntries(c.entries) : [];
  });
  useEffect(() => {
    if (!namespaceId) return setEntries([]);
    let stale = false;
    gateway
      .send("bundle:fetch-community-catalog", { scope: "namespace", namespaceId }, { timeoutMs: 60_000 })
      .then((res) => {
        const next = res.data as CommunityCatalog;
        if (stale || !next) return;
        writeCommunityCatalogCache("namespace", namespaceId, next);
        setEntries(teamSharedEntries(next.entries ?? []));
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [namespaceId]);
  return entries;
}

export function useTeamAppCount(namespaceId: string | null | undefined): number {
  return useTeamEntries(namespaceId).length;
}
