import { afterEach, describe, expect, it } from "vitest";
import {
  isPaprCreditsOut,
  notePaprCreditsError,
  reportPaprQuotaError,
  setPaprCreditsOut,
} from "./paprQuota.js";

const creditsError = new Error(
  '429 {"detail":"Credit allowance used up for this period"}',
);

describe("Papr credits-out flag", () => {
  afterEach(() => setPaprCreditsOut(false));

  it("arms on a credits 429 and expires after 10 minutes", () => {
    expect(isPaprCreditsOut()).toBe(false);
    expect(notePaprCreditsError(creditsError)).toBe(true);
    expect(isPaprCreditsOut()).toBe(true);
    expect(isPaprCreditsOut(Date.now() + 11 * 60 * 1000)).toBe(false);
  });

  it("ignores errors that are not about credits", () => {
    expect(notePaprCreditsError(new Error("Jev HTTP 503: unavailable"))).toBe(false);
    expect(notePaprCreditsError(new Error("network down"))).toBe(false);
    expect(isPaprCreditsOut()).toBe(false);
  });

  it("chat sync's quota report arms it too", () => {
    reportPaprQuotaError(creditsError, "chat-sync");
    expect(isPaprCreditsOut()).toBe(true);
  });
});

describe("paprCreditsAvailable", () => {
  const you = (state: string) => ({ credits: { plan: "cloud_plus", period: "p", you: { grant: 1, used: 0, state, seat: true }, org: null } }) as never;
  it("is false only when the server says this seat is blocked", async () => {
    const { paprCreditsAvailable } = await import("./paprCreditsPlanSummary.js");
    expect(paprCreditsAvailable(you("ok"))).toBe(true);
    expect(paprCreditsAvailable(you("warn"))).toBe(true);
    expect(paprCreditsAvailable(you("blocked"))).toBe(false);
    expect(paprCreditsAvailable({} as never)).toBe(true); // not a credits org
    expect(paprCreditsAvailable(null)).toBe(false); // unknown: don't guess
  });
});
