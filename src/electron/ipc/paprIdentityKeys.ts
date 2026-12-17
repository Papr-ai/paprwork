/**
 * Papr sign-in keys the gateway caches. When any of them changes (sign in,
 * sign out, session refresh) the gateway must drop ALL of them: it caches each
 * key for the life of the process, and a stale PAPR_SESSION_TOKEN after a
 * re-sign-in made the app host reject the desktop (403 on app-revision.json,
 * so "update available" never showed for teammates).
 */
export const PAPR_IDENTITY_KEYS = [
  "PAPR_API_KEY",
  "PAPR_SESSION_TOKEN",
  "PAPR_REFRESH_TOKEN",
] as const;

export function invalidatePaprIdentityKeys(
  invalidate: (keyName: string) => void,
): void {
  for (const name of PAPR_IDENTITY_KEYS) invalidate(name);
}
