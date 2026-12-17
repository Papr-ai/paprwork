/**
 * Tell apps.papr.ai to invalidate repo caches after a successful git sync push.
 * Open browser tabs refresh manually (F5) — same model as Vercel/static hosting.
 */
import { getServiceSecret } from "../../../core/utils/serviceSecrets.js";
import { fetchGoogleIdentityToken } from "../../utils/googleIdToken.js";

export interface NotifyCloudAppRevisionInput {
  namespaceId: string;
  slug: string;
}

export interface NotifyCloudAppAccessUpdatedInput extends NotifyCloudAppRevisionInput {
  appId?: string;
  allowedUserIds?: string[];
  allowedEmails?: string[];
  allowedEmailDomains?: string[];
}

export function resolvePublishRouteForNotify(input: {
  shareUrl?: string | null;
  slug?: string | null;
  namespaceId?: string | null;
}): NotifyCloudAppRevisionInput | null {
  const fromUrl = parsePublishedAppRoute(input.shareUrl);
  if (fromUrl) {
    return fromUrl;
  }
  const slug = input.slug?.trim();
  const namespaceId = input.namespaceId?.trim();
  if (slug && namespaceId) {
    return { namespaceId, slug };
  }
  return null;
}

/** Bust cloud app host access cache after publish ACL changes (no repo snapshot warm). */
export async function notifyCloudAppAccessUpdated(
  input: NotifyCloudAppAccessUpdatedInput,
): Promise<void> {
  const hostKey = getServiceSecret("PAPR_CLOUD_APP_HOST_KEY");
  if (!hostKey) {
    return;
  }

  const host =
    process.env.PAPR_CLOUD_APPS_HOST?.replace(/\/$/, "") ?? "https://apps.papr.ai";

  const url = `${host}/internal/app-access-updated`;
  // The app host checks this token next to the key (googleIdToken.ts).
  const idToken = await fetchGoogleIdentityToken(url);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cloud-App-Host-Key": hostKey,
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      console.warn(
        `[CloudPublish] App access notify failed (${response.status}) for ${input.namespaceId}/${input.slug}` +
          (text ? `: ${text.slice(0, 200)}` : ""),
      );
    }
  } catch (error) {
    console.warn(
      `[CloudPublish] App access notify error for ${input.namespaceId}/${input.slug}:`,
      (error as Error).message.slice(0, 120),
    );
  }
}

export async function notifyCloudAppRevisionUpdated(
  input: NotifyCloudAppRevisionInput & { commitSha?: string; appId?: string },
): Promise<void> {
  const hostKey = getServiceSecret("PAPR_CLOUD_APP_HOST_KEY");
  if (!hostKey) {
    // Desktop: no shared host key in builds any more. Ask memory, signed in as
    // the publisher; memory checks the app is ours and tells apps.papr.ai.
    if (input.appId) await notifyRevisionViaMemory(input.appId, input.commitSha);
    return;
  }

  const host =
    process.env.PAPR_CLOUD_APPS_HOST?.replace(/\/$/, "") ?? "https://apps.papr.ai";

  const url = `${host}/internal/app-revision-updated`;
  // The app host checks this token next to the key (googleIdToken.ts).
  const idToken = await fetchGoogleIdentityToken(url);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cloud-App-Host-Key": hostKey,
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      console.warn(
        `[CloudSync] App revision notify failed (${response.status}) for ${input.namespaceId}/${input.slug}` +
          (text ? `: ${text.slice(0, 200)}` : ""),
      );
      return;
    }
  } catch (error) {
    console.warn(
      `[CloudSync] App revision notify error for ${input.namespaceId}/${input.slug}:`,
      (error as Error).message.slice(0, 120),
    );
  }
}

async function notifyRevisionViaMemory(appId: string, commitSha?: string): Promise<void> {
  try {
    const { cloudApiFetch } = await import("../../utils/cloudApiClient.js");
    const res = await cloudApiFetch(
      `/v1/cloud/apps/publish/${encodeURIComponent(appId)}/revision-notify`,
      { method: "POST", timeoutMs: 15_000, body: commitSha ? { commitSha } : {} },
    );
    if (!res.ok) {
      console.warn(`[CloudSync] Revision notify via memory failed (${res.status}) for ${appId}`);
    }
  } catch (error) {
    console.warn(
      `[CloudSync] Revision notify via memory error for ${appId}:`,
      (error as Error).message.slice(0, 120),
    );
  }
}

export function parsePublishedAppRoute(
  shareUrl: string | null | undefined,
): { namespaceId: string; slug: string } | null {
  if (!shareUrl) {
    return null;
  }

  let pathname = shareUrl;
  try {
    pathname = new URL(shareUrl).pathname;
  } catch {
    /* relative or bare path */
  }

  const parts = pathname.split("/").filter(Boolean);
  if (parts.length < 2) {
    return null;
  }

  const slug = parts[parts.length - 1];
  const namespaceId = parts[parts.length - 2];
  if (!namespaceId || !slug || namespaceId.includes("://")) {
    return null;
  }
  return { namespaceId, slug };
}
