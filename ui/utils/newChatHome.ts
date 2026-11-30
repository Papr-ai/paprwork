/**
 * New chat screen (paprwork#1179): what the empty chat says and suggests.
 *
 *   greeting        "What should we build first, Amir?" (new) / "What are we working on, Amir?"
 *   pillState       Connect your tools: under 3 connected asks with 3 suggestions, 3+ is quiet status
 *   discoverPicks   Community apps worth showing under the input (cover first, then most installed)
 *   appUses         Tools an app needs from the person installing it ("Uses Notion, Slack")
 *
 * Pure functions so the rules are tested without rendering the chat.
 */

import type { CommunityCatalogEntry } from "../../src/core/types/communityCatalog";
import { normalizeRequirements } from "../../src/core/types/bundles";

/** Minimal shape of GET /api/mcp/servers rows this screen needs. */
export interface HomeServer {
  id: string;
  name: string;
  url: string;
  state: string;
  requiresClientId?: boolean;
}

/** Popular one-click tools, best first. Only ids the gateway lists are shown. */
export const SUGGESTED_TOOL_IDS = [
  "notion", "linear", "github", "slack", "googledrive", "gmail", "hubspot",
  "atlassian", "asana", "airtable", "stripe", "googlecalendar",
];

export const QUIET_AT = 3;

/** "Amir Kabbara" -> "Amir"; "amir.kabbara@x.com" -> "Amir"; "amir+1100@x.com" -> "Amir". */
export function firstName(name: string | undefined | null): string {
  let n = (name ?? "").trim();
  if (n.includes("@")) n = n.split("@")[0].replace(/[._-]+/g, " ");
  const w = (n.trim().split(/\s+/)[0] ?? "").split("+")[0].replace(/\d+$/, "");
  if (w.length < 2 || !/^\p{L}/u.test(w)) return "";
  return w[0].toUpperCase() + w.slice(1);
}

export function greeting(name: string | undefined | null, isNewUser: boolean): string {
  const f = firstName(name);
  const who = f ? `, ${f}` : "";
  return isNewUser ? `What should we build first${who}?` : `What are we working on${who}?`;
}

export interface PillState {
  connected: HomeServer[];
  /** One-click tools not connected yet, best first. */
  suggested: HomeServer[];
  /** 3+ connected: the pill becomes "N connected · Add more". */
  quiet: boolean;
}

/**
 * `wanted` = tool ids the person's apps or likely first apps use; they rank above the popular list.
 */
export function pillState(servers: HomeServer[], wanted: string[] = []): PillState {
  const connected = servers.filter((s) => s.state === "connected");
  const free = servers.filter((s) => s.state === "disconnected" && !s.requiresClientId);
  const order = [...wanted, ...SUGGESTED_TOOL_IDS];
  const seen = new Set<string>();
  const suggested: HomeServer[] = [];
  for (const id of order) {
    const s = free.find((x) => x.id === id);
    if (s && !seen.has(s.id)) {
      seen.add(s.id);
      suggested.push(s);
    }
  }
  return { connected, suggested, quiet: connected.length >= QUIET_AT };
}

/** Apps someone can Get from the new chat: installable Community listings, cover first, most installed. */
export function discoverPicks(entries: CommunityCatalogEntry[] | undefined, limit = 6): CommunityCatalogEntry[] {
  return (entries ?? [])
    .filter((e) => e.source === "cloud" && e.codeInstallable && e.communityCatalogListed !== false && !e.isOwned)
    .map((e, i) => ({ e, i }))
    .sort(
      (a, b) =>
        Number(Boolean(b.e.coverUrl)) - Number(Boolean(a.e.coverUrl)) ||
        (b.e.installCount ?? 0) - (a.e.installCount ?? 0) ||
        a.i - b.i,
    )
    .slice(0, limit)
    .map(({ e }) => e);
}

/** Services the installer connects themselves (owner keys are the publisher's problem). */
export function appUses(entry: Pick<CommunityCatalogEntry, "requirements">, max = 3): string[] {
  if (!entry.requirements?.length) return [];
  const names: string[] = [];
  for (const spec of normalizeRequirements(entry.requirements)) {
    // Platform logins (LinkedIn, X…) are marked optional but are what the app runs on.
    if (spec.credentialScope === "owner" || (spec.required === false && spec.category !== "auth")) continue;
    const raw = (spec.service || spec.name || "").trim();
    const label = raw && raw === raw.toLowerCase() ? raw[0].toUpperCase() + raw.slice(1) : raw;
    if (label && !names.some((n) => n.toLowerCase() === label.toLowerCase())) names.push(label);
  }
  return names.slice(0, max);
}

/** Tool ids the Discover apps need, so the pill suggests what the shown apps use. */
export function toolsWantedBy(entries: CommunityCatalogEntry[], servers: HomeServer[]): string[] {
  const ids: string[] = [];
  for (const e of entries) {
    for (const label of appUses(e, 5)) {
      const l = label.toLowerCase().replace(/[^a-z0-9]/g, "");
      const s = servers.find((x) => x.id === l || x.name.toLowerCase().replace(/[^a-z0-9]/g, "") === l);
      if (s && !ids.includes(s.id)) ids.push(s.id);
    }
  }
  return ids;
}

export function getPrompt(entry: Pick<CommunityCatalogEntry, "name">): string {
  return `Get ${entry.name} and help me set it up.`;
}

/** Extra words the person added to the Get prompt, passed on to Pen after the install. */
export function extraFromGetPrompt(entry: Pick<CommunityCatalogEntry, "name">, sent: string): string {
  const t = sent.trim();
  const p = getPrompt(entry);
  if (!t || t === p) return "";
  return t.startsWith(p) ? t.slice(p.length).trim() : t;
}
