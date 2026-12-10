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

/**
 * The status to save for a reply. The reply card's Send says "done", but a question back is never done:
 * the ask stays open and it's their turn. Can't (dismissed) is kept as you chose it.
 */
export function answerOutcome(status: "open" | "done" | "dismissed", reply: string | null | undefined, needsReply = false): { status: "open" | "done" | "dismissed"; theirs: boolean } {
  const theirs = status !== "dismissed" && (needsReply || asksBack(reply));
  return { status: theirs ? "open" : status, theirs };
}
