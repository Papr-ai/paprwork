import { describe, expect, it } from "vitest";
import { decide, MAX_REMINDERS, REMIND_MS, type ProxyConsentState } from "./proxyConsent.js";

const t0 = Date.parse("2026-12-10T10:00:00Z");
const ask = (): ProxyConsentState => ({ status: "ask", uses: 0, reminders: 0 });

describe("proxy consent", () => {
  it("first fallback runs on credits and tells you", () => {
    const d = decide(ask(), t0);
    expect(d).toMatchObject({ allow: true, notify: "first" });
    expect(d.next.uses).toBe(1);
  });

  it("stays quiet inside the reminder window", () => {
    const s = decide(ask(), t0).next;
    expect(decide(s, t0 + REMIND_MS - 1)).toMatchObject({ allow: true, notify: null });
  });

  it("reminds every window, then blocks after MAX_REMINDERS ignored", () => {
    let s = decide(ask(), t0).next;
    let now = t0;
    for (let i = 1; i <= MAX_REMINDERS; i++) {
      now += REMIND_MS;
      const d = decide(s, now);
      expect(d).toMatchObject({ allow: true, notify: "remind" });
      s = d.next;
    }
    now += REMIND_MS;
    const d = decide(s, now);
    expect(d).toMatchObject({ allow: false, notify: "blocked" });
    expect(d.next.status).toBe("blocked");
  });

  it("blocked: no fallback, urgent notice at most once a window", () => {
    const s: ProxyConsentState = { status: "blocked", uses: 4, reminders: 3, lastNotifiedAt: new Date(t0).toISOString() };
    expect(decide(s, t0 + 1)).toMatchObject({ allow: false, notify: null });
    expect(decide(s, t0 + REMIND_MS)).toMatchObject({ allow: false, notify: "blocked" });
  });

  it("allowed: runs quietly forever", () => {
    const s: ProxyConsentState = { status: "allowed", uses: 9, reminders: 2, lastNotifiedAt: new Date(t0).toISOString() };
    expect(decide(s, t0 + 100 * REMIND_MS)).toMatchObject({ allow: true, notify: null });
  });
});
