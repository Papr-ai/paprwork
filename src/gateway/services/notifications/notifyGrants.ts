/**
 * Who may notify as which app from a script. A job or backend action gets a grant for its own app
 * when it starts (PAPR_NOTIFY_TOKEN) and loses it when it exits, so the app on a notice always comes
 * from the job's appIds or the action's app, never from what the script says.
 */
import { randomBytes } from "node:crypto";

interface Grant { appId: string; expiresAt: number }
const grants = new Map<string, Grant>();
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;

function prune(): void {
  const now = Date.now();
  for (const [t, g] of grants) if (g.expiresAt <= now) grants.delete(t);
}

/** A grant for one run. Returns the env to hand the process and a release for when it exits. */
export function leaseNotifyGrant(appId: string | undefined, ttlMs = DEFAULT_TTL_MS): { env: Record<string, string>; release: () => void } {
  if (!appId) return { env: {}, release: () => {} };
  prune();
  const token = randomBytes(24).toString("hex");
  grants.set(token, { appId, expiresAt: Date.now() + ttlMs });
  return { env: { PAPR_NOTIFY_TOKEN: token }, release: () => { grants.delete(token); } };
}

/** The app a token was granted for, or null when it's unknown, revoked or expired. */
export function appForNotifyToken(token: string | undefined | null): string | null {
  const t = token?.trim();
  if (!t) return null;
  const g = grants.get(t);
  if (!g) return null;
  if (g.expiresAt <= Date.now()) { grants.delete(t); return null; }
  return g.appId;
}
