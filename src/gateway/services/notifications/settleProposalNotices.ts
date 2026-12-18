/**
 * A "proposed changes" / "needs an update" notice stays open until the proposal is decided.
 * The server clears it on accept / decline / supersede, but anything it missed (e.g. a Maintainer
 * deciding their own proposal, before memory#fix) kept a blue dot on the app forever, with nothing
 * left to review. This closes those here: any open proposal notice whose proposal is no longer
 * pending or preparing is resolved, which also marks it done on the server (every device clears).
 *
 * Only ids the server reports are touched: a proposal we can't see (another org, a server error)
 * keeps its notice. Runs from the heartbeat, at most every few minutes. Never throws.
 */
import { cloudApiFetch } from "../../utils/cloudApiClient.js";
import type { Notice } from "../../../core/types/notices.js";

const OPEN = new Set(["pending", "preparing"]);
const KINDS = new Set(["proposal.received", "proposal.needs_update", "proposal"]);
const EVERY_MS = 5 * 60 * 1000;

/** Keys of open proposal notices whose proposal is known and decided. */
export function staleProposalKeys(open: Notice[], status: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const n of open) {
    if (!KINDS.has(n.kind) || !n.key.startsWith("proposal:")) continue;
    // Legacy desktop "proposal" notices: only the ones that wait on you (an FYI expires on its own).
    if (n.kind === "proposal" && n.level === "fyi") continue;
    const s = status.get(n.key.slice("proposal:".length));
    if (s && !OPEN.has(s)) out.push(n.key);
  }
  return out;
}

export interface SettleDeps {
  listOpen: () => Notice[];
  resolve: (key: string) => boolean;
  fetchStatuses: () => Promise<Map<string, string>>;
}

async function fetchList(path: string): Promise<{ id?: unknown; status?: unknown }[] | null> {
  const res = await cloudApiFetch(path, { timeoutMs: 15_000 });
  if (!res.ok) return null;
  const body = (await res.json()) as { requests?: { id?: unknown; status?: unknown }[] };
  return Array.isArray(body.requests) ? body.requests : null;
}

/** Status of every proposal you can see: to your apps (incoming) and from your copies (outgoing). */
async function defaultStatuses(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const path of ["/v1/cloud/apps/changes/incoming", "/v1/cloud/apps/changes/outgoing"]) {
    const rows = await fetchList(path).catch(() => null);
    for (const r of rows ?? []) {
      if (typeof r.id === "string" && typeof r.status === "string") map.set(r.id, r.status);
    }
  }
  return map;
}

async function defaultDeps(): Promise<SettleDeps> {
  const { getNoticeService } = await import("./NoticeService.js");
  const svc = getNoticeService();
  return { listOpen: () => svc.listOpen(), resolve: (k) => svc.resolve(k), fetchStatuses: defaultStatuses };
}

/** One sweep. Returns the keys it closed. */
export async function settleProposalNotices(deps?: SettleDeps): Promise<string[]> {
  const d = deps ?? (await defaultDeps());
  const candidates = d.listOpen().filter((n) => KINDS.has(n.kind) && n.key.startsWith("proposal:"));
  if (!candidates.length) return []; // nothing open: skip the network
  const stale = staleProposalKeys(candidates, await d.fetchStatuses());
  for (const k of stale) d.resolve(k);
  if (stale.length) console.info(`[Notices] closed ${stale.length} decided proposal notice(s)`);
  return stale;
}

let last = 0;
let running = false;

/** Heartbeat entry: throttled and single-flight. */
export function maybeSettleProposalNotices(now = Date.now()): void {
  if (running || now - last < EVERY_MS) return;
  last = now;
  running = true;
  void settleProposalNotices()
    .catch((e: Error) => console.warn("[Notices] proposal settle skipped:", e.message.slice(0, 120)))
    .finally(() => { running = false; });
}

/** After a workspace switch the next heartbeat sweeps the new workspace straight away. */
export function resetProposalSettleThrottle(): void {
  last = 0;
}
