/**
 * Where an ask goes after you reply from Focus:
 *   a question back ("Which account?")  → their turn: it leaves your list and shows under Waiting on
 *   "On it" / "I'll do it Thursday"     → stays yours, in progress
 * Done and Can't close it (their own buttons). Pen's answer_mention says so explicitly with needsReply.
 */
export function asksBack(reply: string | null | undefined): boolean {
  const t = String(reply ?? "").trim();
  if (!t) return false;
  // The last sentence is a question: the next move is theirs.
  const last = t.split(/(?<=[.!?])\s+/).filter(Boolean).pop() ?? t;
  return /\?\s*["')\]]*\s*$/.test(last);
}
