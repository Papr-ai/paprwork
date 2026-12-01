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
