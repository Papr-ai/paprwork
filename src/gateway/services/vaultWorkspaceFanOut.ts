/**
 * Push "all workspaces" personal keys (e.g. the Claude / ChatGPT sign-in) to the
 * cloud vault of every workspace on this Mac, not only the open one.
 *
 * Desktop reads `_shared` keys in every workspace, but the regular vault push only
 * targets the active org — so web/cloud runs in other workspaces kept a stale
 * (often revoked) copy until the user happened to open that workspace and the push
 * succeeded there. Each org gets its own push (the server rejects the whole batch
 * if the caller is not a member of any targetOrgId), its own fingerprints, and its
 * own failure record.
 */

import fs from "node:fs";
import path from "node:path";
import type { CloudVaultKeyEntry } from "../../core/utils/cloudReposScope.js";
import {
  buildCloudVaultRequestBody,
} from "../../core/utils/cloudReposScope.js";
import { getPaprBaseDir, getPaprworkBaseDir } from "../../core/utils/paprWorkspace.js";
import { computeVaultPushFingerprint } from "../utils/vaultPushFingerprint.js";

const STATE_FILENAME = "vault-fanout-fingerprints.json";
const NOT_ORGS = new Set(["_shared", "_local"]);

export interface FanOutFailure {
  organizationId: string;
  status: number;
  error: string;
  at: string;
}

export interface FanOutResult {
  pushed: string[];
  skipped: string[];
  failures: FanOutFailure[];
}

type FanOutState = Record<string, Record<string, string>>;

function statePath(): string {
  return (
    process.env.PAPR_VAULT_FANOUT_STATE_PATH?.trim() ||
    path.join(getPaprworkBaseDir(), STATE_FILENAME)
  );
}

function readState(): FanOutState {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(), "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as FanOutState;
    }
  } catch {
    /* missing or corrupt — push everything once */
  }
  return {};
}

function writeState(next: FanOutState): void {
  const file = statePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
}

/** Org ids of every workspace opened on this Mac (one folder per org). */
export function listLocalWorkspaceOrgIds(
  baseDir: string = getPaprworkBaseDir(),
): string[] {
  try {
    return fs
      .readdirSync(path.join(baseDir, "orgs"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && !NOT_ORGS.has(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Orgs the signed-in user belongs to, from the desktop's workspace cache
 * (`~/Papr/data/papr-workspace-cache.json`, written by sign-in). Only orgs that
 * are both cached for THIS user and have a local folder are targeted, so we never
 * push into workspaces left behind by another account or one you have left.
 */
export function listMemberWorkspaceOrgIds(input: {
  userId: string | undefined;
  cachePath?: string;
  localOrgIds?: string[];
}): string[] {
  const userId = (input.userId ?? "").trim();
  if (!userId) return [];
  const file =
    input.cachePath ?? path.join(getPaprBaseDir(), "data", "papr-workspace-cache.json");
  let member: Set<string>;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      userId?: string;
      workspaces?: Array<{ organizationId?: string }>;
    };
    if (parsed.userId !== userId) return [];
    member = new Set(
      (parsed.workspaces ?? [])
        .map((w) => (w.organizationId ?? "").trim())
        .filter(Boolean),
    );
  } catch {
    return [];
  }
  const local = input.localOrgIds ?? listLocalWorkspaceOrgIds();
  return local.filter((id) => member.has(id));
}

/** Personal (user-scoped) entries only — team-shared keys stay in their own org. */
export function selectFanOutEntries(
  entries: CloudVaultKeyEntry[],
  allWorkspaceNames: ReadonlySet<string>,
): CloudVaultKeyEntry[] {
  return entries.filter(
    (e) =>
      allWorkspaceNames.has(e.name) &&
      (e.shareScope ?? "user") === "user" &&
      !e.targetOrgId,
  );
}

export async function fanOutPersonalKeysToWorkspaces(input: {
  gatewayPort: number;
  entries: CloudVaultKeyEntry[];
  activeOrgId: string | null | undefined;
  signal?: AbortSignal;
  orgIds?: string[];
  fetchImpl?: typeof fetch;
}): Promise<FanOutResult> {
  const result: FanOutResult = { pushed: [], skipped: [], failures: [] };
  if (input.entries.length === 0) return result;

  const active = (input.activeOrgId ?? "").trim();
  const orgIds = (input.orgIds ?? listLocalWorkspaceOrgIds()).filter(
    (id) => id && id !== active,
  );
  if (orgIds.length === 0) return result;

  const doFetch = input.fetchImpl ?? fetch;
  const state = readState();

  for (const orgId of orgIds) {
    input.signal?.throwIfAborted();
    const prior = state[orgId] ?? {};
    const targeted = input.entries.map((e) => ({ ...e, targetOrgId: orgId }));
    const toPush = targeted.filter(
      (e) => prior[e.name] !== computeVaultPushFingerprint(e),
    );
    if (toPush.length === 0) {
      result.skipped.push(orgId);
      continue;
    }
    try {
      const resp = await doFetch(
        `http://127.0.0.1:${input.gatewayPort}/api/cloud/vault/sync`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildCloudVaultRequestBody(toPush, "user")),
          signal: input.signal,
        },
      );
      if (!resp.ok) {
        const text = (await resp.text()).slice(0, 240);
        result.failures.push({ organizationId: orgId, status: resp.status, error: text, at: new Date().toISOString() });
        continue;
      }
      const body = (await resp.json()) as { conflicts?: Array<{ name: string }> };
      const refused = new Set((body.conflicts ?? []).map((c) => c.name.trim().toUpperCase()));
      const next = { ...prior };
      for (const e of toPush) {
        if (!refused.has(e.name.trim().toUpperCase())) next[e.name] = computeVaultPushFingerprint(e);
      }
      state[orgId] = next;
      writeState(state);
      result.pushed.push(orgId);
    } catch (err) {
      if (input.signal?.aborted) throw err;
      result.failures.push({
        organizationId: orgId,
        status: 0,
        error: err instanceof Error ? err.message : String(err),
        at: new Date().toISOString(),
      });
    }
  }
  return result;
}
