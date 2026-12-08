import { describe, expect, it, vi, beforeEach } from "vitest";

let chat = "c1";
vi.mock("./context.js", () => ({ getCurrentChatId: () => chat }));
const { askUserTool, formatAsk, resetAskUserCounts, MAX_ASKS_PER_CHAT } = await import("./askUser.js");

const run = (a: unknown) => (askUserTool as any).execute(a);
const Q = { question: "Which sheet holds your leads?", options: ["Sales 2026", "Leads (old)", "Make a new one"], recommended: 0 };

describe("ask_user", () => {
  beforeEach(() => { resetAskUserCounts(); chat = "c1"; });

  it("returns the question, options and a texted form", async () => {
    const r = await run(Q);
    expect(r.success).toBe(true);
    expect(r.data.options).toHaveLength(3);
    expect(r.data.text).toContain("1. Sales 2026 (my pick)");
    expect(r.data.text).toContain("tell me in your own words");
  });

  it(`allows at most ${MAX_ASKS_PER_CHAT} questions per chat, then says decide`, async () => {
    for (let i = 0; i < MAX_ASKS_PER_CHAT; i++) expect((await run(Q)).success).toBe(true);
    const r = await run(Q);
    expect(r.success).toBe(false);
    expect(r.hint).toMatch(/Decide yourself/);
    chat = "c2";
    expect((await run(Q)).success).toBe(true);
  });

  it("drops an out-of-range pick", async () => {
    expect((await run({ ...Q, recommended: 3 })).data.recommended).toBeUndefined();
  });

  it("never asks them to type a number only", () => {
    expect(formatAsk({ question: "Send it now?", options: ["Yes", "No"] })).not.toMatch(/Reply 1/);
  });
});
