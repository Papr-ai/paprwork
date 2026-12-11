import type { JobInputSpec } from "./types.js";

const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_INPUTS = 20;

/** Trim, validate and dedupe declared run inputs. Bad names throw: they would never reach the job as env vars. */
export function normalizeJobInputs(inputs: readonly JobInputSpec[] | undefined): JobInputSpec[] | undefined {
  if (!inputs?.length) return undefined;
  const seen = new Set<string>();
  const out: JobInputSpec[] = [];
  for (const raw of inputs) {
    const name = raw.name?.trim() ?? "";
    if (!INPUT_NAME.test(name)) {
      throw new Error(`Job input "${name}" is not a valid env var name (letters, digits, _; not starting with a digit).`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const spec: JobInputSpec = { name };
    const description = raw.description?.trim();
    if (description) spec.description = description.slice(0, 300);
    if (raw.required === false) spec.required = false;
    const example = raw.example?.trim();
    if (example) spec.example = example.slice(0, 200);
    out.push(spec);
  }
  if (out.length > MAX_INPUTS) throw new Error(`A job can declare at most ${MAX_INPUTS} inputs.`);
  return out;
}
