/**
 * Published apps (apps.papr.ai) get the same workspace brand as the desktop.
 *
 * The host asks the memory server for the namespace's brand with the Cloud App
 * Host key and adds the same <style data-paprwork-brand> tag the desktop gateway
 * adds. Cached per namespace; a lookup failure just means no brand tag (the
 * Liquid Glass base falls back to the Papr look).
 */

import type { BrandTokens } from "../../../core/types/brand.js";
import { buildBrandCssVariables, buildBrandStyleTag } from "../BrandService.js";
import { normalizeBrandTokens } from "../brandNormalize.js";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { getCloudAppHostKey } from "./memoryRuntimeClient.js";

const TTL_MS = 60_000;
const MAX_ENTRIES = 2_000;
const cache = new Map<string, { tag: string; at: number }>();
const inflight = new Map<string, Promise<string>>();

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export function injectBrandStyleTag(html: string, tag: string): string {
  if (!tag || html.includes("data-paprwork-brand")) return html;
  if (html.includes("</head>")) return html.replace("</head>", `${tag}\n</head>`);
  return `${tag}\n${html}`;
}

async function loadTag(namespaceId: string, fetcher: Fetcher): Promise<string> {
  let key: string;
  try {
    key = getCloudAppHostKey();
  } catch {
    return "";
  }
  const url = `${getMemoryServerBaseUrl()}/v1/cloud/metadata/brand/host?namespace_id=${encodeURIComponent(namespaceId)}`;
  const res = await fetcher(url, {
    method: "GET",
    headers: { "X-Cloud-App-Host-Key": key, Accept: "application/json" },
    signal: AbortSignal.timeout(3_000),
  });
  if (!res.ok) return "";
  const body = (await res.json()) as { brand?: BrandTokens | null };
  if (!body.brand) return "";
  return buildBrandStyleTag(buildBrandCssVariables(normalizeBrandTokens(body.brand)));
}

export async function getPublishedBrandStyleTag(
  namespaceId: string,
  fetcher: Fetcher = fetch,
): Promise<string> {
  if (!namespaceId) return "";
  const hit = cache.get(namespaceId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.tag;
  const pending = inflight.get(namespaceId);
  if (pending) return pending;

  const p = loadTag(namespaceId, fetcher)
    .catch(() => hit?.tag ?? "")
    .then((tag) => {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
      cache.set(namespaceId, { tag, at: Date.now() });
      return tag;
    })
    .finally(() => inflight.delete(namespaceId));
  inflight.set(namespaceId, p);
  return p;
}

/** Tests and brand-change notifications. */
export function forgetPublishedBrand(namespaceId?: string): void {
  if (namespaceId) cache.delete(namespaceId);
  else cache.clear();
}
