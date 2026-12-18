/**
 * #1670: paprwork_app_opened / paprwork_app_closed fire on real show/hide only —
 * not on warm mounts, re-renders, title changes or reloads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

const sent = vi.hoisted(() => [] as Array<{ event: string; props: Record<string, unknown> }>);
vi.mock("../lib/telemetry", () => ({
  trackEvent: (event: string, props: Record<string, unknown>) => sent.push({ event, props }),
}));

import { useAppSessionTelemetry } from "../hooks/useAppSessionTelemetry";

function Pane(p: { appId: string; active: boolean; cloud?: boolean; title?: string }) {
  useAppSessionTelemetry(p.appId, p.active, !!p.cloud);
  return <div>{p.title}</div>;
}
const names = () =>
  sent.map((s) => s.event).filter((e) => e === "paprwork_app_opened" || e === "paprwork_app_closed");

describe("app session telemetry", () => {
  beforeEach(() => {
    sent.length = 0;
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
  });

  it("warm (hidden) mount sends nothing", () => {
    render(<Pane appId="a1" active={false} />);
    expect(sent).toEqual([]);
  });

  it("show sends one open; re-renders and title changes send nothing more", () => {
    const { rerender } = render(<Pane appId="a1" active title="Mini-app" />);
    for (const t of ["Loading", "Papr Docs", "Papr Docs", "Papr Docs!"]) rerender(<Pane appId="a1" active title={t} />);
    expect(names()).toEqual(["paprwork_app_opened"]);
    expect(sent[0].props).toEqual({ app_id: "a1", surface: "local" });
  });

  it("hide then show again = close + new open; unmount closes", () => {
    const { rerender, unmount } = render(<Pane appId="a1" active />);
    rerender(<Pane appId="a1" active={false} />);
    rerender(<Pane appId="a1" active />);
    unmount();
    expect(names()).toEqual([
      "paprwork_app_opened",
      "paprwork_app_closed",
      "paprwork_app_opened",
      "paprwork_app_closed",
    ]);
    const close = sent.find((s) => s.event === "paprwork_app_closed")!;
    expect(close.props.app_id).toBe("a1");
    expect(typeof close.props.time_open_ms).toBe("number");
  });

  it("hidden unmount sends no close (it was never opened)", () => {
    const { unmount } = render(<Pane appId="a1" active={false} />);
    unmount();
    expect(sent).toEqual([]);
  });

  it("cloud preview is tagged surface=cloud", () => {
    render(<Pane appId="a2" active cloud />);
    expect(sent[0].props).toEqual({ app_id: "a2", surface: "cloud" });
  });
});
