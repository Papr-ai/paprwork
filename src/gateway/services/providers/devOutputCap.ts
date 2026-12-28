/**
 * Dev-only output cap for testing builds that run out of room mid-step.
 *
 * The cut-off path (finishReason "length" with plan steps left) only shows up on
 * very large builds, so it can't be reproduced on demand. Setting
 * PAPR_DEV_MAX_OUTPUT_TOKENS on the dev cloud gateway lowers every model step's
 * output limit so a normal build hits it. Ignored everywhere except a Cloud Run
 * service whose name ends in "-dev", so production can never be capped by accident.
 */

const MIN_CAP = 1024;

export function devOutputCap(env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (!/-dev$/.test(env.K_SERVICE ?? "")) return undefined;
  const raw = Number(env.PAPR_DEV_MAX_OUTPUT_TOKENS);
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.max(MIN_CAP, Math.floor(raw));
}
