/**
 * Tab groups UI: the tabs button + menu (no Sort with Pen), the New group sheet's suggested groups,
 * and the store's fold + "new tabs join your group" rules.
 */
import React from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { GroupMenu } from "../../components/Tabs/groups/GroupMenu";
import { NewGroupSheet } from "../../components/Tabs/groups/NewGroupSheet";
import { useTabGroupStore } from "../../stores/tabGroupStore";
import { useTabStore } from "../../stores/tabStore";
import type { Tab } from "../../types/tabs";

const tab = (id: string, title: string): Tab => ({ id, type: "chat", entityId: id, title, parentTabId: null, childTabIds: [], displayMode: "standalone" });
const tabs = [tab("a", "Investor follow-up"), tab("b", "Release Desk"), tab("c", "SEV2 alert"), tab("d", "New Chat")];
const groups = [
  { id: "fund", name: "Fundraising", color: "#0161E0", goal: "Pre-seed", tabIds: ["a"] },
  { id: "prod", name: "Product", color: "#0CA678", tabIds: ["b", "c"] },
];

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }));
});

describe("GroupMenu", () => {
  it("names the group you're in, flags a hidden tab that needs you, and switches", () => {
    const onGo = vi.fn();
    const onClear = vi.fn();
    render(<GroupMenu groups={groups} view="fund" allCount={4} hidden={[tabs[1], tabs[2], tabs[3]]}
      needs={(t) => t.id === "c"} open pulse={false} onToggle={() => {}} onOpen={() => {}} onGo={onGo} onClear={onClear} onNew={() => {}} />);
    const pill = screen.getByRole("button", { name: "Tabs: Fundraising" });
    expect(pill).toHaveTextContent("Fundraising");
    fireEvent.click(screen.getByRole("button", { name: "Show all tabs" }));
    expect(onClear).toHaveBeenCalled();
    expect(screen.getByLabelText("A hidden tab needs you")).toBeInTheDocument();
    const menu = screen.getByRole("menu");
    const product = within(menu).getByRole("menuitem", { name: /Product/ });
    expect(product).toHaveTextContent("Needs you");
    expect(within(menu).getByRole("menuitem", { name: /Fundraising/ })).toHaveTextContent("Pre-seed");
    fireEvent.click(product);
    expect(onGo).toHaveBeenCalledWith("prod");
    expect(within(menu).queryByText(/Sort with Pen/)).toBeNull();
  });

  it("shows All tabs and New group (no Sort with Pen) before any group exists", () => {
    render(<GroupMenu groups={[]} view="all" allCount={4} hidden={[]} needs={() => false}
      open pulse={false} onToggle={() => {}} onOpen={() => {}} onGo={() => {}} onClear={() => {}} onNew={() => {}} />);
    // All tabs: just the icon on the bar, no name and no ×.
    expect(screen.getByRole("button", { name: "Tabs: All tabs" })).not.toHaveTextContent("All tabs");
    expect(screen.queryByRole("button", { name: "Show all tabs" })).toBeNull();
    expect(screen.getByText("New group")).toBeInTheDocument();
    expect(screen.queryByText(/Sort with Pen/)).toBeNull();
    expect(screen.queryByLabelText("A hidden tab needs you")).toBeNull();
  });
});

describe("GroupMenu hover", () => {
  it("opens on hover and closes after the pointer leaves", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    const { container } = render(<GroupMenu groups={[]} view="all" allCount={4} hidden={[]} needs={() => false}
      open={false} pulse={false} onToggle={() => {}} onOpen={onOpen} onGo={() => {}} onClear={() => {}} onNew={() => {}} />);
    const anchor = container.querySelector(".tg-anchor")!;
    fireEvent.mouseEnter(anchor);
    vi.advanceTimersByTime(200);
    expect(onOpen).toHaveBeenLastCalledWith(true);
    fireEvent.mouseLeave(anchor);
    vi.advanceTimersByTime(300);
    expect(onOpen).toHaveBeenLastCalledWith(false);
    vi.useRealTimers();
  });
});

describe("NewGroupSheet", () => {
  it("shows Pen's suggested groups instead of fixed names; picking one fills the name and its tabs", () => {
    const onCreate = vi.fn();
    render(<NewGroupSheet tabs={tabs} activeId="d" onClose={() => {}} onCreate={onCreate}
      ideas={[{ key: "ops", name: "Ops alerts", color: "#0161E0", tabIds: ["b", "c"] }]} />);
    expect(screen.queryByText("Board prep")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Ops alerts/ }));
    expect(screen.getByPlaceholderText("Name it")).toHaveValue("Ops alerts");
    fireEvent.click(screen.getByRole("button", { name: "Create group" }));
    expect(onCreate).toHaveBeenCalledWith("Ops alerts", ["b", "c"]);
  });

  it("asks Pen which tabs belong when a suggestion is picked, and ticks them", async () => {
    const onCreate = vi.fn();
    const onFill = vi.fn(async () => ["b", "c", "d"]);
    render(<NewGroupSheet tabs={tabs} activeId={null} onClose={() => {}} onCreate={onCreate} onFill={onFill}
      ideas={[{ key: "ops", name: "Ops alerts", color: "#0161E0", tabIds: ["b", "c"] }]} />);
    fireEvent.click(screen.getByRole("button", { name: /Ops alerts/ }));
    expect(onFill).toHaveBeenCalledWith(expect.objectContaining({ name: "Ops alerts" }));
    expect(await screen.findByText("3 picked")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create group" }));
    expect(onCreate).toHaveBeenCalledWith("Ops alerts", ["b", "c", "d"]);
  });

  it("lists the picked tabs first once a suggestion is chosen; ticking by hand doesn't reorder", async () => {
    const order = () => [...document.querySelectorAll(".tg-pickrow__t")].map((e) => e.textContent);
    const title = (id: string) => tabs.find((t) => t.id === id)!.title;
    render(<NewGroupSheet tabs={tabs} activeId={null} onClose={() => {}} onCreate={() => {}} onFill={async () => ["d", "b"]}
      ideas={[{ key: "ops", name: "Ops alerts", color: "#0161E0", tabIds: ["c"] }]} />);
    fireEvent.click(screen.getByRole("button", { name: /Ops alerts/ }));
    expect(order()[0]).toBe(title("c"));
    await screen.findByText("2 picked");
    const after = order();
    expect(after.slice(0, 2)).toEqual([title("d"), title("b")]);
    fireEvent.click(document.querySelectorAll(".tg-pickrow")[after.length - 1]);
    expect(order()).toEqual(after);
  });

  it("says Pen is looking while suggestions load, and shows none when there are none", () => {
    const { rerender } = render(<NewGroupSheet tabs={tabs} activeId={null} ideas={null} onClose={() => {}} onCreate={() => {}} />);
    expect(screen.getByText(/Pen is looking/)).toBeInTheDocument();
    rerender(<NewGroupSheet tabs={tabs} activeId={null} ideas={[]} onClose={() => {}} onCreate={() => {}} />);
    expect(screen.queryByText(/Pen is looking/)).toBeNull();
    expect(screen.queryByLabelText("Suggested groups")).toBeNull();
  });
});

describe("tabGroupStore", () => {
  beforeEach(() => {
    useTabStore.setState({ tabs, activeTabId: "b" } as never);
    useTabGroupStore.setState({ groups: [], view: "all", loaded: true, known: [], out: [], inc: [], pulse: false, nudgeDismissed: false });
  });

  it("switching to a group shows its tabs and moves you off a hidden tab; new tabs join it", async () => {
    const s = useTabGroupStore.getState();
    const id = s.createGroup("Board prep", ["a", "d"]);
    s.syncTabs(tabs.map((t) => t.id));
    await useTabGroupStore.getState().goTo(id, tabs);
    expect(useTabGroupStore.getState().view).toBe(id);
    expect(useTabStore.getState().activeTabId).toBe("a");
    useTabGroupStore.getState().syncTabs([...tabs.map((t) => t.id), "e"]);
    expect(useTabGroupStore.getState().groups[0].tabIds).toEqual(["a", "d", "e"]);
    useTabGroupStore.getState().syncTabs(["a", "b", "c", "e"]);
    expect(useTabGroupStore.getState().groups[0].tabIds).toEqual(["a", "e"]);
  });

  it("removing from a group keeps the tab open", () => {
    const s = useTabGroupStore.getState();
    s.createGroup("X", ["a"]);
    useTabGroupStore.getState().removeFromGroup("a");
    expect(useTabGroupStore.getState().groups[0].tabIds).toEqual([]);
    expect(useTabStore.getState().tabs.some((t) => t.id === "a")).toBe(true);
  });
});

describe("Re-sort keeps your groups", () => {
  it("keeps your group's id and color, even when it ends up empty; drops Pen's empty ones", async () => {
    const { toDraft, fromDraft } = await import("../../components/Tabs/groups/sortDraft");
    const mine = [{ id: "g-mine", name: "Hiring", color: "#E0457B", tabIds: ["a"] }];
    const d = toDraft({ groups: [{ key: "g-mine", name: "Hiring", tabIds: [] }, { key: "product", name: "Product", tabIds: [] }, { key: "ops", name: "Operations", tabIds: ["b"] }], unsure: [] }, mine);
    expect(d.groups[0].color).toBe("#E0457B");
    expect(d.groups[2].color).not.toBe("#E0457B");
    const saved = fromDraft(d, mine);
    expect(saved.map((g) => [g.id, g.name])).toEqual([["g-mine", "Hiring"], [saved[1].id, "Operations"]]);
  });
});
