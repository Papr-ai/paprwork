/**
 * Cloud App Host → Memory server publish/ACL APIs (no host key — public or user session).
 */

import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";

export type PublishedAppVisibility =
  | "private"
  | "team"
  | "link_read"
  | "link_read_write"
  | "public_read";

export interface PublishedAppResolveResult {
  orgId: string;
  namespaceId: string;
  userId: string;
  appId: string;
  slug: string;
  visibility: PublishedAppVisibility;
  linkPermission: "read" | "read_write";
  /** Public Community apps may require Papr sign-in while staying listed. */
  requireSignIn?: boolean;
  /** Publish catalog branding — available without repo-file access. */
  catalogTitle?: string;
  catalogDescription?: string;
  catalogIcon?: string;
  catalogHeadline?: string;
}

function memoryHeaders(sessionToken?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (sessionToken) {
    headers["X-Session-Token"] = sessionToken;
  }
  return headers;
}

/** Memory refused the caller's Papr session (401). The host checks whether it ended. */
export class CloudSessionRejectedError extends Error {
  readonly code = "CLOUD_SESSION_REJECTED";
  constructor(message: string) {
    super(message);
    this.name = "CloudSessionRejectedError";
  }
}

export async function resolvePublishedApp(
  namespaceId: string,
  slug: string,
  sessionToken?: string,
): Promise<PublishedAppResolveResult | null> {
  const res = await fetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/resolve/${encodeURIComponent(namespaceId)}/${encodeURIComponent(slug)}`,
    { headers: memoryHeaders(sessionToken) },
  );
  if (res.status === 404) return null;
  if (res.status === 401 && sessionToken) {
    throw new CloudSessionRejectedError(`Resolve app failed (${res.status})`);
  }
  if (!res.ok) {
    throw new Error(`Resolve app failed (${res.status})`);
  }
  return res.json() as Promise<PublishedAppResolveResult>;
}

export function visibilityRequiresPaprLogin(
  visibility: PublishedAppVisibility,
  requireSignIn?: boolean,
): boolean {
  if (visibility === "private" || visibility === "team") {
    return true;
  }
  if (requireSignIn === true) {
    return true;
  }
  return false;
}

export function visibilityRequiresShareToken(visibility: PublishedAppVisibility): boolean {
  return visibility === "link_read" || visibility === "link_read_write";
}
