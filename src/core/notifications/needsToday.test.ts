import { describe, expect, it } from "vitest";
import { needsToday } from "./needsToday.js";
import type { Notice } from "../types/notices.js";

const n = (key: string, kind = key.split(":")[0]): Notice => ({
  id: key, key, kind, type: "event", level: "priority", mark: "blue", count: 1, title: key,
  source: { type: "platform", id: "people", name: "People" }, owner: { kind: "chat", id: "c", name: "c" },
  createdAt: "", updatedAt: "",
} as Notice);
const ask = (id: string, theirs = false) => ({ id, theirs });

describe("needsToday: badge = Today, Tasks = total", () => {
  it("before the server answers, local notices stand in", () => {
    const r = needsToday([n("mention:a"), n("app.x:1")], [], null);
    expect(r.count).toBe(2); expect(r.local).toBe(true);
  });
  it("an ask counts once, whether or not it has a local notice", () => {
    const r = needsToday([n("mention:a"), n("app.x:1")], [], [ask("a"), ask("b")]);
    expect(r.count).toBe(3); // a, b (from web / another device), app.x
  });
  it("a local ask notice the server closed drops out (the stale 17 vs 2)", () => {
    const stale = Array.from({ length: 15 }, (_, i) => n(`mention:old${i}`));
    const r = needsToday([...stale, n("mention:a")], [], [ask("a"), ask("b")]);
    expect(r.count).toBe(2);
    expect(r.needs.map((x) => x.key)).toEqual(["mention:a"]);
  });
  it("their turn and 'due' reminders never add to the count", () => {
    const r = needsToday([n("mention.due:a")], [], [ask("a"), ask("t", true)]);
    expect(r.count).toBe(1);
  });
  it("Later takes an ask out of today but keeps it in the total", () => {
    const r = needsToday([n("app.x:1")], [n("mention:a"), n("app.y:2")], [ask("a"), ask("b")]);
    expect(r.count).toBe(2); // b + app.x
    expect(r.total).toBe(4); // + a (later) + app.y (later)
    expect(r.asks.map((a) => a.id)).toEqual(["b"]);
  });
});
