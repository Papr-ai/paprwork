/**
 * "Pen thinks these are done": an ask you're waiting on where their latest word says it's finished
 * ("Done", "Merged", "Sent it over"), after your last message. Promises ("I'll have it done by 5")
 * and questions don't count. Pure, so desktop and web agree.
 */
export interface DoneInput { reply?: string | null; replyAt?: string | null; mine?: { at: string } | null }

const DONE = /\b(done|finished|merged|shipped|deployed|completed|complete|published|approved|fixed|resolved|sent|submitted|uploaded|all set|taken care of|wrapped up)\b/i;
const NOT_YET = /(\?|\b(not|n't|almost|will|i'll|going to|gonna|by|tomorrow|tonight|later|soon|when|once|after|still|working on|on it)\b)/i;

export function looksDone(w: DoneInput): boolean {
  const r = String(w.reply ?? "").trim();
  if (!r || !DONE.test(r) || NOT_YET.test(r)) return false;
  return !(w.mine && w.replyAt && w.mine.at > w.replyAt);
}
