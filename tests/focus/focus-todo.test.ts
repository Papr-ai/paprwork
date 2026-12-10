import { describe, expect, it, vi } from "vitest";
vi.mock("../../ui/components/Focus/page/focusApi", () => ({ focusApi: {}, openChat: () => undefined }));
vi.mock("../../ui/components/Focus/page/TasksView", () => ({ TaskRow: () => null }));
vi.mock("../../ui/components/Focus/page/BriefCards", () => ({}));
import { rankTodos } from "../../ui/components/Focus/page/TodoSection";
import { pickDecisions } from "../../ui/components/Focus/page/brief";

const day = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const task = (id: string, due: string | null) => ({ id, title: id, status: "open", owner: "me", due, goal_id: null, entity_ref: null });

describe("To do", () => {
  it("late first, then soonest; a decision leads its tier; undated last", () => {
    const dec = { _id: "d1", title: "Route SLO alerts" } as never;
    const r = rankTodos([task("later", day(5)), task("none", null), task("late", day(-2))], [dec]);
    expect(r.map((x) => (x.kind === "task" ? x.t.id : "decide"))).toEqual(["late", "later", "decide", "none"]);
  });
  it("pulls Decisions Pending out of the brief", () => {
    const s = [{ type: "priorities", title: "Next Steps", items: [{}] }, { type: "alerts", title: "Decisions Pending", items: [{ title: "x" }] }] as never;
    const { decisions, sections } = pickDecisions(s);
    expect(decisions).toHaveLength(1);
    expect(sections.map((x: { title: string }) => x.title)).toEqual(["Next Steps"]);
  });
});
