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

describe("Settings: an app's kinds are its chips, with All / For me / Off over them", () => {
  const kinds = [{ id: "deal.won", label: "A deal closed", level: "fyi" as const }, { id: "approval.needed", label: "Approval needed", level: "priority" as const }];
  it("one chip per declared kind; Priority waits on you, FYI is an update; none declared keeps one chip", async () => {
    const { appTypes } = await import("./sources.js");
    expect(appTypes(kinds).map((t) => [t.id, t.cat])).toEqual([["deal.won", "done"], ["approval.needed", "needs"]]);
    expect(appTypes([]).map((t) => t.id)).toEqual(["app.notification"]);
  });
  it("For me turns updates off and keeps what waits on you; the routed notice obeys it", async () => {
    const { appTypes } = await import("./sources.js");
    const { appPreset, appPresetPatch, mergePrefs, DEFAULT_NOTICE_PREFS } = await import("./prefs.js");
    const { route } = await import("./route.js");
    const src = { id: "app:x", types: appTypes(kinds) };
    expect(appPreset(DEFAULT_NOTICE_PREFS, src)).toBe("all");
    const forMe = mergePrefs(DEFAULT_NOTICE_PREFS, appPresetPatch(src, "forMe"));
    expect(appPreset(forMe, src)).toBe("forMe");
    const n = (kind: string, level: "fyi" | "priority") => ({ key: `app:x:${kind}:1`, kind, type: "event" as const, level, forYou: true, title: "t",
      source: { type: "app" as const, id: "x", name: "CRM" }, owner: { kind: "app" as const, id: "x", name: "CRM" } });
    const ctx = { prefs: forMe, foreground: false, dnd: false, viewingOwner: false };
    expect(route(n("deal.won", "fyi"), ctx).muted).toBe(true);
    expect(route(n("approval.needed", "priority"), ctx).muted).toBe(false);
    const all = mergePrefs(forMe, appPresetPatch(src, "all"));
    expect([appPreset(all, src), all.types]).toEqual(["all", {}]);
    expect(appPreset(mergePrefs(all, appPresetPatch(src, "off")), src)).toBe("off");
  });
});
