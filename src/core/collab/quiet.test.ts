import { describe, expect, it } from "vitest";
import { isQuiet, quietDays } from "./quiet";

const now = Date.parse("2026-12-10T12:00:00Z");
const ago = (d: number) => new Date(now - d * 86_400_000).toISOString();
const ask = (o: Record<string, unknown> = {}) => ({ at: ago(20), state: "asked", reply: null, replyAt: null, nudgedAt: null, promisedAt: null, mine: null, ...o });

describe("gone quiet", () => {
  it("an ask nobody touched in 14+ days is quiet", () => {
    expect(isQuiet(ask(), now)).toBe(true);
    expect(quietDays(ask(), now)).toBe(20);
  });
  it("a recent ask, a nudge or a note from you in the last 14 days keeps it in Waiting on", () => {
    expect(isQuiet(ask({ at: ago(3) }), now)).toBe(false);
    expect(isQuiet(ask({ nudgedAt: ago(2) }), now)).toBe(false);
    expect(isQuiet(ask({ mine: { at: ago(5) } }), now)).toBe(false);
  });
  it("a reply, in progress, or a promised date still ahead is never quiet", () => {
    expect(isQuiet(ask({ reply: "on it", replyAt: ago(30) }), now)).toBe(false);
    expect(isQuiet(ask({ state: "in_progress" }), now)).toBe(false);
    expect(isQuiet(ask({ promisedAt: ago(-3) }), now)).toBe(false);
  });
  it("a promise that passed long ago with no word is quiet", () => {
    expect(isQuiet(ask({ promisedAt: ago(16) }), now)).toBe(true);
  });
});
