/**
 * Pen's badge = Today's "N need you", with asks reconciled against the server (the 17 vs 2 bug):
 * a local ask notice the server already closed doesn't count; an ask from another device does.
 */
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

vi.mock("../src/lib/gateway", () => ({
  gateway: { send: vi.fn(async () => ({ success: true, data: {} })), onConnectionChange: () => () => {}, isConnected: () => true },
}));

import { useNoticeStore } from "../stores/noticeStore";
import { useAskStore } from "../stores/askStore";
import { useNeedsYouCount, useNeedsToday } from "../stores/useNeedsYou";
import type { Notice } from "../../src/core/types/notices";
import type { FeedAsk } from "../components/Focus/page/asks";

const mention = (id: string): Notice => ({
  id, key: `mention:${id}`, kind: "mention", type: "event", level: "priority", mark: "blue", count: 1, title: `Ask ${id}`,
  source: { type: "platform", id: "people", name: "People" }, owner: { kind: "chat", id: "c", name: "c" },
  actions: [{ label: "Open", intent: "open" }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
} as Notice);
const ask = (id: string) => ({ id, theirs: false, fromName: "Shawkat", title: id }) as unknown as FeedAsk;

describe("Need you today: badge = Today, desktop + server", () => {
  it("before the server answers, the badge uses local notices", () => {
    act(() => { useAskStore.setState({ asks: null }); useNoticeStore.getState().setNotices([mention("a"), mention("b")]); });
    expect(renderHook(() => useNeedsYouCount()).result.current).toBe(2);
  });
  it("stale local ask notices drop out; server-only asks count; each ask once", () => {
    const stale = Array.from({ length: 15 }, (_, i) => mention(`old${i}`));
    act(() => { useNoticeStore.getState().setNotices([...stale, mention("a")]); useAskStore.setState({ asks: [ask("a"), ask("b")] }); });
    const badge = renderHook(() => useNeedsYouCount()).result.current;
    const today = renderHook(() => useNeedsToday()).result.current;
    expect(badge).toBe(2);
    expect(today.count).toBe(badge);
    expect(today.asks.map((x) => x.id)).toEqual(["a", "b"]);
  });
});

describe("Pen's menu says the same 'more' as Today", () => {
  it("counts server-only asks: 1 shown + N more = the badge", async () => {
    const { render, screen } = await import("@testing-library/react");
    const { FocusPeek } = await import("../components/Sidebar/FocusPeek");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    act(() => { useNoticeStore.getState().setNotices([mention("a")]); useAskStore.setState({ asks: [ask("a"), ask("b"), ask("c")] }); });
    render(<FocusPeek status="" onOpen={() => {}} />);
    expect(screen.getByText("2 more need you")).toBeTruthy(); // badge 3 = 1 shown + 2 more
  });
});
