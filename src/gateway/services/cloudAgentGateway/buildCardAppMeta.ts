/**
 * Build card: when Pen works on an app that already exists, tell memory its name and icon
 * (from the app's metadata.json) so the card header shows them. Memory folds "app-meta"
 * into progress.app and never forwards it to the browser as-is.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MAX_ICON = 60_000;

export function appIdsInArgs(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const a = args as Record<string, unknown>;
  const blob = ["appId", "id", "path", "filename"].map((k) => String(a[k] ?? "")).join(" ");
  return [...new Set(blob.match(UUID) ?? [])].map((s) => s.toLowerCase());
}

export function usableIcon(icon: unknown): string | undefined {
  const t = typeof icon === "string" ? icon.trim() : "";
  if (!t || t.length > MAX_ICON) return undefined;
  return /^<svg[\s>]/i.test(t) || /^data:image\/(png|jpeg|webp);base64,/.test(t) ? t : undefined;
}

/** One app-meta event per app per run, or null when the app has no metadata here. */
export async function readAppMeta(paprHome: string, appId: string): Promise<Record<string, unknown> | null> {
  if (!paprHome) return null;
  try {
    const meta = JSON.parse(await fs.readFile(path.join(paprHome, "apps", appId, "metadata.json"), "utf8")) as Record<string, unknown>;
    const title = typeof meta.title === "string" ? meta.title.trim().slice(0, 80) : "";
    const icon = usableIcon(meta.icon);
    if (!title && !icon) return null;
    return { type: "app-meta", payload: { appId, ...(title ? { title } : {}), ...(icon ? { icon } : {}) } };
  } catch {
    return null;
  }
}
