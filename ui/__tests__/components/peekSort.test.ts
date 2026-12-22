import { describe, expect, it } from "vitest";
import { organizePeek } from "../../components/Sidebar/peekSort";
import type { PeekGroup } from "../../components/Sidebar/RailPeek";

const now = new Date("2026-12-22T15:00:00").getTime();
const row = (id: string, at: string, extra: Record<string, unknown> = {}) => ({ id, title: id, at, onOpen: () => {}, ...extra });
const groups = (): PeekGroup[] => [
  { title: "Pinned", pinned: true, rows: [row("pin", "2026-12-01T10:00:00")] },
  {
    title: "Recent",
    rows: [
      row("a", "2026-12-22T09:00:00", { group: { name: "Sales", color: "#0161E0" }, people: ["Dana"] }),
      row("b", "2026-12-21T09:00:00", { people: ["Dana", "Shawkat"] }),
      row("c", "2026-12-18T09:00:00", { group: { name: "Sales", color: "#0161E0" } }),
      row("d", "2026-11-01T09:00:00"),
    ],
  },
];
const shape = (gs: PeekGroup[]) => gs.map((g) => `${g.title}:${g.rows.map((r) => r.id).join(",")}`);

describe("organizePeek", () => {
  it("date: Pinned on top, then Today / Yesterday / This week / Earlier", () => {
    expect(shape(organizePeek(groups(), "date", now))).toEqual(["Pinned:pin", "Today:a", "Yesterday:b", "This week:c", "Earlier:d"]);
  });
  it("group: one section per group with its color, Not in a group last", () => {
    const out = organizePeek(groups(), "group", now);
    expect(shape(out)).toEqual(["Pinned:pin", "Sales:a,c", "Not in a group:b,d"]);
    expect(out[1].color).toBe("#0161E0");
  });
  it("person: a chat with two people shows under both, Just you last", () => {
    expect(shape(organizePeek(groups(), "person", now))).toEqual(["Pinned:pin", "Dana:a,b", "Shawkat:b", "Just you:c,d"]);
  });
});
