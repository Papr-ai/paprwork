/**
 * Workspace brand shared across the team.
 *
 * The cloud record (memory server /v1/cloud/metadata/brand) is the source of
 * truth: one brand per namespace, members read it, builders change it.
 * workspace/brand.json stays as the local copy so apps keep their brand
 * offline, and BRAND.md is regenerated from it for agent context.
 *
 * Flow:
 *  - pull (startup + every few minutes): cloud → brand.json + BRAND.md
 *  - first run: cloud empty and this user can edit → upload local brand.json
 *  - push (after a local edit by an editor): brand.json → cloud
 */

import { createHash } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { getPaprWorkspaceDir } from "../../core/utils/paprRoot.js";
import type { BrandTokens } from "../../core/types/brand.js";
import { normalizeBrandTokens } from "./brandNormalize.js";
import { cloudApiFetch } from "../utils/cloudApiClient.js";
import { renderBrandMarkdown } from "./brandMarkdown.js";

export interface CloudBrandRecord {
  brand: BrandTokens | null;
  updatedAt: string | null;
  canEdit: boolean;
}

export type BrandSyncResult =
  | { action: "pulled" | "uploaded" | "unchanged" | "offline"; canEdit: boolean }
  | { action: "error"; error: string; canEdit: boolean };

const STATE_FILE = ".brand-sync.json";

interface BrandSyncState {
  /** updatedAt of the cloud record last written to brand.json. */
  cloudUpdatedAt?: string;
  canEdit?: boolean;
  /** Hash of the brand.json we last wrote: a different file means a local edit. */
  localHash?: string;
}

export function brandHash(brand: BrandTokens | null): string {
  if (!brand) return "";
  const { sources: _sources, ...rest } = brand;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 32);
}

function brandJsonPath(): string {
  return path.join(getPaprWorkspaceDir(), "brand.json");
}

function brandMdPath(): string {
  return path.join(getPaprWorkspaceDir(), "BRAND.md");
}

function statePath(): string {
  return path.join(getPaprWorkspaceDir(), "brand", STATE_FILE);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeFileAtomic(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, content, "utf8");
  await fs.rename(tmp, file);
}

export function brandHasContent(brand: BrandTokens | null | undefined): boolean {
  if (!brand) return false;
  const values = [
    brand.name,
    brand.voice,
    brand.style,
    ...Object.values(brand.colors ?? {}),
    ...Object.values(brand.fonts ?? {}),
    ...Object.values(brand.logo ?? {}),
  ];
  return values.some((v) => typeof v === "string" && v.trim().length > 0);
}

export async function fetchCloudBrand(): Promise<CloudBrandRecord> {
  const res = await cloudApiFetch("/v1/cloud/metadata/brand", { method: "GET", timeoutMs: 15_000 });
  if (!res.ok) {
    throw new Error(`brand fetch failed (${res.status}): ${(await res.text()).slice(0, 120)}`);
  }
  const body = (await res.json()) as Partial<CloudBrandRecord>;
  return {
    brand: body.brand && brandHasContent(body.brand) ? normalizeBrandTokens(body.brand) : null,
    updatedAt: body.updatedAt ?? null,
    canEdit: body.canEdit === true,
  };
}

export async function pushCloudBrand(brand: BrandTokens, updatedAt: string): Promise<CloudBrandRecord> {
  const res = await cloudApiFetch("/v1/cloud/metadata/brand", {
    method: "PUT",
    body: { brand, updatedAt },
    timeoutMs: 15_000,
  });
  if (res.status === 403) {
    throw new Error("Only workspace admins can change the brand.");
  }
  if (!res.ok) {
    throw new Error(`brand upload failed (${res.status}): ${(await res.text()).slice(0, 160)}`);
  }
  const body = (await res.json()) as Partial<CloudBrandRecord>;
  return { brand: body.brand ?? brand, updatedAt: body.updatedAt ?? updatedAt, canEdit: true };
}

async function writeLocalBrand(brand: BrandTokens, state: BrandSyncState): Promise<void> {
  await writeFileAtomic(brandJsonPath(), `${JSON.stringify(brand, null, 2)}\n`);
  await writeFileAtomic(brandMdPath(), renderBrandMarkdown(brand));
  const localHash = brandHash(normalizeBrandTokens(brand));
  await writeFileAtomic(statePath(), `${JSON.stringify({ ...state, localHash }, null, 2)}\n`);
}

export async function readLocalBrand(): Promise<BrandTokens | null> {
  const raw = await readJson<unknown>(brandJsonPath());
  return raw ? normalizeBrandTokens(raw) : null;
}

export async function readBrandSyncState(): Promise<BrandSyncState> {
  return (await readJson<BrandSyncState>(statePath())) ?? {};
}

/** Cloud wins. The only upload here is the one-time move of an existing local brand. */
export async function syncWorkspaceBrand(): Promise<BrandSyncResult> {
  let cloud: CloudBrandRecord;
  try {
    cloud = await fetchCloudBrand();
  } catch (err) {
    const msg = (err as Error).message;
    if (/PAPR_API_KEY not configured|fetch failed|aborted/i.test(msg)) {
      return { action: "offline", canEdit: false };
    }
    return { action: "error", error: msg, canEdit: false };
  }

  const state = await readBrandSyncState();
  const local = await readLocalBrand();
  const localEdited =
    Boolean(state.localHash) && brandHasContent(local) && brandHash(local) !== state.localHash;

  // An admin (or the agent on their behalf) edited brand.json since the last sync:
  // that edit is the newest brand, so it goes to the whole workspace.
  if (localEdited && cloud.canEdit) {
    const saved = await pushCloudBrand(local!, new Date().toISOString());
    await writeLocalBrand(normalizeBrandTokens(saved.brand), {
      cloudUpdatedAt: saved.updatedAt ?? undefined,
      canEdit: true,
    });
    return { action: "uploaded", canEdit: true };
  }
  if (localEdited && !cloud.canEdit && cloud.brand) {
    console.warn("[Brand] local brand.json edit discarded: only workspace admins can change the brand");
  }

  if (cloud.brand && cloud.updatedAt) {
    if (state.cloudUpdatedAt === cloud.updatedAt && !localEdited) {
      if (state.canEdit !== cloud.canEdit) {
        await writeFileAtomic(statePath(), `${JSON.stringify({ ...state, canEdit: cloud.canEdit }, null, 2)}\n`);
      }
      return { action: "unchanged", canEdit: cloud.canEdit };
    }
    await writeLocalBrand(cloud.brand, { cloudUpdatedAt: cloud.updatedAt, canEdit: cloud.canEdit });
    return { action: "pulled", canEdit: cloud.canEdit };
  }

  // Cloud has no brand yet. An editor's existing local brand becomes the workspace brand.
  if (cloud.canEdit && brandHasContent(local)) {
    const saved = await pushCloudBrand(local!, new Date().toISOString());
    await writeLocalBrand(normalizeBrandTokens(saved.brand), {
      cloudUpdatedAt: saved.updatedAt ?? undefined,
      canEdit: true,
    });
    return { action: "uploaded", canEdit: true };
  }
  return { action: "unchanged", canEdit: cloud.canEdit };
}

/** Save a brand change for the whole workspace (editors only), then refresh the local copy. */
export async function saveWorkspaceBrand(brand: BrandTokens): Promise<CloudBrandRecord> {
  const clean = normalizeBrandTokens(brand);
  const saved = await pushCloudBrand(clean, new Date().toISOString());
  const stored = normalizeBrandTokens(saved.brand);
  await writeLocalBrand(stored, { cloudUpdatedAt: saved.updatedAt ?? undefined, canEdit: true });
  return { ...saved, brand: stored };
}

const PULL_INTERVAL_MS = 5 * 60_000;
let pullTimer: NodeJS.Timeout | null = null;

export function startWorkspaceBrandSync(): void {
  if (pullTimer) return;
  const run = () => {
    void syncWorkspaceBrand().then((r) => {
      if (r.action === "pulled" || r.action === "uploaded") {
        console.log(`[Brand] workspace brand ${r.action}`);
      } else if (r.action === "error") {
        console.warn("[Brand] sync:", r.error.slice(0, 160));
      }
    });
  };
  setTimeout(run, 5_000).unref?.();
  pullTimer = setInterval(run, PULL_INTERVAL_MS);
  pullTimer.unref?.();
}
