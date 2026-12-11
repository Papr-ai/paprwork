/**
 * Is this the same piece of work, said a little differently? ("Send the Techstars team the Papr OAuth
 * approval request" vs "...OAuth client and callback approval request".) Word overlap, no model:
 * To do uses it to drop tasks that already show as an ask, a Waiting on, today's plan or each other.
 */
const STOP = new Set(["the", "a", "an", "and", "or", "to", "of", "in", "on", "for", "with", "by", "this", "that", "my", "your", "is", "be", "it"]);
const words = (s: string) => new Set(String(s || "").toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, " ").split(" ").filter((w) => w && !STOP.has(w)));

export function sameItem(a: string, b: string): boolean {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  const small = Math.min(A.size, B.size);
  return n / (A.size + B.size - n) >= 0.6 || (small >= 3 && n / small >= 0.85);
}

/** Keep the first of each piece of work; drop anything that matches `against` (shown elsewhere). */
export function dedupeItems<T>(items: T[], title: (t: T) => string, against: string[] = []): T[] {
  const seen = [...against];
  return items.filter((t) => { const x = title(t); if (seen.some((s) => sameItem(s, x))) return false; seen.push(x); return true; });
}
