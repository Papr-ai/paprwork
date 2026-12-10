/** Who an ask went to, unambiguously: the email shows only when another teammate shares their first name ("Amir"). */
export interface Person { userId: string; displayName: string; email: string }

const first = (n: string) => String(n || "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";

export function toEmail(w: { toName: string; toUserId?: string }, team: Person[]): string | null {
  const to = (w.toUserId && team.find((m) => m.userId === w.toUserId)) || null;
  if (!to) return null;
  return team.some((m) => m.userId !== to.userId && first(m.displayName) === first(to.displayName)) ? to.email : null;
}
