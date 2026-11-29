/**
 * FinishSetupStep — last gated stage. No screen of its own: it ends onboarding
 * and drops the user into a new chat, which is where they connect tools (the
 * "Connect your tools" pill) and pick a first app (Discover under the input).
 *
 * Two things this must get right, both learned from the old Recommend step:
 * 1. Don't release until the gateway can answer a chat. Releasing early put the
 *    user in a chat that sat on "Gateway still starting…". We hold here with a
 *    visible "Getting your workspace ready" state instead.
 * 2. Arm runAfterWorkspaceMount BEFORE onComplete(). Releasing the gate triggers
 *    the cold-boot tab restore, which clears the tab store — a chat opened
 *    before it finished was wiped.
 */

import { useEffect, useRef } from "react";
import { getOnboardingState, saveOnboardingState } from "../../utils/onboardingState";
import { recordOnboardingComplete } from "../../utils/onboardingRemote";
import { isGatewayReady, waitForGatewayReady } from "../../utils/waitForGatewayReady";
import { runAfterWorkspaceMount } from "../../utils/runAfterWorkspaceMount";
import { openNewChatTab } from "../../utils/openChatWithPrompt";
import { trackEvent } from "../../lib/telemetry";
import { AuthProgressDots } from "./AuthProgressDots";
import "./onboardingTheme.css";

interface FinishSetupStepProps {
  /** Release the gate and render the workspace. */
  onComplete: () => void;
  /** Settings → Dev: never write onboarding state; the workspace is already mounted. */
  previewMode?: boolean;
}

export function FinishSetupStep({ onComplete, previewMode = false }: FinishSetupStepProps) {
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      if (!(await isGatewayReady())) await waitForGatewayReady();
      if (!previewMode) {
        // `completed` is what stops App.tsx reopening any in-workspace onboarding.
        saveOnboardingState({
          ...getOnboardingState(),
          phase: "completed",
          dismissedAt: new Date().toISOString(),
        });
        // Durable, per-user: must not be re-gated on their next machine.
        void recordOnboardingComplete();
        trackEvent("paprwork_onboarding_step_completed", {
          step_name: "finish",
          lands_on: "new_chat",
        } as Record<string, unknown>);
      }
      runAfterWorkspaceMount(() => openNewChatTab(), { immediate: previewMode });
      onComplete();
    })();
  }, [onComplete, previewMode]);

  return (
    <div className="onboarding-flow onboarding-screen">
      <div className="onboarding-screen-inner">
        <div className="onboarding-head-row">
          <div className="onboarding-head-row__start" aria-hidden />
          <div className="onboarding-head-row__center">
            <AuthProgressDots activeIndex={2} />
          </div>
          <div className="onboarding-head-row__end" aria-hidden />
        </div>
        <h1 className="onboarding-h1">Getting your workspace ready</h1>
        <p className="onboarding-lede">Your first chat opens the moment Papr has finished starting up.</p>
        <div className="onboarding-wait-row">
          <span className="onboarding-spinner onboarding-spinner--inline" />
          <span>Almost there…</span>
        </div>
      </div>
    </div>
  );
}
