/**
 * Tab groups UI: the group button + menu, Pen's sort overview (drag a tile, tap-then-tap,
 * drop on New group, use the groups), and the store's fold + "new tabs join your group" rules.
 */
import React from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { GroupMenu } from "../../components/Tabs/groups/GroupMenu";
import { SortOverview } from "../../components/Tabs/groups/SortOverview";
import { toDraft } from "../../components/Tabs/groups/sortDraft";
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
      needs={(t) => t.id === "c"} open pulse={false} onToggle={() => {}} onGo={onGo} onClear={onClear} onNew={() => {}} onSort={() => {}} />);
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
    expect(within(menu).getByText("Re-sort with Pen")).toBeInTheDocument();
  });

  it("shows All tabs and Sort with Pen before any group exists", () => {
    render(<GroupMenu groups={[]} view="all" allCount={4} hidden={[]} needs={() => false}
      open pulse={false} onToggle={() => {}} onGo={() => {}} onClear={() => {}} onNew={() => {}} onSort={() => {}} />);
    // All tabs: just the icon on the bar, no name and no ×.
    expect(screen.getByRole("button", { name: "Tabs: All tabs" })).not.toHaveTextContent("All tabs");
    expect(screen.queryByRole("button", { name: "Show all tabs" })).toBeNull();
    expect(screen.getByText("Sort with Pen")).toBeInTheDocument();
    expect(screen.queryByLabelText("A hidden tab needs you")).toBeNull();
  });
});

describe("SortOverview", () => {
  it("with a tab picked, tapping a tile in another group moves it there", () => {
    const onUse = vi.fn();
    render(<SortOverview tabs={tabs} initial={draft()} loading={false} onUse={onUse} onClose={() => {}} />);
    const tiles = screen.getAllByRole("button").filter((b) => b.classList.contains("tg-tile"));
    const [first] = tiles;
    const home = first.closest("section");
    const other = tiles.find((t) => t.closest("section") !== home)!;
    const target = other.closest("section");
    fireEvent.click(first);
    fireEvent.click(other);
    expect(screen.getByTitle(first.title).closest("section")).toBe(target);
  });

  it("says so when Pen couldn't sort, with Try again", () => {
    const retry = vi.fn();
    render(<SortOverview tabs={tabs} initial={{ groups: [], unsure: tabs.map((t) => t.id) }} loading={false} failed onRetry={retry} onUse={() => {}} onClose={() => {}} />);
    expect(screen.getByText("Pen couldn't sort your tabs")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalled();
  });

  const draft = () => toDraft({ groups: [{ key: "g1", name: "Fundraising", goal: "investors", tabIds: ["a"] }, { key: "product", name: "Product", tabIds: ["b"] }], unsure: ["c", "d"] });
  const sec = (name: string) => screen.getByDisplayValue(name).closest("section")!;
  const tile = (title: string) => screen.getByTitle(title);

  it("drags a tile into another group, tap-then-tap moves one, and Use applies it", () => {
    const onUse = vi.fn();
    render(<SortOverview tabs={tabs} initial={draft()} loading={false} onUse={onUse} onClose={() => {}} />);
    expect(screen.getByText("Pen sorted 2 tabs into 2 groups")).toBeInTheDocument();
    expect(screen.getByText("Not sure")).toBeInTheDocument();

    const dt = { setData: vi.fn(), effectAllowed: "" };
    fireEvent.dragStart(tile("SEV2 alert"), { dataTransfer: dt });
    fireEvent.dragOver(sec("Product"), { dataTransfer: dt });
    expect(sec("Product")).toHaveClass("is-over");
    fireEvent.drop(sec("Product"), { dataTransfer: dt });
    expect(within(sec("Product")).getByTitle("SEV2 alert")).toBeInTheDocument();

    fireEvent.click(tile("Release Desk"));
    expect(screen.getByText(/Now tap the group/)).toHaveTextContent("Release Desk");
    fireEvent.click(sec("Fundraising"));
    expect(within(sec("Fundraising")).getByTitle("Release Desk")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Use these groups" }));
    const used = onUse.mock.calls[0][0];
    expect(used.groups.map((g: { name: string; tabIds: string[] }) => [g.name, g.tabIds])).toEqual([["Fundraising", ["a", "b"]], ["Product", ["c"]]]);
  });

  it("drop on New group starts a group named for you to edit; names are editable", () => {
    render(<SortOverview tabs={tabs} initial={draft()} loading={false} onUse={() => {}} onClose={() => {}} />);
    fireEvent.click(tile("New Chat"));
    fireEvent.click(screen.getByText("Drop a tab here to start one").closest("section")!);
    const name = screen.getByDisplayValue("New group");
    expect(within(name.closest("section")!).getByTitle("New Chat")).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue("Fundraising"), { target: { value: "Raise" } });
    expect(screen.getByDisplayValue("Raise")).toBeInTheDocument();
  });

  it("shows a loading state until Pen answers", () => {
    render(<SortOverview tabs={tabs} initial={null} loading onUse={() => {}} onClose={() => {}} />);
    expect(screen.getByText("Pen is sorting your tabs…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use these groups" })).toBeDisabled();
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
