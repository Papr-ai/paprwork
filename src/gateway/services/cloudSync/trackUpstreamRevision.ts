/**
 * Published-app revision probe for track-mode pull-on-publish.
 */

export function publishedAppRevisionJsonUrl(
  namespaceId: string,
  slug: string,
): string {
  const host =
    process.env.PAPR_CLOUD_APPS_HOST?.replace(/\/$/, "") ??
    "https://apps.papr.ai";
  return `${host}/${encodeURIComponent(namespaceId)}/${encodeURIComponent(slug)}/__papr__/app-revision.json`;
}

/**
 * What the team's app is at right now.
 * - `commit`: the team's history point (per-app repos; null on older hosts and
 *   legacy namespace repos). This is what a copy's baseCommit is compared with.
 * - `revision`: fingerprint of the served files (cache busting; fallback only).
 */
export interface PublishedAppHead {
  revision: string | null;
  commit: string | null;
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

export async function fetchPublishedAppHead(
  namespaceId: string,
  slug: string,
  authHeaders?: Record<string, string>,
): Promise<PublishedAppHead | null> {
  const url = publishedAppRevisionJsonUrl(namespaceId, slug);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { ...(authHeaders ?? {}), "Cache-Control": "no-cache" },
    });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as { revision?: string; commit?: string | null };
    const revision = body.revision?.trim() || null;
    const commit = typeof body.commit === "string" && FULL_SHA.test(body.commit.trim())
      ? body.commit.trim().toLowerCase()
      : null;
    return revision || commit ? { revision, commit } : null;
  } catch {
    return null;
  }
}

export async function fetchPublishedAppRevision(
  namespaceId: string,
  slug: string,
  authHeaders?: Record<string, string>,
): Promise<string | null> {
  return (await fetchPublishedAppHead(namespaceId, slug, authHeaders))?.revision ?? null;
}
