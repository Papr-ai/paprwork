/**
 * Is the team ahead of this collaborator copy? Compares the copy's baseCommit
 * (lineage file) with the team's live commit from app-revision.json; the
 * served-files fingerprint is only a fallback for hosts without a commit.
 * Piggybacks on the same remote-code-status fetch the publish bar already runs after sync refresh.
 */

import { promises as fs } from "fs";
import path from "path";
import { getPaprAppsRoot } from "../../../core/utils/paprRoot.js";
import { parseCloudAppLineageFile } from "../../../core/utils/cloudAppLineage.js";
import { CLOUD_LINEAGE_FILENAME } from "../CloudAppLineageService.js";
import { fetchPublishedAppHead, type PublishedAppHead } from "../cloudSync/trackUpstreamRevision.js";
import { compareTrackHead, storedFingerprint } from "../cloudSync/trackPullOnPublishLogic.js";
import { buildCloudPreviewAuthHeaders } from "../appRuntime/cloudPreviewRuntimeAuth.js";

/** Signed-in headers for the publisher's app, or null when not signed in. */
async function publisherAuthHeaders(namespaceId: string, slug: string): Promise<Record<string, string> | null> {
  try {
    const headers = await buildCloudPreviewAuthHeaders(
      { namespaceId, slug },
      { enrichFromSession: true },
    );
    return Object.keys(headers).some((h) => /session|api-key|share-token/i.test(h)) ? headers : null;
  } catch {
    return null; /* fall back to anonymous (public apps, signed-out desktops) */
  }
}

/**
 * The team's live version: commit (when the host reports it) + fingerprint.
 * Team apps are not public: an anonymous read gets 403, which read as
 * "revision unavailable" and made the chip claim "In sync with publisher"
 * while the publisher had shipped changes. Signed in first (every collaborator
 * desktop asks once a minute), anonymous as the fallback.
 */
export async function fetchPublisherHeadSignedIn(
  namespaceId: string,
  slug: string,
): Promise<PublishedAppHead | null> {
  const headers = await publisherAuthHeaders(namespaceId, slug);
  if (headers) {
    const signedIn = await fetchPublishedAppHead(namespaceId, slug, headers);
    if (signedIn) return signedIn;
  }
  return fetchPublishedAppHead(namespaceId, slug);
}

/** Fingerprint only (cache busting / older callers). */
export async function fetchPublisherRevisionSignedIn(
  namespaceId: string,
  slug: string,
): Promise<string | null> {
  return (await fetchPublisherHeadSignedIn(namespaceId, slug))?.revision ?? null;
}

export interface PublisherUpstreamRevisionStatus {
  /** The team has a version this copy hasn't taken in (live commit ≠ baseCommit). */
  publisherUpdatesAvailable: boolean;
  liveRevision: string | null;
  storedUpstreamRevision: string | null;
  /** The team's live commit, when the host reports it. */
  liveCommit?: string | null;
  /** The team commit this copy is based on. */
  baseCommit?: string | null;
  /**
   * Files an earlier pull kept local, waiting on Keep mine / Take theirs.
   * Non-empty with publisherUpdatesAvailable=false means "N files need your
   * decision", not "up to date".
   */
  heldFiles?: string[];
  reason: string;
  /** Publisher refused this copy (no access / code sharing off): updates paused. */
  updatesPaused?: { reason: string; at: string } | null;
}

export async function checkPublisherUpstreamRevision(
  appId: string,
): Promise<PublisherUpstreamRevisionStatus> {
  const trimmed = appId.trim();
  const empty: PublisherUpstreamRevisionStatus = {
    publisherUpdatesAvailable: false,
    liveRevision: null,
    storedUpstreamRevision: null,
    reason: "no lineage",
  };
  if (!trimmed) {
    return { ...empty, reason: "appId required" };
  }

  const filePath = path.join(getPaprAppsRoot(), trimmed, CLOUD_LINEAGE_FILENAME);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return empty;
  }

  const lineage = parseCloudAppLineageFile(raw);
  if (!lineage) {
    return empty;
  }

  // Plain forks are the user's own app: they are never "behind the publisher".
  if (lineage.mode !== "track") {
    return { ...empty, reason: "plain fork: not linked to the publisher" };
  }

  const storedUpstreamRevision = storedFingerprint(lineage);
  const recorded = {
    storedUpstreamRevision,
    baseCommit: lineage.baseCommit ?? null,
    heldFiles: Object.keys(lineage.heldFiles ?? {}).sort(),
  };

  if (lineage.updatesPaused) {
    // Final answer already recorded: don't ask again on every refresh. Get
    // updates re-checks (and clears this when access is back).
    return {
      ...empty,
      ...recorded,
      reason: "updates paused: publisher changed access",
      updatesPaused: lineage.updatesPaused,
    };
  }

  const live = await fetchPublisherHeadSignedIn(
    lineage.source.namespaceId,
    lineage.source.slug,
  );
  const cmp = compareTrackHead(lineage, live);
  return {
    publisherUpdatesAvailable: cmp.behind,
    liveRevision: live?.revision ?? null,
    liveCommit: live?.commit ?? null,
    ...recorded,
    reason: cmp.reason,
  };
}
