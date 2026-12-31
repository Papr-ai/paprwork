import { describe, expect, it } from "vitest";
import { creditsAskNotice, onCreditsNotice, resetPhrase } from "../../utils/providerErrorPresentation";

const now = new Date(2026, 11, 22, 16, 8).getTime();
const at740 = new Date(2026, 11, 22, 19, 40).toISOString();

describe("Papr credits notices (composer chip)", () => {
  it("asks before spending: opens by itself, one button, Don't ask again", () => {
    const n = creditsAskNotice({ why: "limit", provider: "openai-codex", resetsAt: at740, now });
    expect(n).toMatchObject({
      headline: "ChatGPT limit reached",
      action: "credits-go",
      actionLabel: "Continue on Papr credits",
      autoOpen: true,
      offerAlways: true,
      tone: "warning",
    });
    expect(n.guidance).toMatch(/^Resets at 7:40\sPM\. Keep going on Papr credits\?$/);
  });

  it("names the model when the plan doesn't include it", () => {
    const n = creditsAskNotice({ why: "plan", provider: "openai", modelName: "GPT-5.5 Pro", now });
    expect(n.headline).toBe("Not in your ChatGPT plan");
    expect(n.guidance).toBe("Your ChatGPT plan doesn't include GPT-5.5 Pro. Keep going on Papr credits?");
  });

  it("on credits: informational, stays closed, offers Stop", () => {
    const n = onCreditsNotice({ why: "limit", provider: "anthropic", resetsAt: at740, now });
    expect(n).toMatchObject({ tone: "credits", headline: "On Papr credits", action: "credits-stop" });
    expect(n.autoOpen).toBeFalsy();
    expect(n.guidance).toMatch(/^Claude resets at 7:40\sPM\. Pen switches back by itself\.$/);
  });

  it("reset phrase: today is a time, another day adds the date, past or missing is null", () => {
    expect(resetPhrase(new Date(2026, 11, 23, 9, 0).toISOString(), now)).toMatch(/^Dec 23 at 9:00\sAM$/);
    expect(resetPhrase(new Date(2026, 11, 22, 10, 0).toISOString(), now)).toBeNull();
    expect(resetPhrase(undefined, now)).toBeNull();
  });
});
