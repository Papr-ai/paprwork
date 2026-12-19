/**
 * Build gateway-proxied cloud preview URLs for Paprwork desktop.
 */

import { getGatewayHttpBase, isDesktopGatewayBase } from "./gatewayHttpBase";

export function desktopGatewayOrigin(): string {
  return getGatewayHttpBase();
}

export function isDesktopElectron(): boolean {
  return typeof window !== "undefined" && typeof window.electronAPI !== "undefined";
}

export function parsePublishedAppUrl(url: string): {
  namespaceId: string;
  slug: string;
  shareToken?: string;
} | null {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    const namespaceId = segments[0];
    const slug = segments[1];
    const shareToken = parsed.searchParams.get("t") ?? undefined;
    return { namespaceId, slug, shareToken };
  } catch {
    return null;
  }
}

export function buildDesktopCloudPreviewUrl(publishedUrl: string): string | null {
  // On apps.papr.ai there is no desktop proxy: callers fall back to the live URL itself.
  if (!isDesktopGatewayBase()) return null;
  const parsed = parsePublishedAppUrl(publishedUrl);
  if (!parsed) return null;
  const query = parsed.shareToken
    ? `?t=${encodeURIComponent(parsed.shareToken)}`
    : "";
  return `${getGatewayHttpBase()}/cloud-preview/${parsed.namespaceId}/${parsed.slug}/${query}`;
}

export interface UpstreamCloudAppRef {
  sourceNamespaceId: string;
  sourceSlug: string;
}

/** Public apps.papr.ai URL for the publisher's live deployment. */
export function buildUpstreamPublishedWebUrl(ref: UpstreamCloudAppRef): string {
  return `https://apps.papr.ai/${ref.sourceNamespaceId}/${ref.sourceSlug}`;
}

/**
 * Desktop iframe src for track-mode collaborators — proxies the publisher's
 * live web app (Turso-backed) without requiring a separate fork publish.
 */
export function buildUpstreamCloudPreviewUrl(
  ref: UpstreamCloudAppRef,
): string | null {
  return buildDesktopCloudPreviewUrl(buildUpstreamPublishedWebUrl(ref));
}

/** Clear stale cloud-preview cookies so Local mode uses local SQLite again. */
export function clearCloudPreviewCookies(): void {
  const names = ["papr_cloud_preview", "papr_cloud_ns", "papr_cloud_slug"];
  for (const name of names) {
    document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax`;
  }
}
