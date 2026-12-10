/**
 * The strip under the share bar, driven by the same state as the Live/Preview
 * pill. Preview says it's sample data and its changes aren't live yet; Live says where
 * your changes are waiting.
 */
import type { PillStatus, PillView } from "./viewPill";

export interface PreviewStripInput {
  /** The view the user is on (what they clicked). */
  view: PillView;
  /** Preview has no changes of its own (pill says "Same as Live"). */
  previewEmpty: boolean;
  previewAction: PillStatus["action"] | undefined;
  /** A proposal is being tried. */
  tryingTitle: string | null;
}

export interface PreviewStripModel {
  kind: "preview" | "quiet";
  lead: string | null;
  text: string;
  action: { label: string; to: PillView };
}

export function previewStrip(i: PreviewStripInput): PreviewStripModel | null {
  if (i.previewEmpty && !i.tryingTitle) return null;
  if (i.view === "preview") {
    // Preview edits ARE saved (locally); what they aren't is live. Say that,
    // in the verb the pill uses (publish for owners, propose for teammates).
    const status =
      i.previewAction === "view_proposal" ? "Latest changes waiting for review"
      : i.previewAction === "propose" ? "Latest changes not proposed yet"
      : "Latest changes not published live";
    return {
      kind: "preview",
      lead: i.tryingTitle ?? "Preview",
      text: `Sample data. ${status}.`,
      action: { label: "See Live app and data", to: "live" },
    };
  }
  const where =
    i.previewAction === "view_proposal" ? ", waiting for review"
    : i.previewAction === "propose" ? ", not proposed yet"
    : i.previewAction === "publish" ? ", not published yet"
    : "";
  return {
    kind: "quiet",
    lead: null,
    text: `You're seeing the team's version. Your changes are in Preview${where}.`,
    action: { label: "Open Preview", to: "preview" },
  };
}
