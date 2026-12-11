/**
 * Who an ask went to, unambiguously: the email shows only when someone else in the org (you included)
 * shares their first name. "Amir Kabbara", "Amir (test)" and "amir+1" are all "amir".
 */
export interface Person { userId: string; displayName: string; email: string }

/** First name, lower case; an email-style name ("amir+1", "amir.k") counts by its leading word. */
export const firstName = (n: string) => String(n || "").trim().toLowerCase().split(/[\s+._@()-]+/).filter(Boolean)[0] ?? "";

/** team = everyone in the org, including you (asking "Amir (test)" while you're Amir must show the email). */
export function toEmail(w: { toName: string; toUserId?: string }, team: Person[]): string | null {
  const to = (w.toUserId && team.find((m) => m.userId === w.toUserId)) || null;
  if (!to?.email) return null;
  const f = firstName(to.displayName);
  return f && team.some((m) => m.userId !== to.userId && firstName(m.displayName) === f) ? to.email : null;
}
