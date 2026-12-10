/** The due tag on a Focus item: only from a real date, hover says who set it. Late is red, today amber. */
import { dueTag } from "../../../../src/core/collab/dueTag";

export function DueChip({ due, from }: { due?: string | null; from?: string | null }) {
  const t = dueTag(due, from);
  return t ? <span className={`hdue is-${t.tone}`} title={t.title}>{t.text}</span> : null;
}
