/** Kept under the model context budget; the tail is the part that explains a failure. */
export const JOB_OUTPUT_MAX = 4_000;

/**
 * State plus the run's result. The host has already authorized this caller for this job
 * and decided whether output belongs in the reply (anonymous links get none), so pass
 * error/lastOutput through when present. Still a fixed schema: no arbitrary upstream fields.
 */
export function jobResult(value: unknown): Record<string, string> {
  const out = jobState(value);
  if (!value || typeof value !== "object") return out;
  const job = value as Record<string, unknown>;
  if (typeof job.name === "string" && job.name.length <= 200) out.name = job.name;
  if (typeof job.error === "string" && job.error) out.error = job.error.slice(0, 2_000);
  const output = typeof job.lastOutput === "string" ? job.lastOutput : typeof job.stdout === "string" ? job.stdout : "";
  if (output) out.lastOutput = output.slice(-JOB_OUTPUT_MAX);
  return out;
}

/** Fixed schema, including against older hosts. Never spread arbitrary upstream job fields. */
export function jobState(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object") return out;
  const job = value as Record<string, unknown>;
  for (const k of [
    "id",
    "jobId",
    "status",
    "lastRunAt",
    "completedAt",
    "finishedAt",
    "updatedAt",
  ]) {
    const field = job[k];
    if (
      typeof field === "string" &&
      field.length <= 80 &&
      /^[\w.:+-]+$/.test(field)
    )
      out[k] = field;
  }
  return out;
}

// Capacity guard, not a permission check. No caching of results or user data.
const starts = new Map<string, { until: number; count: number }>();
export function admitJobStart(
  actor: string,
  ns: string,
  slug: string,
  now = Date.now(),
): boolean {
  const key = JSON.stringify([actor, ns, slug]);
  const current = starts.get(key);
  if (current && current.until > now) return ++current.count <= 12;
  if (starts.size >= 4096) {
    for (const [k, v] of starts) if (v.until <= now) starts.delete(k);
    if (starts.size >= 4096) return false;
  }
  starts.set(key, { until: now + 60_000, count: 1 });
  return true;
}
