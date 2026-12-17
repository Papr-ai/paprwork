/**
 * Pure decision logic for track-mode copies: is the team ahead of this copy,
 * and should a background pull run?
 *
 * One record decides: `baseCommit` (the team version this copy has taken in)
 * plus `heldFiles` (files still waiting on a decision). It is compared with
 * the team's live commit. The served-files fingerprint (`upstreamRevision`) is
 * only a fallback for hosts that don't report a commit yet (older Cloud App
 * Host, legacy namespace repos): it can't see jobs-only publishes and it used
 * to move on pulls that left the base behind, which stranded copies.
 */

import type { CloudAppInstallMode, CloudAppLineageFile } from "../../../core/types/cloudAppLineage.js";
import { publishedAppRevisionsMatch } from "../appRuntime/publishedAppRevision.js";

export type TrackPullSkipReason =
  | "not_track"
  | "no_lineage"
  | "auto_pull_disabled"
  | "no_live_revision"
  | "same_revision"
  | "needs_decision"
  | "updates_paused";

export type TrackPullDecision =
  | { action: "skip"; reason: TrackPullSkipReason }
  | { action: "pull" };

/** Paused copies are re-checked in the background at most once a day. */
export const PAUSED_RECHECK_MS = 24 * 60 * 60 * 1000;

export function pausedRecheckDue(pausedAt: string, now = Date.now()): boolean {
  const at = Date.parse(pausedAt);
  return !Number.isFinite(at) || now - at >= PAUSED_RECHECK_MS;
}

export type TrackLineageForCompare = Pick<
  CloudAppLineageFile,
  "baseCommit" | "heldFiles" | "upstreamRevision" | "syncSnapshot"
>;

export interface TrackHeadComparison {
  /** The team has a version this copy hasn't taken in. */
  behind: boolean;
  /** Files an earlier pull kept local; each waits on Keep mine / Take theirs. */
  heldFiles: string[];
  /** Which record answered: the commit (preferred) or the fingerprint fallback. */
  basis: "commit" | "revision" | "none";
  reason: string;
}

/** The fingerprint a copy recorded, or one derived from its snapshot (old installs). */
export function storedFingerprint(lineage: TrackLineageForCompare): string | null {
  const snapshotDist = lineage.syncSnapshot?.["dist/app.js"];
  return (
    lineage.upstreamRevision?.trim() ||
    (snapshotDist ? snapshotDist.slice(0, 16).toLowerCase() : null)
  );
}

export function compareTrackHead(
  lineage: TrackLineageForCompare,
  live: { commit?: string | null; revision?: string | null } | null,
): TrackHeadComparison {
  const heldFiles = Object.keys(lineage.heldFiles ?? {}).sort();
  const liveCommit = live?.commit?.trim().toLowerCase() || null;
  const base = lineage.baseCommit?.trim().toLowerCase() || null;

  if (liveCommit) {
    if (!base) {
      // Older install: no recorded base. A pull infers it and records it.
      return { behind: true, heldFiles, basis: "commit", reason: "no recorded base: get updates to record it" };
    }
    if (base !== liveCommit) {
      // Also repairs copies whose fingerprint moved without the base (split
      // lineage): the fingerprint is no longer consulted here.
      return { behind: true, heldFiles, basis: "commit", reason: "the team published a newer version" };
    }
    return {
      behind: false,
      heldFiles,
      basis: "commit",
      reason: heldFiles.length > 0
        ? `${heldFiles.length} file${heldFiles.length === 1 ? "" : "s"} need your decision`
        : "based on the team's latest version",
    };
  }

  const liveRevision = live?.revision?.trim() || null;
  if (!liveRevision) {
    return { behind: false, heldFiles, basis: "none", reason: "publisher revision unavailable" };
  }
  const stored = storedFingerprint(lineage);
  if (!stored) {
    return { behind: true, heldFiles, basis: "revision", reason: "no stored upstream revision" };
  }
  const behind = !publishedAppRevisionsMatch(stored, liveRevision);
  return {
    behind,
    heldFiles,
    basis: "revision",
    reason: behind ? "publisher shipped a newer revision" : "matches publisher revision",
  };
}

export function decideTrackPullAction(input: {
  mode: CloudAppInstallMode | undefined;
  lineage:
    | (Pick<CloudAppLineageFile, "trackAutoPull" | "updatesPaused"> & TrackLineageForCompare)
    | null;
  /** Fingerprint fallback (hosts without a commit). */
  liveRevision: string | null;
  /** The team's live commit; preferred over the fingerprint. */
  liveCommit?: string | null;
  now?: number;
}): TrackPullDecision {
  if (input.mode !== "track") {
    return { action: "skip", reason: "not_track" };
  }
  if (!input.lineage) {
    return { action: "skip", reason: "no_lineage" };
  }
  // v5: code only changes when the user asks. Auto-pull is an explicit opt-in.
  if (input.lineage.trackAutoPull !== true) {
    return { action: "skip", reason: "auto_pull_disabled" };
  }
  // Publisher refused (no access / code sharing off). Don't retry on a timer:
  // re-checked when the user opens Get updates, or by the daily re-check.
  if (input.lineage.updatesPaused && !pausedRecheckDue(input.lineage.updatesPaused.at, input.now)) {
    return { action: "skip", reason: "updates_paused" };
  }
  if (!input.liveRevision && !input.liveCommit) {
    return { action: "skip", reason: "no_live_revision" };
  }
  const cmp = compareTrackHead(input.lineage, {
    commit: input.liveCommit ?? null,
    revision: input.liveRevision,
  });
  if (cmp.behind) {
    return { action: "pull" };
  }
  // Held files need the user's Keep mine / Take theirs; a background pull
  // would only re-report the same overlaps.
  return { action: "skip", reason: cmp.heldFiles.length > 0 ? "needs_decision" : "same_revision" };
}
