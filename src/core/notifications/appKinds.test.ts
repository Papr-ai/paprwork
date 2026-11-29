import { describe, expect, it } from "vitest";
import { checkAppNotify, parseAppKinds } from "./appKinds.js";

const meta = { notifications: { kinds: [
  { id: "deal.won", label: "A deal you own closed" },
  { id: "task.assigned", label: "Assigned to you", level: "priority" },
  { id: "task.assigned", label: "dup" },
  { id: "mention", label: "reserved" },
  { id: "Bad Id" },
  { id: "digest", level: "urgent" },
] } };

describe("app notification kinds", () => {
  it("keeps valid kinds once, drops reserved and malformed, caps the level at Priority", () => {
    expect(parseAppKinds(meta)).toEqual([
      { id: "deal.won", label: "A deal you own closed", level: "fyi" },
      { id: "task.assigned", label: "Assigned to you", level: "priority" },
      { id: "digest", label: "digest", level: "fyi" },
    ]);
    expect(parseAppKinds({})).toEqual([]);
    expect(parseAppKinds(null)).toEqual([]);
  });

  it("refuses undeclared kinds with the declared list", () => {
    const r = checkAppNotify(parseAppKinds(meta), { kind: "deal.lost" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("deal.won, task.assigned, digest");
    expect(checkAppNotify([], { kind: "x" }).ok).toBe(false);
    expect(checkAppNotify(parseAppKinds(meta), {}).ok).toBe(false);
  });

  it("uses the declared level; a call can lower it to FYI but never raise it", () => {
    const kinds = parseAppKinds(meta);
    expect(checkAppNotify(kinds, { kind: "task.assigned" })).toMatchObject({ ok: true, level: "priority" });
    expect(checkAppNotify(kinds, { kind: "task.assigned", level: "fyi" })).toMatchObject({ ok: true, level: "fyi" });
    expect(checkAppNotify(kinds, { kind: "deal.won", level: "urgent" })).toMatchObject({ ok: true, level: "fyi" });
    expect(checkAppNotify(kinds, { kind: "deal.won", level: "priority" })).toMatchObject({ ok: true, level: "fyi" });
  });
});

describe("a declared kind is its own chip", () => {
  it("routes as source app:{id}, type = the kind, so turning one kind off leaves the others on", async () => {
    const { route } = await import("./route.js");
    const { DEFAULT_NOTICE_PREFS } = await import("./route.js");
    const n = (kind: string) => ({ key: `app:x:${kind}:1`, kind, type: "event" as const, level: "priority" as const, forYou: true, title: "t",
      source: { type: "app" as const, id: "x", name: "CRM" }, owner: { kind: "app" as const, id: "x", name: "CRM" } });
    const prefs = { ...DEFAULT_NOTICE_PREFS, types: { ...DEFAULT_NOTICE_PREFS.types, "app:x/deal.won": false } };
    const off = route(n("deal.won"), { prefs, foreground: false, dnd: false, viewingOwner: false });
    const on = route(n("task.assigned"), { prefs, foreground: false, dnd: false, viewingOwner: false });
    expect([off.source, off.type, off.muted]).toEqual(["app:x", "deal.won", true]);
    expect([on.type, on.muted, on.mark]).toEqual(["task.assigned", false, "blue"]);
  });
});
