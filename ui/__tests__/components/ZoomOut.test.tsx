/**
 * Zoom out: tiles under groups, search fades the rest, filter chips, drop in the middle = side by side,
 * drop on an edge = reorder, drop on a group = move there, separate a pair, click opens the tab.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { ZoomOut } from "../../components/Tabs/groups/ZoomOut";
import { useTabStore } from "../../stores/tabStore";
import { useTabGroupStore } from "../../stores/tabGroupStore";
import type { Tab } from "../../types/tabs";

vi.mock("../../components/Chat/chatActivity", () => ({ useTabActivity: () => () => null }));

const tab = (id: string, title: string, extra: Partial<Tab> = {}): Tab =>
  ({ id, type: "chat", entityId: id, title, parentTabId: null, childTabIds: [], displayMode: "standalone", ...extra });
const tile = (title: string) => screen.getByTitle(title, { exact: false }).closest("[data-zid]") as HTMLElement;
const sec = (name: string) => screen.getByText(name, { selector: "b" }).closest("section") as HTMLElement;
const rect = { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
const dt = () => ({ setData: vi.fn(), effectAllowed: "", dropEffect: "" });
/** jsdom has no DragEvent, so clientX must be set by hand. */
const at = (type: "dragOver" | "drop", el: HTMLElement, clientX: number, d: object) => {
  const ev = createEvent[type](el, { dataTransfer: d });
  Object.defineProperty(ev, "clientX", { value: clientX });
  fireEvent(el, ev);
};

beforeEach(() => {
  Element.prototype.getBoundingClientRect = () => rect;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("CSS", { escape: (s: string) => s });
  useTabStore.setState({
    tabs: [
      tab("a", "Investor Review"), tab("b", "Release Desk"), tab("c", "Fix Books", { childTabIds: ["d"] }),
      tab("d", "Papr Books", { parentTabId: "c", displayMode: "child" }), tab("e", "Scout"),
    ],
    activeTabId: "a",
  } as never);
  useTabGroupStore.setState({ groups: [{ id: "fund", name: "Fundraising", color: "#0161E0", tabIds: ["a"] }], view: "all", loaded: true, known: ["a", "b", "c", "d", "e"] });
});

describe("ZoomOut", () => {
  it("shows tiles under groups, filters by group, and search fades the rest", () => {
    render(<ZoomOut onClose={() => {}} />);
    expect(within(sec("Fundraising")).getByTitle("Investor Review")).toBeInTheDocument();
    expect(within(sec("Other tabs")).getByTitle("Fix Books | Papr Books")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Fundraising1/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Fundraising1/ }));
    expect(screen.queryByText("Other tabs")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    fireEvent.change(screen.getByLabelText("Search tabs"), { target: { value: "papr" } });
    expect(tile("Fix Books")).not.toHaveClass("is-dim");
    expect(tile("Release Desk")).toHaveClass("is-dim");
    expect(screen.getByText("Papr", { selector: "mark" })).toBeInTheDocument();
  });

  it("drop in the middle puts two tabs side by side; on an edge reorders", () => {
    render(<ZoomOut onClose={() => {}} />);
    const d = dt();
    fireEvent.dragStart(tile("Scout").querySelector(".zo-face")!, { dataTransfer: d });
    at("dragOver", tile("Release Desk"), 50, d);
    expect(tile("Release Desk")).toHaveClass("is-onto");
    at("drop", tile("Release Desk"), 50, d);
    expect(useTabStore.getState().tabs.find((t) => t.id === "b")?.childTabIds).toContain("e");

    const d2 = dt();
    fireEvent.dragStart(tile("Fix Books").querySelector(".zo-half")!, { dataTransfer: d2 });
    at("dragOver", tile("Release Desk"), 5, d2);
    expect(tile("Release Desk")).toHaveClass("is-before");
    at("drop", tile("Release Desk"), 5, d2);
    const ids = useTabStore.getState().tabs.map((t) => t.id);
    expect(ids.indexOf("c")).toBeLessThan(ids.indexOf("b"));
  });

  it("drop on a group moves the tab into it; separate splits a pair; click opens", () => {
    const onClose = vi.fn();
    render(<ZoomOut onClose={onClose} />);
    const d = dt();
    fireEvent.dragStart(tile("Release Desk").querySelector(".zo-face")!, { dataTransfer: d });
    fireEvent.dragOver(sec("Fundraising"), { dataTransfer: d });
    fireEvent.drop(sec("Fundraising"), { dataTransfer: d });
    expect(useTabGroupStore.getState().groups[0].tabIds).toEqual(["a", "b"]);

    fireEvent.click(screen.getByRole("button", { name: "Separate" }));
    expect(useTabStore.getState().tabs.find((t) => t.id === "d")?.displayMode).not.toBe("child");

    fireEvent.click(tile("Scout"));
    expect(useTabStore.getState().activeTabId).toBe("e");
    expect(onClose).toHaveBeenCalled();
  });

  it("starts filtered to the group you're in", () => {
    useTabGroupStore.setState({ view: "fund" });
    render(<ZoomOut onClose={() => {}} />);
    expect(screen.getByRole("button", { name: /Fundraising1/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Other tabs")).toBeNull();
  });
});

describe("ZoomOut fast drop", () => {
  it("pairs on a drop in the middle even without a hover first", () => {
    render(<ZoomOut onClose={() => {}} />);
    const d = dt();
    fireEvent.dragStart(tile("Scout").querySelector(".zo-face")!, { dataTransfer: d });
    at("drop", tile("Release Desk"), 50, d);
    expect(useTabStore.getState().tabs.find((t) => t.id === "b")?.childTabIds).toContain("e");
  });
});
