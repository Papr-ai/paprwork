/**
 * The desktop chat screen's data calls, answered on apps.papr.ai so /chat can use the desktop's own
 * components (NewChatHome, InputBar, MessageList). Same shapes as the desktop gateway:
 *   app:list                         your apps (memory /v1/cloud/apps/accessible) as Artifacts
 *   bundle:fetch-community-catalog   Discover (memory community listing) as a CommunityCatalog
 * Anything else stays desktop-only (the components already handle that quietly).
 */
import type { CommunityCatalog, CommunityCatalogEntry } from "../../../core/types/communityCatalog.js";
import { catalogMediaFields } from "../CommunityCatalogService.js";
import { fetchDiscoverEntries, fetchMyApps, type DiscoverEntry } from "./cloudAppDiscoverPage.js";

const appUrl = (e: DiscoverEntry) => e.shareUrl || `/${e.namespaceId}/${e.slug}/`;

export function toCatalogEntry(e: DiscoverEntry, me?: string): CommunityCatalogEntry {
  return {
    catalogId: `cloud:${e.appId ?? `${e.namespaceId}/${e.slug}`}`,
    source: "cloud",
    name: e.name ?? e.slug,
    description: e.description ?? "",
    version: "cloud",
    author: e.author ?? "Papr Cloud",
    tags: [],
    ...(e.icon ? { icon: e.icon } : {}),
    requiresDesktopForFullFunctionality: e.catalogRequiresDesktop ?? undefined,
    appId: e.appId,
    namespaceId: e.namespaceId,
    slug: e.slug,
    liveUrl: appUrl(e),
    codeInstallable: e.codeAccess === "install", // same Discover rule as the desktop
    liveViewable: true,
    visibility: e.visibility,
    isOwned: Boolean(me && e.publisherUserId === me),
    ...(typeof e.installCount === "number" ? { installCount: e.installCount } : {}),
    ...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
    ...(e.catalogCategory ? { category: e.catalogCategory } : {}),
    ...(e.catalogHeadline?.trim() ? { headline: e.catalogHeadline.trim() } : {}),
    ...catalogMediaFields(e.catalogMedia),
  } as CommunityCatalogEntry;
}

export async function runChatRpc(c: { token: string; userId?: string }, type: string): Promise<{ data: unknown } | null> {
  if (type === "app:list") {
    const apps = (await fetchMyApps(c.token)) ?? [];
    return {
      data: apps.map((e) => ({
        id: e.appId ?? `${e.namespaceId}/${e.slug}`,
        title: e.name ?? e.slug,
        type: "app",
        createdAt: e.updatedAt ?? "",
        updatedAt: e.updatedAt ?? "",
        ...(e.icon ? { icon: e.icon } : {}),
        description: e.description ?? undefined,
        liveUrl: appUrl(e),
      })),
    };
  }
  // Desktop-local lists (documents, desktop chats): none on the web. Chats live in /chat-api.
  if (type === "document:list" || type === "chat:list") return { data: [] };
  if (type === "bundle:fetch-community-catalog") {
    const entries = (await fetchDiscoverEntries()).map((e) => toCatalogEntry(e, c.userId));
    const catalog: CommunityCatalog = { schemaVersion: "1", scope: "global", entries, sources: { opensource: 0, cloud: entries.length } } as CommunityCatalog;
    return { data: catalog };
  }
  return null;
}
