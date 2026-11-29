/**
 * Onboarding has no recommendation screen: Connect AI hands off to the finish
 * stage, which completes onboarding and opens a new chat. These guard the parts
 * that broke before (chat wiped by the tab restore, chat opened before the
 * gateway could answer).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, "../../ui", p), "utf8");

describe("onboarding finishes in a new chat", () => {
  it("Connect AI goes straight to the finish stage, which renders FinishSetupStep", () => {
    const flow = read("components/Auth/AuthFlow.tsx");
    expect(flow).toContain('onDone={() => setStage("recommend")}');
    expect(flow).toContain("<FinishSetupStep");
    expect(flow).not.toContain("RecommendStep");
  });

  it("waits for the gateway, marks completed, and arms the chat before releasing the gate", () => {
    const src = read("components/Auth/FinishSetupStep.tsx");
    const ready = src.indexOf("waitForGatewayReady()");
    const completed = src.indexOf('phase: "completed"');
    const arm = src.indexOf("runAfterWorkspaceMount(() => openNewChatTab()");
    const release = src.indexOf("onComplete();");
    expect(ready).toBeGreaterThan(-1);
    expect(completed).toBeGreaterThan(ready);
    expect(arm).toBeGreaterThan(completed);
    expect(release).toBeGreaterThan(arm);
    expect(src).toContain("recordOnboardingComplete()");
  });

  it("progress shows three steps", () => {
    const dots = read("components/Auth/AuthProgressDots.tsx");
    expect(dots).toContain("([0, 1, 2] as const)");
    expect(dots).toContain("of 3");
  });
});
