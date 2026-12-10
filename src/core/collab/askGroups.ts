/**
 * Asked of you, folded by Jev's topic. A topic with one ask is a plain row; two or more show the
 * top ask and "Show all N". Groups keep the list's order (by the first ask in each); untagged asks
 * stay where they were, ungrouped.
 */
export const TOPIC_NAME: Record<string, string> = {
  incidents: "Incidents", releases: "Releases", compliance: "Security + compliance", product: "Product",
  customers: "Customers", finance: "Finance", people: "People",
};

export type AskGroup<T> = { topic: string | null; name: string; items: T[] };

export function groupByTopic<T extends { topic?: string | null }>(items: T[]): AskGroup<T>[] {
  const out: AskGroup<T>[] = [];
  const at = new Map<string, AskGroup<T>>();
  for (const it of items) {
    const t = it.topic && TOPIC_NAME[it.topic] ? it.topic : null;
    if (!t) { out.push({ topic: null, name: "", items: [it] }); continue; }
    const g = at.get(t);
    if (g) g.items.push(it);
    else { const n = { topic: t, name: TOPIC_NAME[t], items: [it] }; at.set(t, n); out.push(n); }
  }
  return out;
}
