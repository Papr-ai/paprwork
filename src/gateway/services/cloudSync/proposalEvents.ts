/**
 * Cross-machine proposal status feed.
 *
 * The owner and a contributor are usually on different desktops, so local
 * broadcasts never reach the other side. The memory server logs every status
 * change that matters to the other person (received / accepted / declined /
 * needs update); each heartbeat reads new events after a cursor, refreshes
 * the affected share bars + inbox, and asks the renderer for an OS
 * notification.
 */

import { promises as fs, readFileSync } from "fs";
import path from "path";
import { cloudApiFetch } from "../../utils/cloudApiClient.js";
import { broadcast } from "../../websocket/index.js";
import { notifyCloudSyncItemsStale } from "./cloudSyncBroadcast.js";
import { tryNotify, tryResolve } from "../notifications/NoticeService.js";
import type { NoticeInput, NoticeLevel } from "../../../core/types/notices.js";
import { recordLastMerges, type LastMerge } from "./lastMerge.js";

export type ProposalEventType =
  | "proposal.received"
  | "proposal.accepted"
  | "proposal.declined"
  | "proposal.needs_update"
  /** A Maintainer/Admin merged into your app (accepted or published directly). */
  | "proposal.merged"
  /** Your background Accept finished: the change is live for everyone. */
  | "proposal.published"
  /** Your background Accept stopped; nothing was published (detail.reason). */
  | "proposal.publish_failed"
  | "connection.requested"
  | "connection.approved"
  | "connection.declined";

export interface ProposalEvent {
  id: string;
  seq: number;
  type: ProposalEventType | string;
  role: "owner" | "contributor" | string;
  requestId?: string | null;
  sourceAppId?: string | null;
  sourceSlug?: string | null;
  installedAppId?: string | null;
  title?: string | null;
  /** Who caused it (the resolver for merged/accepted, the proposer for received). */
  actorUserId?: string | null;
  detail?: Record<string, unknown>;
  createdAt: string;
}

export interface ProposalNotice {
  title: string;
  body: string;
  /** App whose share bar / inbox this is about, on this machine. */
  appId?: string;
  /** Connections notices open Settings → Connectors & API Keys (org requests for admins). */
  openSettings?: "connections" | "connections-requests";
  requestId?: string;
  /** Priority = someone waits on you (review, re-propose, approve). FYI = news. */
  level?: NoticeLevel;
}

/** Local app ids to refresh: the owner's source app or the contributor's copy. */
export function appIdsToRefresh(events: ProposalEvent[]): string[] {
  const ids = new Set<string>();
  for (const e of events) {
    const id = e.role === "owner" ? e.sourceAppId : e.installedAppId;
    if (id) ids.add(id);
  }
  return [...ids];
}

function quoted(title?: string | null): string {
  const t = title?.trim();
  return t ? `“${t.length > 60 ? `${t.slice(0, 57)}…` : t}”` : "your proposal";
}

/** Org connection requests ride the same feed (memory server connection_policy_service). */
function connectionNotice(e: ProposalEvent): ProposalNotice | null {
  const name = e.title?.trim() || String(e.detail?.serverId ?? "a service");
  const reason = typeof e.detail?.reason === "string" && e.detail.reason ? ` "${e.detail.reason}"` : "";
  switch (e.type) {
    case "connection.requested":
      return { title: `${name} requested`, body: `A teammate asked to connect ${name}. Review it in Connections.`, openSettings: "connections-requests", level: "priority" };
    case "connection.approved":
      return { title: `${name} approved`, body: `You can connect ${name} now.`, openSettings: "connections" };
    case "connection.declined":
      return { title: `${name} not approved`, body: `Your admin declined ${name}.${reason}`, openSettings: "connections" };
  }
  return null;
}

/** Plain-language notice, or null for events not worth interrupting for. */
export function noticeForEvent(e: ProposalEvent): ProposalNotice | null {
  if (e.type.startsWith("connection.")) return connectionNotice(e);
  const app = e.sourceSlug ? ` (${e.sourceSlug})` : "";
  const appId =
    (e.role === "owner" ? e.sourceAppId : e.installedAppId) ?? undefined;
  const requestId = e.requestId ?? undefined;
  if (e.role === "contributor") {
    switch (e.type) {
      case "proposal.accepted":
        return {
          title: "Proposal accepted",
          body: `${quoted(e.title)} is now in the app${app}.`,
          appId,
          requestId,
        };
      case "proposal.declined":
        return {
          title: "Proposal declined",
          body: `${quoted(e.title)} was declined. Your copy is unchanged.`,
          appId,
          requestId,
        };
      case "proposal.needs_update":
        return {
          title: "Proposal needs an update",
          level: "priority",
          body: `The app${app} changed since you sent ${quoted(e.title)}. Open it and choose Update & re-propose.`,
          appId,
          requestId,
        };
    }
    return null;
  }
  if (e.role === "owner" && e.type === "proposal.published") {
    return { title: `${e.title?.trim() || "The change"} is live`, body: `Everyone has it now${app}.`, appId, requestId };
  }
  if (e.role === "owner" && e.type === "proposal.publish_failed") {
    const why = typeof e.detail?.reason === "string" && e.detail.reason ? ` ${e.detail.reason}` : "";
    return {
      title: `Couldn't publish ${quoted(e.title)}`,
      level: "priority",
      body: `Nothing was published; it's still waiting for review.${why}`,
      appId,
      requestId,
    };
  }
  // v9: no notification for a Maintainer's merge. The copy pulls it and the
  // chip's status dialog says who published what (see lastMerge.ts).
  if (e.role === "owner" && e.type === "proposal.merged") return null;
  if (e.role === "owner" && e.type === "proposal.received") {
    return {
      title: "New proposal",
      level: "priority",
      body: `${quoted(e.title)} was proposed for your app${app}.`,
      appId,
      requestId,
    };
  }
  // Owner-side "needs update" only refreshes the inbox; the contributor acts.
  return null;
}

/** Publisher-side apps a Maintainer/Admin merged into: pull them. */
/** Latest merge per source app, for the status dialog's "Published by". */
export function latestMerges(events: ProposalEvent[]): LastMerge[] {
  const by = new Map<string, LastMerge>();
  for (const e of events) {
    if (e.role !== "owner" || e.type !== "proposal.merged" || !e.sourceAppId) continue;
    by.set(e.sourceAppId, {
      appId: e.sourceAppId,
      actorUserId: e.actorUserId ?? null,
      title: e.title ?? null,
      publishedDirectly: e.detail?.publishedDirectly === true,
      at: e.createdAt,
    });
  }
  return [...by.values()];
}

export function mergedSourceAppIds(events: ProposalEvent[]): string[] {
  const ids = new Set<string>();
  for (const e of events) {
    // proposal.published: your own background Accept merged; pull it like a teammate's merge.
    if (e.role === "owner" && (e.type === "proposal.merged" || e.type === "proposal.published") && e.sourceAppId) {
      ids.add(e.sourceAppId);
    }
  }
  return [...ids];
}

/** Collapse a burst (e.g. first poll after sleep) into at most `max` notices. */
export function summarizeNotices(
  events: ProposalEvent[],
  max = 3,
): ProposalNotice[] {
  const latestByRequest = new Map<string, ProposalEvent>();
  for (const e of events) {
    latestByRequest.set(`${e.role}:${e.requestId ?? e.id}`, e);
  }
  const notices = [...latestByRequest.values()]
    .map(noticeForEvent)
    .filter((n): n is ProposalNotice => n !== null);
  if (notices.length <= max) return notices;
  return [
    ...notices.slice(0, max - 1),
    {
      title: "Proposal updates",
      body: `${notices.length - (max - 1)} more proposal updates — open Paprwork to review.`,
    },
  ];
}

// ── Cursor persistence ──────────────────────────────────────────────────────

const CURSOR_FILE = path.join("data", "cloud-proposal-events-cursor.json");

type CursorFile = Record<string, string>;

async function readCursors(paprDir: string): Promise<CursorFile> {
  try {
    const raw = await fs.readFile(path.join(paprDir, CURSOR_FILE), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as CursorFile) : {};
  } catch {
    return {};
  }
}

async function writeCursor(
  paprDir: string,
  userKey: string,
  cursor: string,
): Promise<void> {
  const all = await readCursors(paprDir);
  all[userKey] = cursor;
  const target = path.join(paprDir, CURSOR_FILE);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  await fs.writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, "utf8");
  await fs.rename(tmp, target);
}

// ── Poll ────────────────────────────────────────────────────────────────────

export interface PollDeps {
  fetchEvents?: (
    since: string | undefined,
  ) => Promise<{ events: ProposalEvent[]; cursor: string } | null>;
  onRefresh?: (appIds: string[]) => void;
  onNotify?: (notices: ProposalNotice[]) => void;
  /** Pull apps someone else merged into (publisher side). */
  onMerged?: (sourceAppIds: string[]) => void;
  /** Persist who merged what, for the status dialog. */
  recordMerges?: (merges: LastMerge[]) => Promise<void>;
  /** Mentions from teammates (mention, mention.replied). */
  onCollab?: (events: ProposalEvent[]) => Promise<void>;
  /** Your proposal was accepted or declined: settle schema holds now, not on the next 5-min pull. */
  onDecided?: () => Promise<unknown>;
  /** billing.changed: the plan or balance changed on the server (Stripe webhook). */
  onBillingChanged?: () => void;
  /** Every event in the batch, after it was handled (fast poll after a background Accept). */
  onSeen?: (events: ProposalEvent[]) => void;
  /** Your proposal was merged: catch those copies up so their base is the merged version (audit D). */
  onOwnAccepted?: (installedAppIds: string[], requestIds?: Map<string, string>) => Promise<unknown>;
}

/** Your copies whose proposal was just accepted (merged into the publisher's app). */
export function ownAcceptedCopies(events: ProposalEvent[]): string[] {
  const ids = new Set<string>();
  for (const e of events) {
    if (e.role === "contributor" && e.type === "proposal.accepted" && e.installedAppId) ids.add(e.installedAppId);
  }
  return [...ids];
}

/** Copy → the accepted request id (latest in the batch). */
export function ownAcceptedRequestIds(events: ProposalEvent[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (e.role === "contributor" && e.type === "proposal.accepted" && e.installedAppId && e.requestId) {
      out.set(e.installedAppId, e.requestId);
    }
  }
  return out;
}

/**
 * Pull the merged version into each copy (three-way: newer local edits are
 * kept). The pull advances the copy's base commit, so the next proposal diffs
 * against what was merged and doesn't re-send its migrations (audit D). The
 * pre-propose check can't catch this: it compares the built app, and a
 * migration-only merge doesn't change it.
 */
async function defaultOwnAccepted(
  installedAppIds: string[],
  requestIds: Map<string, string> = new Map(),
): Promise<void> {
  const { getPaprAppsRoot } = await import("../../../core/utils/paprRoot.js");
  const { getCloudAppTrackSyncService } = await import("../CloudAppTrackSyncService.js");
  for (const id of installedAppIds) {
    try {
      await fs.access(path.join(getPaprAppsRoot(), id));
    } catch {
      continue; // copy isn't on this machine
    }
    try {
      // Files still as sent take the accepted version, so a hand merge
      // (Merge with Pen) replaces the contributor's side instead of conflicting.
      const requestId = requestIds.get(id);
      const r = await getCloudAppTrackSyncService().syncTrackApp(
        id,
        requestId ? { settleProposedRequestId: requestId } : {},
      );
      console.info(
        `[ProposalAccepted] ${id}: caught up to the merged version` +
          (r.conflictFiles.length ? ` (base kept: ${r.conflictFiles.length} conflict(s))` : ""),
      );
    } catch (err) {
      console.warn(`[ProposalAccepted] ${id}: catch-up failed:`, (err as Error).message.slice(0, 160));
    }
    notifyCloudSyncItemsStale(id);
  }
}

/** True when one of your own proposals was accepted or declined in this batch. */
export function hasOwnProposalDecision(events: ProposalEvent[]): boolean {
  return events.some(
    (e) => e.role === "contributor" && (e.type === "proposal.accepted" || e.type === "proposal.declined"),
  );
}

/**
 * Same settle the periodic pull runs. Without this, a contributor's copy stays
 * cut off from the team's data until startup, reconnect or a 5-min pull that
 * isn't skipped (audit finding A).
 */
async function defaultDecided(): Promise<unknown> {
  const { settleProposalHolds } = await import("../tursoReplica/settleProposalHolds.js");
  return settleProposalHolds();
}

async function defaultCollab(events: ProposalEvent[]): Promise<void> {
  const { handleCollabEvents } = await import("../collab/mentions.js");
  await handleCollabEvents(events);
}

async function defaultFetchEvents(
  since: string | undefined,
): Promise<{ events: ProposalEvent[]; cursor: string } | null> {
  const qs = since ? `?since=${encodeURIComponent(since)}` : "";
  const res = await cloudApiFetch(`/v1/cloud/apps/changes/events${qs}`, {
    timeoutMs: 15_000,
  });
  if (res.status === 404) return null; // server not deployed yet
  if (!res.ok) throw new Error(`events ${res.status}`);
  return (await res.json()) as { events: ProposalEvent[]; cursor: string };
}

/**
 * The server says this org's plan or balance changed. Clear the 10-minute credits-out flag at
 * once (a wrong guess costs one call that 402s and sets it again) and tell the UI to re-read
 * billing, which also clears stale upgrade notices. Before this, a purchase made in a browser
 * or on another device was only noticed when this window regained focus.
 */
export function defaultBillingChanged(): void {
  void import("../../../core/utils/paprQuota.js").then((m) => m.setPaprCreditsOut(false)).catch(() => undefined);
  broadcast({ type: "papr:billing-changed", data: {} });
}

function defaultRefresh(appIds: string[]): void {
  for (const id of appIds) notifyCloudSyncItemsStale(id);
  broadcast({ type: "cloud-change-requests:stale", data: {} });
}

/** Connections UI (requests list, badge, Request button state) refreshes on this. */
function refreshConnections(events: ProposalEvent[]): void {
  if (events.some((e) => e.type.startsWith("connection."))) {
    broadcast({ type: "mcp-org:stale", data: {} });
  }
}

const proposals = { type: "platform" as const, id: "proposals", name: "Proposals" };

/** One notice per request (or connection), so a later status updates it in place instead of pinging again. */
export function noticeInputFor(n: ProposalNotice, appName = "App"): NoticeInput {
  const owner = n.openSettings
    ? { kind: "account" as const, id: "settings", name: "Connectors & API Keys", section: n.openSettings }
    : n.appId
      ? { kind: "app" as const, id: n.appId, name: appName }
      : { kind: "account" as const, id: "proposals", name: "Proposals" };
  const key = n.requestId ? `proposal:${n.requestId}` : `${proposals.id}:${n.openSettings ?? "app"}:${n.title}:${n.body}`;
  return {
    key, kind: n.openSettings ? "connection" : "proposal", type: "event", level: n.level ?? "fyi",
    title: n.title, body: n.body, source: proposals, owner, actions: [{ label: "Open", intent: "open" }],
  };
}

/** The app's title on this machine, so its tab and the notice say its real name. */
function localAppTitle(appId: string | undefined, appsRoot: string): string {
  if (!appId) return "App";
  try {
    const m = JSON.parse(readFileSync(path.join(appsRoot, appId, "metadata.json"), "utf8")) as { title?: unknown };
    return typeof m.title === "string" && m.title.trim() ? m.title.trim() : "App";
  } catch {
    return "App";
  }
}

let cloudNotices: (() => boolean) | null = null;
void import("../notifications/noticeCloudSync.js").then((m) => { cloudNotices = m.cloudNoticesAvailable; }).catch(() => undefined);
function cloudNoticesAvailableSync(): boolean {
  return cloudNotices?.() ?? false;
}

/** Through notify(): route() decides OS vs dot (nothing pops while you're in Paprwork). */
function defaultNotify(notices: ProposalNotice[]): void {
  if (!notices.length) return;
  // The server's notices list has these now (memory notice_mirrors): one copy, synced across devices.
  if (cloudNoticesAvailableSync()) return;
  void import("../../../core/utils/paprRoot.js").then(({ getPaprAppsRoot }) => {
    const root = getPaprAppsRoot();
    for (const n of notices) notifyOne(n, localAppTitle(n.appId, root));
  }).catch((e) => console.warn("[proposalEvents] notify failed:", e));
}

function notifyOne(n: ProposalNotice, appName: string): void {
  {
    const input = noticeInputFor(n, appName);
    // A new status (needs update -> accepted) replaces the old one and is news, not a repeat.
    tryResolve(input.key);
    tryNotify(input);
  }
}

/**
 * Same follow-up as accepting a proposal yourself: pull the merged code (held
 * if it overlaps unpublished local edits, so the chip says Updates on web),
 * then rebuild outputs. Skips apps that aren't on this machine.
 */
function defaultMerged(sourceAppIds: string[]): void {
  for (const id of sourceAppIds) {
    void (async () => {
      const { getPaprAppsRoot } = await import("../../../core/utils/paprRoot.js");
      try {
        await fs.access(path.join(getPaprAppsRoot(), id));
      } catch {
        return;
      }
      // Consent rule (same as any remote commit): with unpublished local
      // edits nothing is applied; the chip shows Get updates instead.
      if (await hasUnpublishedLocalEdits(id)) {
        notifyCloudSyncItemsStale(id);
        // Code waits for consent, but the team's data doesn't: a merged schema
        // change is already live on the shared database. Pull it now instead of
        // on the next periodic pull (E2E #755: ~12 min behind).
        await pullLinkedDatabases(id);
        return;
      }
      const { followUpContributeApprove } = await import("../contributeApproveFollowUp.js");
      await followUpContributeApprove(id);
    })().catch((err: Error) => {
      console.warn(`[CloudSync] Pull after Maintainer merge failed for ${id}:`, err.message.slice(0, 120));
    });
  }
}

async function pullLinkedDatabases(appId: string): Promise<void> {
  const { getPaprAppsRoot } = await import("../../../core/utils/paprRoot.js");
  const { dbIdsInDataSources } = await import("../sharedPrimaryTursoResolve.js");
  const raw = await fs.readFile(path.join(getPaprAppsRoot(), appId, "data-sources.json"), "utf8").catch(() => undefined);
  const dbIds = dbIdsInDataSources(raw);
  if (dbIds.length === 0) return;
  const { scheduleTursoPullForDbIds } = await import("../tursoPullScheduler.js");
  scheduleTursoPullForDbIds(dbIds);
}

async function hasUnpublishedLocalEdits(appId: string): Promise<boolean> {
  const { getCloudSyncService } = await import("./cloudSyncSingleton.js");
  const sync = getCloudSyncService();
  if (!sync) return true; // can't tell: don't touch the files
  const { appNeedsOrderedFlushAsync } = await import("./pendingLocalUploads.js");
  return appNeedsOrderedFlushAsync(sync, appId);
}

let inFlight = false;

/**
 * One poll. Returns how many events were applied. Safe to call every
 * heartbeat: single-flight, and never throws.
 */
export async function pollProposalEvents(
  paprDir: string,
  userKey: string,
  deps: PollDeps = {},
): Promise<number> {
  if (inFlight) return 0;
  inFlight = true;
  try {
    const since = (await readCursors(paprDir))[userKey];
    const page = await (deps.fetchEvents ?? defaultFetchEvents)(since);
    if (!page) return 0;
    if (page.events.length > 0) {
      // Mentions between people ride the same feed; they open a chat instead of a share bar.
      const collab = page.events.filter((e) => e.type === "mention" || e.type === "mention.replied" || e.type === "mention.followup");
      if (collab.length) await (deps.onCollab ?? defaultCollab)(collab);
      // Goals/tasks/briefs/settings changed on another device (or a teammate assigned a task): pull.
      // Your notices changed (another device, a teammate, a proposal): pull them now.
      if (!deps.fetchEvents && page.events.some((e) => (e.type as string) === "notices.changed")) {
        void import("../notifications/noticeCloudSync.js").then((m) => m.scheduleNoticePull("changed elsewhere", 200)).catch(() => undefined);
      }
      // Plan changed or credits bought (Stripe webhook): forget "out of credits" and re-read billing now.
      if (page.events.some((e) => e.type === "billing.changed")) {
        (deps.onBillingChanged ?? defaultBillingChanged)();
      }
      if (!deps.fetchEvents && page.events.some((e) => e.type === "focus.changed")) {
        void import("../focusCloud/focusCloudSync.js").then((m) => m.scheduleFocusCloudSync("changed elsewhere", 500)).catch(() => undefined);
      }
      (deps.onRefresh ?? defaultRefresh)(appIdsToRefresh(page.events));
      if (!deps.onRefresh) refreshConnections(page.events);
      (deps.onNotify ?? defaultNotify)(summarizeNotices(page.events, Number.POSITIVE_INFINITY));
      if (hasOwnProposalDecision(page.events)) {
        await (deps.onDecided ?? defaultDecided)().catch((err: Error) => {
          console.warn("[ProposalHold] settle after proposal decision failed:", err?.message?.slice(0, 120));
        });
      }
      // After the settle: the copy's schema now matches the team's, so the pull's DB step is clean.
      const accepted = ownAcceptedCopies(page.events);
      if (accepted.length > 0) {
        await (deps.onOwnAccepted ?? defaultOwnAccepted)(accepted, ownAcceptedRequestIds(page.events)).catch(
          () => undefined,
        );
      }
      const merged = mergedSourceAppIds(page.events);
      if (merged.length > 0) {
        await (deps.recordMerges ?? ((m) => recordLastMerges(paprDir, m)))(
          latestMerges(page.events),
        ).catch(() => undefined);
        (deps.onMerged ?? defaultMerged)(merged);
      }
    }
    if (page.cursor && page.cursor !== since) {
      await writeCursor(paprDir, userKey, page.cursor);
    }
    noteSettledPublishes(page.events);
    deps.onSeen?.(page.events);
    return page.events.length;
  } catch (err) {
    console.warn(
      "[CloudSync] Proposal events poll failed:",
      (err as Error).message.slice(0, 120),
    );
    return 0;
  } finally {
    inFlight = false;
  }
}

/** True once a background Accept for one of these requests has finished (live or failed). */
export function publishSettled(events: ProposalEvent[], requestId: string): boolean {
  return events.some(
    (e) => e.requestId === requestId && (e.type === "proposal.published" || e.type === "proposal.publish_failed"),
  );
}

/** Requests whose background Accept finished, seen by any poll (heartbeat or fast). */
const settledPublishes = new Set<string>();
export function noteSettledPublishes(events: ProposalEvent[]): void {
  for (const e of events) {
    if (e.requestId && (e.type === "proposal.published" || e.type === "proposal.publish_failed")) {
      settledPublishes.add(e.requestId);
    }
  }
}

const fastPolls = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * After a background Accept: read the feed every few seconds until the
 * outcome arrives (or `forMs` passes), so Live flips from Publishing… within
 * seconds instead of on the next minute's heartbeat.
 */
export function pollUntilPublished(
  paprDir: string,
  userKey: string,
  requestId: string,
  opts: { everyMs?: number; forMs?: number; poll?: (dir: string, user: string) => Promise<unknown> } = {},
): void {
  const everyMs = opts.everyMs ?? 4_000;
  const until = Date.now() + (opts.forMs ?? 5 * 60_000);
  const prev = fastPolls.get(requestId);
  if (prev) clearTimeout(prev);
  settledPublishes.delete(requestId);
  const tick = async (): Promise<void> => {
    fastPolls.delete(requestId);
    await (opts.poll ?? pollProposalEvents)(paprDir, userKey).catch(() => undefined);
    if (settledPublishes.has(requestId) || Date.now() >= until) return;
    fastPolls.set(requestId, setTimeout(() => void tick(), everyMs));
  };
  fastPolls.set(requestId, setTimeout(() => void tick(), everyMs));
}
