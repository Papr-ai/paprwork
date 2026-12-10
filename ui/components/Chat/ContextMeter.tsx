/**
 * The dial in the composer, and the panel behind it.
 *
 * Two reads, deliberately split by cost: the meter reads usage and refreshes
 * after every turn; the composition breakdown rebuilds the whole system prompt
 * and is only fetched when the panel opens.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { gateway } from "../../src/lib/gateway";
import { createCoalescedRefresh } from "../../utils/coalescedRefresh";
import { resolveAgentFocusContext } from "../../utils/agentFocusContext";
import { ContextMeterRing } from "./ContextMeterRing";
import { ContextUsagePanel } from "./ContextUsagePanel";
import { isContextInfo, type ContextInfo } from "./contextInfo";
import {
  fillFraction,
  isContextMeter,
  meterVisualStatus,
  type ContextMeter as ContextMeterData,
} from "./contextMeterModel";
import {
  planUsageRingHint,
  summarizeClaudePlanUsage,
  summarizeCodexPlanUsage,
  type BillingMode,
  type PlanProvider,
  type PlanUsageSummary,
} from "../../utils/subscriptionPlanUsage";
import "./ContextMeter.css";
import { payerLabel, payerTitle, type ChatPayer } from "./ChatPayer";

/** Minimum delay after a completed refresh while streaming. */
const LIVE_POLL_MS = 1000;
const PLAN_USAGE_MIN_INTERVAL_MS = 45_000;

interface ContextMeterProps {
  chatId: string;
  model: string;
  /** Per-chat cap from composer settings — used when no gateway session is loaded yet. */
  contextLimit: number;
  /** Refresh once the agent stops streaming — that is when a turn is billed. */
  isSending: boolean;
  openSignal?: number;
  onOpenFullInspector: (info: ContextInfo, sectionId?: string) => void;
  billingMode?: BillingMode;
  /**
   * Whose subscription allowance to read, or null on an API key.
   *
   * Both providers expose utilization, and the panel needs it from whichever
   * one is in use: without it a subscription turn cannot be told apart from a
   * turn being billed on top of a spent plan, which is the difference the
   * cost figures exist to report.
   */
  planProvider?: PlanProvider | null;
  /** Shown as a word next to the circle so it's clear without hovering. */
  payer?: ChatPayer;
}

export const ContextMeter: React.FC<ContextMeterProps> = ({
  chatId,
  model,
  contextLimit,
  isSending,
  openSignal,
  onOpenFullInspector,
  billingMode = "metered",
  payer = null,
  planProvider = null,
}) => {
  const [meter, setMeter] = useState<ContextMeterData | null>(null);
  const [meterReady, setMeterReady] = useState(false);
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<ContextInfo | null>(null);
  const [infoLoading, setInfoLoading] = useState(false);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [planUsage, setPlanUsage] = useState<PlanUsageSummary | null>(null);
  const [tick, setTick] = useState(0);
  const wasSending = useRef(isSending);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastPlanFetchMs = useRef(0);
  const refreshQueue = useRef(createCoalescedRefresh());
  const meterGeneration = useRef(0);

  useEffect(() => {
    meterGeneration.current++;
    return () => {
      meterGeneration.current++;
      refreshQueue.current.clear();
    };
  }, [chatId, model, contextLimit]);

  const loadMeter = useCallback(() => {
    const generation = meterGeneration.current;
    return refreshQueue.current.run(async () => {
      if (generation !== meterGeneration.current || document.hidden) return;
      try {
        const response = await gateway.send("chat:context-meter", {
          chatId,
          model,
          contextLimit,
        });
        if (generation === meterGeneration.current && isContextMeter(response.data)) {
          setMeter(response.data);
          setMeterReady(true);
        }
      } catch {
        if (generation === meterGeneration.current) setMeterReady(false);
      }
    });
  }, [chatId, model, contextLimit]);

  useEffect(() => {
    setMeter(null);
    setMeterReady(false);
  }, [chatId, model, contextLimit]);

  useEffect(() => {
    void loadMeter();
  }, [loadMeter]);

  /** Wait for completion before polling again; slow reads cannot accumulate. */
  useEffect(() => {
    let stopped = false;
    let loop = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (version = loop) => {
      await loadMeter();
      if (!stopped && version === loop && isSending && !document.hidden) {
        timer = setTimeout(() => void poll(version), LIVE_POLL_MS);
      }
    };
    const onVisibility = () => {
      loop++;
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    // Initial read is handled above. Start the recurring loop after its interval.
    if (isSending && !document.hidden) timer = setTimeout(() => void poll(), LIVE_POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isSending, loadMeter]);

  /**
   * Unlike `loadMeter`, this answers an explicit click, so a failure has to be
   * reported. Silence here is indistinguishable from a no-op: the panel and
   * the Full inspector button both key off `info`, so swallowing the error
   * left a button that looked clickable and did nothing.
   */
  const loadBreakdown = useCallback(async () => {
    setInfoLoading(true);
    setInfoError(null);
    try {
      const focusContext = resolveAgentFocusContext(chatId);
      const response = await gateway.send("chat:inspect-context", {
        chatId,
        model,
        ...(focusContext ? { focusContext } : {}),
      });
      if (isContextInfo(response.data)) {
        setInfo(response.data);
      } else {
        // A reply that arrives in the wrong shape is a different failure from
        // never getting one, and only this branch can tell them apart.
        setInfo(null);
        setInfoError("Gateway returned an unexpected context shape.");
      }
    } catch (error) {
      setInfo(null);
      setInfoError(
        error instanceof Error ? error.message : "Could not read the context.",
      );
    } finally {
      setInfoLoading(false);
    }
  }, [chatId, model]);

  const loadPlanUsage = useCallback(
    async (force?: boolean) => {
      if (!planProvider) {
        setPlanUsage(null);
        return;
      }
      const now = Date.now();
      if (!force && now - lastPlanFetchMs.current < PLAN_USAGE_MIN_INTERVAL_MS) {
        return;
      }
      try {
        const oauth = window.electronAPI?.oauth;
        if (planProvider === "openai") {
          const result = await oauth?.openai?.getUsageLimits?.();
          if (result?.success && result.data) {
            lastPlanFetchMs.current = now;
            setPlanUsage(summarizeCodexPlanUsage(result.data));
          }
          return;
        }
        const result = await oauth?.claude?.getUsageLimits?.();
        if (result?.success && result.data) {
          lastPlanFetchMs.current = now;
          setPlanUsage(summarizeClaudePlanUsage(result.data));
        }
      } catch {
        // A failed read leaves `planUsage` null, which the panel reports as
        // "plan usage unavailable" rather than as either "included" or
        // "billed on top" — both of which would be a guess.
      }
    },
    [planProvider],
  );

  useEffect(() => {
    // One final read after the turn lands, to swap the live figures for the
    // billed ones — cost only exists once the provider closes the turn.
    if (wasSending.current && !isSending) {
      void loadMeter();
      void loadPlanUsage(true);
    }
    wasSending.current = isSending;
  }, [isSending, loadMeter, loadPlanUsage]);

  /**
   * The elapsed clock ticks on its own rather than waiting for a poll: time is
   * the one number that advances with no server involvement, and a "time" stat
   * that jumps in one-second steps looks stalled next to a spinner.
   */
  useEffect(() => {
    if (!meter?.liveTurn) return;
    const timer = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [meter?.liveTurn]);

  useEffect(() => {
    if (planProvider && meterReady) {
      void loadPlanUsage();
    }
  }, [planProvider, meterReady, loadPlanUsage]);

  const openPanel = useCallback(() => {
    setOpen(true);
    void loadMeter();
    void loadBreakdown();
    void loadPlanUsage(true);
  }, [loadMeter, loadBreakdown, loadPlanUsage]);

  useEffect(() => {
    if (openSignal) openPanel();
  }, [openSignal, openPanel]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!meterReady || !meter) return null;

  const fraction = fillFraction(meter);
  const status = meterVisualStatus(fraction);
  const planHint = planUsageRingHint(planUsage, model);
  // `tick` exists only to force this render; its value is never used. Elapsed
  // is recomputed from the start time rather than accumulated, so a missed
  // interval — a backgrounded window throttling timers — corrects itself
  // instead of drifting permanently behind.
  void tick;
  const live = meter.liveTurn
    ? {
        ...meter.liveTurn,
        elapsedMs: Math.max(
          meter.liveTurn.elapsedMs,
          Date.now() - new Date(meter.liveTurn.startedAt).getTime(),
        ),
      }
    : null;

  return (
    <div className="ctx-meter" ref={containerRef}>
      {open ? (
        <ContextUsagePanel
          meter={meter}
          live={live}
          info={info}
          infoLoading={infoLoading}
          infoError={infoError}
          billingMode={billingMode}
          planUsage={planUsage}
          planProvider={planProvider}
          chatModelId={model}
          onClose={() => setOpen(false)}
          onRetryBreakdown={() => void loadBreakdown()}
          onOpenFullInspector={(sectionId) => {
            if (!info) return;
            onOpenFullInspector(info, sectionId);
            setOpen(false);
          }}
        />
      ) : null}
      <button
        type="button"
        className={`ctx-meter__btn ctx-meter__btn--${status}`}
        onClick={() => (open ? setOpen(false) : openPanel())}
        aria-label={`Context ${Math.round(fraction * 100)}% full${planHint ? ` · ${planHint}` : ""}`}
        title={`Context ${Math.round(fraction * 100)}% full · ${meter.model}${planHint ? ` · ${planHint}` : ""}`}
      >
        <ContextMeterRing
          fraction={fraction}
          status={status}
          live={Boolean(live)}
          // A running turn is the moment the number matters most, so the label
          // stops being conditional on the window being nearly full.
          showLabel={fraction >= 0.75 || Boolean(live)}
        />
      </button>
      {/* Outside the button: the dial is dimmed until hover, the word shouldn't be. */}
      {payer ? <span className="ctx-meter__payer" title={payerTitle(payer)}>{payerLabel(payer)}</span> : null}
    </div>
  );
};
