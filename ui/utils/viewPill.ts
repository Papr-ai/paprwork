/**
 * Share bar v2 (plan step 7): one pill with two views and Settings.
 *
 *   [ Live · Up to date ] [ Preview ● ] | [ Settings ● ]
 *
 * Live is the team's version and keeping this Mac in step with it. Preview is
 * your changes and where they are in review. The open view shows its status
 * in words; the other shows a dot only when it needs a look. Three colours,
 * same as Focus and Notifications: green = all good, blue = needs you (it has
 * a button), grey = nothing to do or waiting on someone. Labels are 1-2 words.
 *
 * Pure: it only re-sorts statuses the bar already computes (the publish chip
 * for owners, resolveCopyBar for copies). No new sync logic lives here.
 */

import type { CopyBar, CopyChipAction } from "./copyState";
import type { PublishBarChipTone } from "./appCloudSyncStatus";

export type PillView = "live" | "preview";
export type PillTone = "ok" | "warn" | "bad" | "info" | "idle";
/** Dots are blue only: a view you're not on gets one when it needs you. */
export type PillDot = "warn" | "bad";

export interface PillStatus {
  label: string;
  tone: PillTone;
  /** Short action shown beside the status on the open view ("Get updates"). */
  verb?: string;
  /** Preview with nothing in it. */
  empty?: boolean;
  /** Longer explanation for the tooltip, when the label alone could mislead. */
  hint?: string;
  /** What the verb runs. Owner chip actions are passed through as-is. go_preview = open Preview (its button). see_publish = open the review sheet. */
  action?: CopyChipAction | "owner_chip" | "go_preview" | "see_publish" | null;
}

export interface ViewPillModel {
  live: PillStatus;
  preview: PillStatus;
  /** Most urgent thing inside Settings, and where its dot leads. */
  settingsDot: { tone: PillDot; target: "jobs" | "code" | "data"; label: string } | null;
}

/** Copy actions that are about your own changes, so they belong to Preview. */
const PREVIEW_ACTIONS: ReadonlySet<CopyChipAction> = new Set<CopyChipAction>([
  "propose",
  "publish",
  "view_proposal",
  "update_and_repropose",
  "see_decline",
]);

/** Preview with nothing in it is exactly Live: say so, so it's clear there is nothing to look at. */
const NO_CHANGES: PillStatus = {
  label: "Same as Live",
  tone: "idle",
  empty: true,
  hint: "You have no changes. Preview shows the same app as Live.",
};
const UP_TO_DATE: PillStatus = { label: "Up to date", tone: "ok", hint: "Live is what's on the web, and everything here is there." };
/**
 * Owner's Live on this computer has something the web doesn't (rows that didn't
 * send, a held structure change, a stale web copy). Live must mean "what's on
 * the web", so never call that "Up to date".
 */
const NOT_ON_WEB: PillStatus = {
  label: "Not on web",
  tone: "warn",
  verb: "Review",
  action: "owner_chip",
  hint: "Some of Live on this computer hasn't reached the web yet, so others don't see it. Open to send it.",
};

/** Someone published a newer version than this computer has. */
const UPDATE_READY: PillStatus = {
  label: "Newer version",
  tone: "warn",
  verb: "Get updates",
  action: "get_updates",
  hint: "Someone published a newer version. Get updates brings it to this computer; your edits are kept.",
};

/** Blue only when there's something to press; in-progress and FYI stay grey. */
function tone(t: PublishBarChipTone, hasVerb: boolean): PillTone {
  if (hasVerb && t !== "ok") return "warn";
  if (t === "busy" || t === "info") return "idle";
  return t === "bad" ? "warn" : t;
}

/** Old chip wording (owner publish chip + copy chip) → the pill's 1-2 words. null = nothing for Live to say. */
const LIVE_WORDS: Array<[RegExp, string | null]> = [
  [/^Last publish failed|^Publish failed/, "Publish failed"],
  [/^Update conflicts/, "Conflicts"],
  [/^Updates paused/, "Updates paused"],
  [/^Publisher has updates|^Newer version on web/, "Newer version"],
  [/^Getting updates/, "Updating…"],
  [/^Publishing/, "Publishing…"],
  [/^Checking/, "Checking…"],
  [/sync off/i, "Sync off"],
  [/^Draft$|^Not on the web yet/, "Local only"],
  [/^Unpublished changes|^Live(,| ·|$)|^Same as the team|^Up to date/, null],
];

export function liveWords(label: string): string | null {
  for (const [re, w] of LIVE_WORDS) if (re.test(label)) return w;
  return label;
}

function liveStatus(label: string, t: PublishBarChipTone, verb: string | undefined, action: PillStatus["action"]): PillStatus | null {
  const words = liveWords(label);
  if (words === null) return null;
  return { label: words, tone: tone(t, !!verb), ...(verb ? { verb } : {}), action, ...(words !== label ? { hint: label } : {}) };
}

/** Copy chip labels in the words the mockup settled on. */
function previewWords(chip: CopyBar["chip"], slug: string): PillStatus {
  switch (chip.action) {
    case "propose":
      return { label: "Not proposed yet", tone: "warn", verb: "Propose", action: "propose" };
    case "publish":
      return { label: "Not published yet", tone: "warn", verb: "Publish", action: "publish" };
    case "view_proposal":
      // The copy only knows the app's slug, not who reviews it: name the step, not a URL.
      return { label: "Waiting for review", tone: "idle", verb: "View", action: "view_proposal", hint: `Sent. Waiting for ${slug}'s owner to review it.` };
    case "update_and_repropose":
      return { label: "Needs updating", tone: "warn", verb: "Update", action: "update_and_repropose" };
    case "see_decline":
      return { label: "Declined", tone: "warn", verb: "See why", action: "see_decline" };
    default:
      return NO_CHANGES;
  }
}

export interface ViewPillInput {
  /** resolveCopyBar result for an installed copy; null for the owner's own app. */
  copyBar: CopyBar | null;
  /** Owner's chip (resolvePublishBarChipLabel), used when copyBar is null. */
  ownerChip: { label: string; tone: PublishBarChipTone };
  ownerHasUnpublished: boolean;
  ownerLive: boolean;
  publisherSlug?: string;
  failingJobName?: string | null;
  /**
   * An Accept you clicked, publishing on the server (background Accept):
   * running → "Publishing…", failed → "Publish failed" with the reason,
   * live → "<title> is live" for a few seconds.
   */
  publishing?: { title: string; state: "running" | "failed" | "live"; error?: string | null } | null;
}

function short(title: string): string {
  const t = title.trim() || "The change";
  return t.length > 28 ? `${t.slice(0, 27)}…` : t;
}

/** Live's status while an accepted proposal publishes. It wins over sync states: it's what you just did. */
export function publishingStatus(p: NonNullable<ViewPillInput["publishing"]>): PillStatus {
  if (p.state === "running") {
    return {
      label: "Publishing…",
      tone: "idle",
      hint: `Publishing ${short(p.title)} for everyone: updating the team's data, then the app. You can keep working; closing Paprwork doesn't stop it.`,
    };
  }
  if (p.state === "failed") {
    return {
      label: "Publish failed",
      tone: "warn",
      verb: "See why",
      action: "see_publish",
      hint: `${short(p.title)} wasn't published${p.error ? `: ${p.error}` : "."} Nothing changed for the team; it's still waiting for review.`,
    };
  }
  return { label: `${short(p.title)} is live`, tone: "ok", hint: "Everyone has it now." };
}

export function resolveViewPill(input: ViewPillInput): ViewPillModel {
  const { copyBar, ownerChip } = input;
  let live: PillStatus = UP_TO_DATE;
  let preview: PillStatus = NO_CHANGES;

  if (copyBar) {
    const { chip } = copyBar;
    if (chip.action && PREVIEW_ACTIONS.has(chip.action)) {
      preview = previewWords(chip, input.publisherSlug ?? "the owner");
    } else if (chip.tone !== "ok") {
      live = liveStatus(chip.label, chip.tone, chip.verb ?? undefined, chip.action) ?? UP_TO_DATE;
    }
    if (chip.action === "view_proposal" && chip.tone === "ok") {
      preview = NO_CHANGES;
      live = { label: "Change accepted", tone: "ok", hint: "Your change is live for the team." };
    }
  } else {
    // Owner: edits are Preview's ("Not published yet"); Live keeps whatever
    // else the publish chip knew (failed publish, update, conflict, sync off).
    // A newer version on the web blocks Publish until you take it, so the
    // button you see is the one that works: Get updates, on both views.
    const updateReady = input.ownerLive && /^Newer version on web/.test(ownerChip.label);
    if (input.ownerHasUnpublished) {
      preview = updateReady
        ? {
            label: "Not published yet",
            tone: "warn",
            verb: "Get updates",
            action: "get_updates",
            hint: "Someone published a newer version. Get it first (your edits are kept), then publish on top of it.",
          }
        : { label: "Not published yet", tone: "warn", verb: "Publish", action: "publish" };
    }
    if (!input.ownerLive) live = { label: "Local only", tone: "idle", hint: "Not on the web yet. Publish to share it." };
    else if (updateReady) live = UPDATE_READY;
    else if (/^Unpublished changes/.test(ownerChip.label)) live = NOT_ON_WEB;
    else live = liveStatus(ownerChip.label, ownerChip.tone, undefined, "owner_chip") ?? UP_TO_DATE;
  }

  // Live is in sync with the web, but you have changes that aren't in it yet:
  // "Up to date" would read as "everything you made is live". Say what Live
  // lacks, with a button to Preview; a real Live problem still wins.
  if (live === UP_TO_DATE && !preview.empty) {
    const sent = preview.action === "view_proposal" || preview.action === "see_decline";
    const until = input.copyBar ? (sent ? "it's accepted" : "you propose it and it's accepted") : "you publish";
    live = sent
      ? { label: "Change pending", tone: "idle", hint: `Live is what's on the web. Your change is only in Preview until ${until}.` }
      : {
          label: "Without edits",
          tone: "idle",
          verb: preview.verb,
          action: "go_preview",
          hint: `Live is what's on the web. Your edits are only in Preview until ${until}.`,
        };
  }

  if (input.publishing) live = publishingStatus(input.publishing);

  const settingsDot = input.failingJobName
    ? { tone: "bad" as const, target: "jobs" as const, label: `${input.failingJobName} failed` }
    : null;
  return { live, preview, settingsDot };
}

/** A view you're not on only gets a dot when it needs a look. */
export function viewDot(view: PillView, st: PillStatus): PillDot | null {
  // Waiting on someone is grey: nothing for you to press, so no dot.
  if (view === "preview") return !st.empty && st.tone === "warn" ? "warn" : null;
  return st.tone === "warn" || st.tone === "bad" ? "warn" : null;
}

/** The view to open on: Live, unless you have changes (decision 4). */
export function defaultView(model: ViewPillModel): PillView {
  return model.preview.empty ? "live" : "preview";
}

/** On by default; localStorage papr.shareBarV2 = "0" turns it off (kill switch). */
export function shareBarV2Enabled(): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem("papr.shareBarV2") !== "0";
  } catch {
    return true;
  }
}
