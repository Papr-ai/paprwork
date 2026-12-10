/**
 * The native Focus page renders the same pieces the Home app did, from the Focus routes, with no iframe.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("../src/lib/gateway", () => ({
  gateway: { send: vi.fn(async () => ({ success: true, data: {} })), onConnectionChange: () => () => {}, isConnected: () => true },
}));
vi.mock("../components/Chat/MentionMenu", () => ({ loadTeammates: async () => [] }));

const today = (() => { const d = new Date(); const p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();
const brief = { hero: { title: "Your Daily Brief", date: "Today", stats: [] }, sections: [
  { type: "priorities", title: "Today's Priorities", items: [{ rank: 1, title: "Send metrics to Dale", why: "(G2)" }, { rank: 2, title: "Book the review", why: "(G1)" }] },
  { type: "freeform", title: "Overnight", content: "<p>Quiet <strong>night</strong>.</p><script>window.__x=1</script><img src=x onerror=alert(1)>" },
] };
const goal = { id: "G1", title: "Close Tranche 2", origin: "identity", why: "Most chat time", signals: { hours7: 3 } };
const routes: Record<string, unknown> = {
  "/api/focus/today": { briefs: [{ date: today, brief_json: JSON.stringify(brief) }], reviews: [] },
  "/api/workspace/focus": { three: [goal], candidates: [], source: "pen", confirmed: false, alignedPct: 40, evidence: "" },
  "/api/workspace/goals": { goals: [], tree: [], isEmpty: true, proposedCount: 0 },
  "/api/workspace/tasks?status=all": { tasks: [], counts: { open: 0, done: 0 } },
};
const calls: string[] = [];
beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    return new Response(JSON.stringify(routes[path] ?? { ok: true }), { headers: { "Content-Type": "application/json" } });
  }));
});

import { FocusPage as Page } from "../components/Focus/page/FocusPage";
import { useFocusFeed } from "../components/Focus/focusBridge";
const FocusPage = () => <Page useFeed={useFocusFeed} />;

describe("Focus page (native)", () => {
  it("draws the brief, one plan (Do this first, then the rest) and Priority goals — no iframe", async () => {
    const { container } = render(<FocusPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("heading", { name: "Your Daily Brief" })).toBeTruthy();
    expect(screen.getByText("Do this first")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Send metrics to Dale" })).toBeTruthy();
    expect(container.querySelector(".hplan")?.textContent).toContain("Book the review");
    expect(screen.queryByText("Next actions")).toBeNull();
    // Goals live on the Goals tab; Today only asks you to confirm Pen's picks.
    expect(container.querySelector(".hthree")).toBeNull();
    expect(screen.getByText(/more need you/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Tasks/ }));
    expect(screen.getByText("Confirm your priority goals")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Today" }));
    expect(calls.some((c) => c.includes("/api/db/"))).toBe(false);
  });

  it("keeps the Overnight formatting but drops scripts and handlers", async () => {
    const { container } = render(<FocusPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const ff = container.querySelector(".freeform")!;
    expect(ff.querySelector("strong")?.textContent).toBe("night");
    expect(ff.querySelector("script, img")).toBeNull();
  });

  it("a check writes the review to /api/focus/reviews and moves the item to Reviewed", async () => {
    const { container } = render(<FocusPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    fireEvent.click(container.querySelector(".hplan .hi-btn.check")!);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(calls.some((c) => c.startsWith("PUT /api/focus/reviews/"))).toBe(true);
    expect(container.querySelector(".reviewed-card")).toBeTruthy();
  });

  it("Goals tab: a priority goal card opens its goal page, and back returns", async () => {
    const { container } = render(<FocusPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    fireEvent.click(screen.getByRole("tab", { name: "Goals" }));
    fireEvent.click(container.querySelector(".hgoal-t")!);
    expect(screen.getByRole("heading", { name: "Close Tranche 2" })).toBeTruthy();
    fireEvent.click(container.querySelector(".t3back")!);
    expect(container.querySelector(".hgoal")).toBeTruthy();
  });

  it("\"N need you\" is the same number as Pen's count, including Updates (an app's action item)", async () => {
    const { useNoticeStore } = await import("../stores/noticeStore");
    const { DEFAULT_NOTICE_PREFS } = await import("../../src/core/notifications/prefs");
    const now = new Date().toISOString();
    act(() => useNoticeStore.getState().setNotices([{
      id: "app:ops:ops.incident:oom", key: "app:ops:ops.incident:oom", kind: "ops.incident", type: "condition", level: "priority", mark: "blue", count: 1,
      title: "SEV2: Cloud Run memory OOM", source: { type: "app", id: "ops", name: "Ops Monitor" }, owner: { kind: "app", id: "ops", name: "Ops Monitor" },
      resolveGroup: "app:ops:item:oom", actions: [{ label: "Open", intent: "open" }], createdAt: now, updatedAt: now,
    }] as never, DEFAULT_NOTICE_PREFS));
    const { container } = render(<FocusPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const need = [...container.querySelectorAll(".hero-stats .stat")].find((s) => s.textContent?.includes("need you"));
    expect(container.textContent).toMatch(/more need you.*from apps and Papr/);
    expect(need?.querySelector(".stat-num")?.textContent).toBe("1");
    act(() => useNoticeStore.getState().setNotices([], DEFAULT_NOTICE_PREFS));
  });
});

describe("Week in review", () => {
  const story = { week: "2026-11-23", range: "Nov 23–29", writer: "facts", art: null, share: { headline: "3 things finished", line: "" }, moments: [
    { kind: "cover", kicker: "Your week · Nov 23–29", title: "The week Tranche 1 moved.", ms: 50 },
    { kind: "next", kicker: "This week", title: "Three moves for this week.", moves: [{ goal: "Tranche 1", move: "Send the term sheet" }] },
  ] };
  it("opens from Today, plays the story, lists past weeks and ends on a decision", async () => {
    routes["/api/focus/weeks"] = { weeks: [{ week: "2026-11-23", range: "Nov 23–29", headline: "The week Tranche 1 moved.", hours: 7, seen: false, art: false }] };
    routes["/api/focus/weeks?ensure=1"] = { weeks: [{ week: "2026-11-23", range: "Nov 23–29", headline: "x", hours: 7, seen: false, art: false }, { week: "2026-11-16", range: "Nov 16–22", headline: "y", hours: 5, seen: true, art: false }] };
    routes["/api/focus/weeks/2026-11-23"] = story;
    const { container } = render(<FocusPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(container.querySelectorAll(".wks-banner").length).toBe(1);
    expect(container.querySelector(".wrbanner")).toBeNull();
    fireEvent.click(container.querySelector(".wks-banner")!);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.getByTestId("week-story")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "The week Tranche 1 moved." })).toBeTruthy();
    expect([...container.querySelectorAll(".wks-weeks button")].map((b) => b.textContent)).toEqual(["Nov 23–29", "Nov 16–22"]);
    expect(calls).toContain("POST /api/focus/weeks/2026-11-23/seen");
    // No timer: it stays on the card until you click ›.
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    expect(screen.queryByText("Send the term sheet")).toBeNull();
    expect(container.querySelector(".wks-nav.prev")).toHaveProperty("disabled", true);
    for (let k = 0; k < 10 && container.querySelector(".wks-nav.next:not(:disabled)"); k++) fireEvent.click(screen.getByRole("button", { name: "Next card" }));
    expect(screen.getByText("Send the term sheet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep these" })).toBeTruthy();
  });
});

describe("Week in review: generating", () => {
  it("shows the week developing with the real stage, then plays it", async () => {
    const { stageLine, share } = await import("../components/Focus/page/WeekMaking");
    expect(stageLine({ week: "w", range: "r", stage: "reading", painted: 0, total: 0 })).toBe("Reading your week");
    expect(stageLine({ week: "w", range: "r", stage: "painting", painted: 2, total: 6 })).toBe("Painting scene 3 of 6");
    expect(share({ week: "w", range: "r", stage: "painting", painted: 6, total: 6 })).toBe(1);
  });
});
