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

/** The app's folder: from Pen's own file path when it has one, else apps/ or orgs/<o>/namespaces/<n>/apps/ under paprHome. */
export async function findAppDir(paprHome: string, appId: string, args?: unknown): Promise<string | null> {
  const p = args && typeof args === "object" ? String((args as Record<string, unknown>).path ?? "") : "";
  const i = p.toLowerCase().indexOf(`/apps/${appId}`);
  const candidates: string[] = [];
  if (i >= 0) candidates.push(p.slice(0, i + 6 + appId.length));
  if (paprHome) {
    candidates.push(path.join(paprHome, "apps", appId));
    try {
      for (const org of await fs.readdir(path.join(paprHome, "orgs"))) {
        let nss: string[] = [];
        try { nss = await fs.readdir(path.join(paprHome, "orgs", org, "namespaces")); } catch { continue; }
        for (const ns of nss) candidates.push(path.join(paprHome, "orgs", org, "namespaces", ns, "apps", appId));
      }
    } catch { /* no orgs/ */ }
  }
  for (const dir of candidates) {
    try { await fs.access(path.join(dir, "metadata.json")); return dir; } catch { /* next */ }
  }
  return null;
}

/** One app-meta event per app per run, or null when the app has no metadata here. */
export async function readAppMeta(paprHome: string, appId: string, args?: unknown): Promise<Record<string, unknown> | null> {
  const dir = await findAppDir(paprHome, appId, args);
  if (!dir) return null;
  try {
    const meta = JSON.parse(await fs.readFile(path.join(dir, "metadata.json"), "utf8")) as Record<string, unknown>;
    const title = typeof meta.title === "string" ? meta.title.trim().slice(0, 80) : "";
    const icon = usableIcon(meta.icon);
    if (!title && !icon) return null;
    return { type: "app-meta", payload: { appId, ...(title ? { title } : {}), ...(icon ? { icon } : {}) } };
  } catch {
    return null;
  }
}
