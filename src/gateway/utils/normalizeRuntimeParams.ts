/**
 * Normalize mini-app / API runtime param keys to job env conventions (UPPER_SNAKE).
 * Apps often send audit_id; job prompts expect AUDIT_ID in bash.
 */

export function normalizeRuntimeParamKey(key: string): string {
  if (key === "prompt") {
    return key;
  }
  if (/^[A-Z][A-Z0-9_]*$/.test(key)) {
    return key;
  }
  return key.toUpperCase().replace(/-/g, "_");
}

export function normalizeRuntimeParams(
  params: Record<string, string> | undefined,
): Record<string, string> {
  if (!params) {
    return {};
  }

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    normalized[normalizeRuntimeParamKey(key)] = value;
  }
  return normalized;
}

export function runtimeParamsForJobEnv(
  params: Record<string, string> | undefined,
): Record<string, string> {
  const normalized = normalizeRuntimeParams(params);
  const { prompt: _prompt, ...env } = normalized;
  return env;
}

const RUNTIME_PROVIDED = new Set(["APP_ID", "APP_DB", "JOB_DB", "JOB_DIR", "JOB_ID", "RUN_ID", "PAPR_HOME"]);

/**
 * Run inputs a caller can pass as params: ${NAME} placeholders in a job's command/prompt that
 * are not secrets (requiredKeys) and not filled in by the runner. Same rule as the cloud list.
 */
export function jobInputNames(job: { command?: string | null; prompt?: string | null; requiredKeys?: unknown }): string[] {
  const secrets = new Set(
    (Array.isArray(job.requiredKeys) ? job.requiredKeys : [])
      .map((k) => (typeof k === "string" ? k : (k as { name?: unknown })?.name))
      .filter((n): n is string => typeof n === "string"),
  );
  const out: string[] = [];
  for (const m of `${job.command ?? ""} ${job.prompt ?? ""}`.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    const name = m[1];
    if (secrets.has(name) || RUNTIME_PROVIDED.has(name) || name.startsWith("PAPR_DB_") || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}
