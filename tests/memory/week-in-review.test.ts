/**
 * Week in review: facts come from what Papr recorded, the arc is fixed in code (peak–end: quiet before
 * the peak, end on three moves), and the model only writes words — any line with a number the facts
 * don't contain is dropped.
 */
import { describe, expect, it } from "vitest";
import { buildFacts, type RawWeek } from "../../src/gateway/services/weekReview/facts.js";
import { baseMoves, buildStory, isEmptyWeek, peakGoal, quietGoal } from "../../src/gateway/services/weekReview/story.js";
import { allowedNumbers, grounded, parseJson, sanitizeCopy, writeCopy } from "../../src/gateway/services/weekReview/writer.js";
import { isWeekKey, lastFullWeek, rangeLabel, recentWeeks, weekBounds } from "../../src/gateway/services/weekReview/weeks.js";

const H = 3_600_000;
const raw: RawWeek = {
  week: "2026-11-23",
  chats: [
    { id: "c1", title: "Investor follow-ups", day: 0, ms: 2 * H },
    { id: "c1", title: "Investor follow-ups", day: 2, ms: 3 * H },
    { id: "c2", title: "Pretraining eval harness", day: 2, ms: 1.5 * H },
    { id: "c3", title: "Random question", day: 4, ms: 0.5 * H },
    { id: "c4", title: "LinkedIn thread draft", day: 1, ms: 0.04 * H },
  ],
  chatGoal: new Map([["c1", "G1"], ["c2", "G6"], ["c3", null]]),
  tasks: [
    { title: "Send data room to Sequoia", goalId: "G1", completedAt: "2026-11-24T10:00:00Z" },
    { title: "Book partner meeting", goalId: "G1", completedAt: "2026-11-25T10:00:00Z" },
    { title: "Reply to Dale", goalId: "G1", completedAt: "2026-11-26T10:00:00Z" },
    { title: "Fix eval seed", goalId: "G6", completedAt: "2026-11-26T12:00:00Z" },
    { title: "Unlinked chore", goalId: null, completedAt: "2026-11-27T12:00:00Z" },
  ],
  goals: [{ id: "G1", title: "Close pre-seed Tranche 1" }, { id: "G6", title: "Ship Stage-A pretraining" }, { id: "G9", title: "Old goal", status: "done", closedAt: "2026-10-01T00:00:00Z" }],
  three: [
    { id: "G1", title: "Close pre-seed Tranche 1", openTasks: ["Send term sheet to Acme Ventures"] },
    { id: "G6", title: "Ship Stage-A pretraining", openTasks: [] },
    { id: "F-1", title: "Distribution via content creation", openTasks: ["Post the launch thread"] },
  ],
  briefItemsDone: 4,
};

describe("weeks", () => {
  it("keys weeks by local Monday and labels the range", () => {
    expect(isWeekKey("2026-11-23")).toBe(true);
    expect(isWeekKey("2026-11-24")).toBe(false);
    expect(rangeLabel("2026-11-23")).toBe("Nov 23–29");
    expect(rangeLabel("2026-11-30")).toBe("Nov 30 – Dec 6");
    const { start, end } = weekBounds("2026-11-23");
    expect(new Date(start).getDay()).toBe(1);
    expect(new Date(end).getDate()).toBe(30);
  });
  it("last full week on any day is the week before this one", () => {
    const wed = new Date(2026, 11, 2, 15).getTime();
    expect(lastFullWeek(wed)).toBe("2026-11-23");
    expect(lastFullWeek(new Date(2026, 10, 30, 0, 5).getTime())).toBe("2026-11-23");
    expect(recentWeeks(wed, 3)).toEqual(["2026-11-23", "2026-11-16", "2026-11-09"]);
  });
});

describe("facts", () => {
  const f = buildFacts(raw);
  it("adds up hours per day, marks the peak day, drops tiny chats", () => {
    expect(f.hours).toBe(7);
    expect(f.days.map((d) => d.value)).toEqual([2, 0, 4.5, 0, 0.5, 0, 0]);
    expect(f.days.filter((d) => d.peak).map((d) => d.label)).toEqual(["W"]);
    expect(f.chats).toBe(3);
    expect(f.topChats[0]).toEqual({ title: "Investor follow-ups", hours: 5, goalId: "G1" });
  });
  it("puts time and finished tasks on goals, priorities first, ignores old closures", () => {
    const g1 = f.goals.find((g) => g.goalId === "G1")!;
    expect(g1).toMatchObject({ hours: 5, inThree: true, closed: false, tasksDone: ["Send data room to Sequoia", "Book partner meeting", "Reply to Dale"] });
    expect(f.goals.map((g) => g.goalId)).toEqual(["G1", "G6", "F-1"]);
    expect(f.goals.find((g) => g.goalId === "G9")).toBeUndefined();
    expect(f.tasksDone).toBe(5);
    expect(f.nextTasks["F-1"]).toEqual(["Post the launch thread"]);
    expect(f.finished).toContain("Unlinked chore");
  });
});

describe("story arc", () => {
  const f = buildFacts(raw);
  const s = buildStory(f);
  it("cover → time → goal → quiet → peak → next", () => {
    expect(s.moments.map((m) => m.kind)).toEqual(["cover", "stat", "stat", "quiet", "wins", "next"]);
    expect(peakGoal(f)?.goalId).toBe("G1");
    expect(quietGoal(f)?.goalId).toBe("F-1");
  });
  it("numbers come from facts; the peak lists the real finished work", () => {
    const time = s.moments[1];
    expect(time).toMatchObject({ value: 7, unit: "h with Pen" });
    expect(time.title).toBe("Wednesday was your biggest day.");
    const wins = s.moments.find((m) => m.kind === "wins")!;
    expect(wins.value).toBe(3);
    expect(wins.items).toContain("Send data room to Sequoia");
  });
  it("ends on three moves from open tasks, one per priority goal", () => {
    expect(baseMoves(f)).toEqual([
      { goal: "Close pre-seed Tranche 1", move: "Send term sheet to Acme Ventures" },
      { goal: "Ship Stage-A pretraining", move: "Pick the next step" },
      { goal: "Distribution via content…", move: "Post the launch thread" },
    ]);
    expect(s.moments.at(-1)?.ms).toBeUndefined();
  });
  it("a quiet week is honest: cover + next, no invented stats", () => {
    const empty = buildFacts({ ...raw, chats: [], tasks: [] });
    expect(isEmptyWeek(empty)).toBe(true);
    expect(buildStory(empty).moments.map((m) => m.kind)).toEqual(["cover", "quiet", "next"]);
  });
});

describe("real-data cleanups", () => {
  it("drops default chat titles and internal goal ids, and still has a peak when no goal claims the work", () => {
    const f = buildFacts({ ...raw, chats: [{ id: "n", title: "New Chat", day: 1, ms: 3 * H }], chatGoal: new Map([["n", "G1"]]),
      tasks: [{ title: "Ship deck (G1)", goalId: null, completedAt: "2026-11-24T10:00:00Z" }],
      three: [{ id: "G1", title: "Close pre-seed Tranche 1", openTasks: ["Confirm or correct proposed goal G6 (x)", "Email Dale (G1)"] }] });
    expect(f.topChats).toEqual([]);
    expect(f.goals[0].chats).toEqual([]);
    expect(f.nextTasks.G1).toEqual(["Email Dale"]);
    const s = buildStory(f);
    const wins = s.moments.find((m) => m.kind === "wins")!;
    expect(wins).toMatchObject({ kicker: "What you finished", value: 1, items: ["Ship deck"] });
    expect(s.moments[0].sub).toContain("1 thing finished");
  });
});

describe("writer guardrails", () => {
  const f = buildFacts(raw);
  it("allows only numbers that are in the facts", () => {
    const ok = allowedNumbers(f);
    expect(grounded("You put 7h into the week", ok)).toBe(true);
    expect(grounded("Three investors said yes", ok)).toBe(true);
    expect(grounded("You raised $2M from 14 funds", ok)).toBe(false);
  });
  it("drops ungrounded or unknown-goal lines and keeps the rest", () => {
    const c = sanitizeCopy({
      cover: { title: "The week Tranche 1 got real.", sub: "You closed 40 deals." },
      time: { title: "You logged 99 hours" },
      goals: { G6: { title: "The eval harness got sturdier." }, G404: { title: "Ghost goal" } },
      next: { title: "Three moves.", moves: [{ goal: "Close pre-seed Tranche 1", move: "Send the term sheet" }, { goal: "Made up goal", move: "Do 500 things" }] },
      share: { headline: "Tranche 1 moved" },
    }, f);
    expect(c.cover).toEqual({ title: "The week Tranche 1 got real." });
    expect(c.time).toBeUndefined();
    expect(Object.keys(c.goals ?? {})).toEqual(["G6"]);
    expect(c.next?.moves).toEqual([{ goal: "Close pre-seed Tranche 1", move: "Send the term sheet" }]);
    expect(c.share?.headline).toBe("Tranche 1 moved");
  });
  it("parses JSON wrapped in prose and falls back when the model is unavailable", async () => {
    expect(parseJson("Sure! ```json\n{\"cover\":{\"title\":\"x\"}}\n```")).toEqual({ cover: { title: "x" } });
    const down = await writeCopy(f, async () => { throw new Error("no model connected"); });
    expect(down).toEqual({ copy: {}, writer: "facts" });
    const up = await writeCopy(f, async () => ({ text: JSON.stringify({ peak: { title: "Tranche 1 had its best week yet." } }), provider: "anthropic", model: "claude" }));
    expect(up.writer).toBe("anthropic/claude");
    expect(buildStory(f, up.copy).moments.find((m) => m.kind === "wins")?.title).toBe("Tranche 1 had its best week yet.");
  });
  it("an empty or unusable reply is plain copy, not the model's", async () => {
    let max = 0;
    const empty = await writeCopy(f, async (i) => { max = i.maxTokens; return { text: "", provider: "openai", model: "gpt-5.6-sol" }; });
    expect(empty).toEqual({ copy: {}, writer: "facts" });
    expect(max).toBeGreaterThanOrEqual(4000);
  });
});

describe("art: a picture per card", () => {
  it("writes a distinct, safe scene for every card kind", async () => {
    const { scenePrompt, parseArt, safeName } = await import("../../src/gateway/services/weekReview/art.js");
    const f = buildFacts(raw);
    const s = buildStory(f);
    const prompts = s.moments.map((m) => scenePrompt(m, f));
    expect(new Set(prompts).size).toBe(prompts.length);
    for (const p of prompts) { expect(p).toMatch(/No text/); expect(p).not.toMatch(/Sequoia|Dale/); }
    expect(parseArt("week-1.jpg")).toEqual(["week-1.jpg"]);
    expect(parseArt('["a.jpg",null,""]')).toEqual(["a.jpg", null, null]);
    expect(parseArt("[bad")).toEqual([]);
    expect(safeName("../x.jpg")).toBe(false);
    expect(safeName("week-2026-11-23-0-cover.jpg")).toBe(true);
  });
  it("paints only missing cards, 3 at a time, and survives failures", async () => {
    const { paintScenes } = await import("../../src/gateway/services/weekReview/art.js");
    const f = buildFacts(raw);
    const moments = buildStory(f).moments;
    let running = 0, peak = 0;
    const ticks: number[] = [];
    const make = async (_p: string, name: string) => {
      running++; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (name.includes("-quiet")) throw new Error("quota");
      return `${name}.jpg`;
    };
    const keep = ["kept.jpg"];
    const out = await paintScenes("2026-11-23", moments, f, keep, (d) => ticks.push(d), make);
    expect(out[0]).toBe("kept.jpg");
    expect(out.filter(Boolean).length).toBe(moments.length - 1);
    expect(out[moments.findIndex((m) => m.kind === "quiet")]).toBeNull();
    expect(peak).toBeLessThanOrEqual(3);
    expect(ticks.at(-1)).toBe(moments.length - 1);
  });
});

describe("writer sees finished work", () => {
  it("passes the finished list so the wins title can name it", async () => {
    const f = buildFacts(raw);
    let prompt = "";
    await writeCopy(f, async (i) => { prompt = i.prompt; return { text: "{}", provider: "x", model: "y" }; });
    expect(prompt).toContain("finishedThisWeek");
    expect(prompt).toContain("Unlinked chore");
  });
});

describe("art: older weeks", () => {
  it("parseArt reads a single cover file name as the first card", async () => {
    const { parseArt } = await import("../../src/gateway/services/weekReview/art.js");
    expect(parseArt("week-2026-11-23.jpg")[0]).toBe("week-2026-11-23.jpg");
  });
});

describe("v2 sources: agents, work, people, daily logs", async () => {
  const { parseLog, summarizeAgents, summarizeWork } = await import("../../src/gateway/services/weekReview/sources.js");
  it("reads what you worked on, what you decided, and your own words from a daily log", () => {
    const md = `# 2026-12-03\n\n## User Work\n- **SOC 2 board-meeting prep (G1).** Scope decisions made.\n  > "Decided: Hassan Adra out of scope, Ryan Saleh in scope" — Chats/SOC 2.txt\n- Researched OTT lookalikes of Hulu — Chats/OTT.txt\n\n## Decisions Pending\n- Close or keep G1.\n\n## Key Decisions / Insights\n- Reranker memory use is the OOM root cause; verify on dev before release.\n`;
    const p = parseLog(md);
    expect(p.highlights).toEqual(["SOC 2 board-meeting prep", "Researched OTT lookalikes of Hulu"]);
    expect(p.decisions).toEqual(["Reranker memory use is the OOM root cause; verify on dev before release"]);
    expect(p.quotes).toEqual(["Decided: Hassan Adra out of scope, Ryan Saleh in scope"]);
  });
  it("counts background runs and names the jobs that ran most", () => {
    const a = summarizeAgents([{ id: "job:j1:r1", ms: 3_600_000 }, { id: "job:j1:r1", ms: 0 }, { id: "job:j1:r2", ms: 1_800_000 }, { id: "job:j2:r1", ms: 0 }, { id: "delegation:x", ms: 0 }],
      new Map([["j1", "Ops Monitor"], ["j2", "Release Desk"]]))!;
    expect(a.runs).toBe(4);
    expect(a.hours).toBe(1.5);
    expect(a.top[0]).toEqual({ name: "Ops Monitor", runs: 2 });
  });
  it("puts your time on apps and repos, folding worktrees into the repo", () => {
    const w = summarizeWork([{ app: "A1", repo: null, ms: 2 * H }, { app: null, repo: "paprwork-wt-aiaccess", ms: 1 * H }, { app: null, repo: "paprwork", ms: 1 * H }, { app: null, repo: "tiny", ms: 0.1 * H }],
      new Map([["a1", "Release Desk"]]))!;
    expect(w).toEqual([{ name: "Release Desk", hours: 2 }, { name: "paprwork", hours: 2 }]); // "tiny" is under 30 min
  });
  it("adds work, agents, people and decided cards, still ending on three moves", () => {
    const f = { ...buildFacts(raw), work: [{ name: "paprwork", hours: 5 }, { name: "memory", hours: 3 }],
      agents: { runs: 12, hours: 2, top: [{ name: "Ops Monitor", runs: 9 }] },
      people: { forThem: [{ name: "Shawkat", title: "Review the DKIM fix" }], forYou: [] },
      logs: { highlights: ["SOC 2 prep"], decisions: ["Hassan out of scope"], quotes: ["Decided: Hassan Adra out of scope"] } };
    const s = buildStory(f, { quote: "made up line" });
    const kinds = s.moments.map((m) => m.kind);
    expect(kinds).toEqual(expect.arrayContaining(["work", "agents", "people", "decided"]));
    expect(kinds.at(-1)).toBe("next");
    const d = s.moments.find((m) => m.kind === "decided")!;
    expect(d.quote).toBe("Decided: Hassan Adra out of scope"); // a model quote not in the logs is never used
    expect(s.moments.find((m) => m.kind === "agents")!.value).toBe(12);
  });
  it("the writer may only quote the logs word for word", () => {
    const f = { ...buildFacts(raw), logs: { highlights: [], decisions: [], quotes: ["Ship it Friday"] } };
    expect(sanitizeCopy({ quote: "Ship it Friday" }, f).quote).toBe("Ship it Friday");
    expect(sanitizeCopy({ quote: "Ship it Monday" }, f).quote).toBeUndefined();
  });
});

describe("v2 log filler", async () => {
  const { parseLog } = await import("../../src/gateway/services/weekReview/sources.js");
  it("drops 'None new today' style lines", () => {
    expect(parseLog("## Key Decisions\n- None new today.\n- None new\n- Ship Friday, not Monday\n").decisions).toEqual(["Ship Friday, not Monday"]);
  });
});

describe("v2 agents: housekeeping left out", async () => {
  const { summarizeAgents } = await import("../../src/gateway/services/weekReview/sources.js");
  it("counts real jobs, skips Papr upkeep", () => {
    const names = new Map([["a", "Daily Brief Generator (1a2b3c4d)"], ["b", "Wiki Writer"], ["c", "AI stage review · Watch videos"]]);
    const out = summarizeAgents([{ id: "job:a:1", ms: 1000 }, { id: "job:b:1", ms: 1000 }, { id: "job:c:1", ms: 3_600_000 }, { id: "job:c:2", ms: 0 }], names);
    expect(out?.runs).toBe(2);
    expect(out?.top.map((t) => t.name)).toEqual(["AI stage review · Watch videos"]);
  });
});

describe("v2 slide copy fits", async () => {
  const { fits, TITLE_MAX, SUB_MAX } = await import("../../src/gateway/services/weekReview/writer.js");
  it("never cuts mid-word: too long is dropped, short is kept", () => {
    expect(fits("The Founder OS pilot unblocked", TITLE_MAX)).toBe("The Founder OS pilot unblocked");
    expect(fits("One decision made in an otherwise quiet week of work with Pen", TITLE_MAX)).toBe("");
    expect(fits("x ".repeat(60), SUB_MAX)).toBe("");
  });
});
