/**
 * App dots come from the notices table, like chat dots: a proposal to review → blue "needs";
 * a merge / accepted (FYI) → green "done". Job notices ("job:<id>" owners) never light an app.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useChatStore } from "../stores/chatStore";
import { useTabStore } from "../stores/tabStore";
import { useNoticeStore, visibleAppIds } from "../stores/noticeStore";
import { useAppActivity, useTabActivity } from "../components/Chat/chatActivity";
import type { Notice, NoticeMark } from "../../src/core/types/notices";
import type { Tab } from "../types/tabs";

function notice(appId: string, mark: NoticeMark, kind = mark === "green" ? "proposal.merged" : "proposal.received"): Notice {
  return {
    id: `${kind}-${appId}`, key: `${kind}:${appId}`, kind, type: mark === "green" ? "event" : "condition",
    level: mark === "green" ? "fyi" : "priority", mark, title: "t", count: 1,
    source: { type: "platform", id: "proposals", name: "Proposals" }, owner: { kind: "app", id: appId, name: appId, section: "proposals" },
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
  };
}
const set = (...n: Notice[]) => act(() => useNoticeStore.getState().setNotices(n));

describe("useAppActivity (notices)", () => {
  beforeEach(() => {
    useChatStore.setState({ chatStates: new Map(), streamingState: new Map() });
    useNoticeStore.setState({ notices: [] });
  });

  it("blue for a proposal to review, gone when it's handled", () => {
    const { result } = renderHook(() => useAppActivity());
    set(notice("a", "blue"));
    expect(result.current("a")).toBe("needs");
    set();
    expect(result.current("a")).toBeUndefined();
  });

  it("green for a merge; blue beats green", () => {
    const { result } = renderHook(() => useAppActivity());
    set(notice("a", "green"));
    expect(result.current("a")).toBe("done");
    set(notice("a", "green"), notice("a", "blue"));
    expect(result.current("a")).toBe("needs");
  });

  it("job notices and no-mark notices never light an app", () => {
    const { result } = renderHook(() => useAppActivity());
    set({ ...notice("job:j1", "blue") }, { ...notice("b", "none") });
    expect(result.current("job:j1")).toBeUndefined();
    expect(result.current("b")).toBeUndefined();
  });

  it("tab resolver: app tabs read app dots, chat tabs read chat dots", () => {
    const { result } = renderHook(() => useTabActivity());
    set(notice("x", "blue"));
    expect(result.current("app", "x")).toBe("needs");
    expect(result.current("chat", "x")).toBeUndefined();
    expect(result.current("document", "x")).toBeUndefined();
  });
});

describe("visibleAppIds", () => {
  const tab = (type: string, id: string, extra: Partial<Tab> = {}) =>
    ({ id: `${type}-${id}`, type, entityId: id, title: id, childTabIds: [], displayMode: "standalone", ...extra }) as Tab;
  it("the active app and an app half of a split", () => {
    useTabStore.setState({
      tabs: [tab("chat", "c", { displayMode: "parent", childTabIds: ["app-a"] }), tab("app", "a", { displayMode: "child" }), tab("app", "b")],
      activeTabId: "chat-c",
    });
    expect(visibleAppIds()).toEqual(["a"]);
  });
});
