/**
 * How much memory a shell command is likely to need, before it runs.
 *
 * Heavy = loads a model or a VM-sized runtime (torch / transformers scripts, local LLM servers, docker). The Nov 19
 * panic had four such Python processes from agents (3.5-5.6 GB each) on a 16 GB Mac. Light commands (grep, git, ls,
 * cat, curl, sqlite3, most npm/node scripts) never wait.
 *
 * Classification looks at the commands the line actually runs (simpleCommands), not at any text in it: a heredoc,
 * a quoted string or a file being edited that mentions "ollama run" or "torch" does not make `cat > f <<EOF` heavy.
 * A line made only of read-only tools (LIGHT_TOOLS) is light, whatever the learned table says.
 *
 * Every agent-started process tree is measured by the watchdog, and a command shape (launcher + script) that once
 * peaked over HEAVY_LEARNED_BYTES is treated as heavy from then on (learned table, persisted).
 */
import * as fs from "fs";
import * as path from "path";

export type CostClass = "light" | "medium" | "heavy";
export interface CommandCost { cls: CostClass; estimateBytes: number; signature: string; why: string }

const GB = 1024 ** 3;
export const HEAVY_DEFAULT_BYTES = 4 * GB;
export const MEDIUM_DEFAULT_BYTES = 1 * GB;
/** A shape that peaked above this once is heavy from then on. */
export const HEAVY_LEARNED_BYTES = 1.5 * GB;

/** Matched against each simple command (its words joined), never against the raw line. */
const HEAVY: Array<[RegExp, string]> = [
  [/^(ollama\s+(run|serve)|llama-(server|cli)|mlx_lm\S*|vllm|text-generation-launcher|lmstudio|lms\s+load)\b/, "local LLM"],
  [/^(python[\d.]*\s+-m\s+(mlx_lm|vllm|llama_cpp)|python[\d.]*\s+\S*llama\.cpp)/, "local LLM"],
  [/^(docker\s+(run|compose\s+up|build)|docker-compose\s+up|podman\s+run)\b/, "container"],
  [/^(python[\d.]*|uv\s+run|poetry\s+run|pipenv\s+run)\b.*\s--(model|device|workers|checkpoint|weights)\b/, "Python with a model / device flag"],
  [/^(python[\d.]*|uv\s+run|poetry\s+run)\b.*?\b[\w./-]*(train|finetune|embed|encode|inference|infer|serve|worker|e2e_local|bench|eval|convert|quantiz)\w*\.py\b/, "Python model script"],
  [/^python[\d.]*\s+-c\s+["'][^"']*\b(torch|transformers|sentence_transformers|mlx|onnxruntime|coremltools|vllm|tensorflow|jax)\b/, "inline Python loading ML libraries"],
  [/^(torchrun|accelerate\s+launch|deepspeed)\b/, "distributed torch launcher"],
];
const MEDIUM: Array<[RegExp, string]> = [
  [/^(npx\s+)?(pytest|vitest|jest|tsc|webpack|xcodebuild|gradle|mvn)\b|^(cargo|go)\s+(build|test)\b|^swift\s+build\b|^(npx\s+)?(next|vite)\s+build\b|^npm\s+(ci|install|test|run\s+build)\b/, "build / test suite"],
  [/^(python[\d.]*|node|npx\s+tsx|tsx)\s+[\w./-]+\.(py|mts|ts|js|mjs)\b/, "script"],
];

const SKIP_WORDS = new Set(["nohup", "env", "time", "exec", "command", "builtin", "do", "then", "else", "elif", "if", "while", "until", "!", "{", "}"]);

/**
 * Simple commands of a shell line, quote-aware: split on ; & | newlines and subshell / substitution boundaries.
 * Leading VAR=value assignments, wrappers (nohup, env, time, timeout N, exec) and shell keywords are dropped.
 * Heredoc bodies become extra entries; they are almost never a launcher, and a light-tool check treats them as
 * unknown (so a heredoc line is never "light only", but is not heavy either unless a body line starts with one).
 */
export function simpleCommands(command: string): string[][] {
  const heredoc = /<<-?\s*['"]?(\w+)['"]?/g;
  // Drop heredoc bodies entirely: they are data, not commands.
  let src = command;
  for (const m of command.matchAll(heredoc)) {
    const tag = m[1]!;
    const start = src.indexOf("\n", src.indexOf(m[0]));
    if (start < 0) continue;
    const end = src.indexOf(`\n${tag}`, start);
    src = src.slice(0, start) + (end < 0 ? "" : src.slice(end + tag.length + 1));
  }
  const parts: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (q) { if (ch === q) q = null; cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "\\" && i + 1 < src.length) { cur += ch + src[++i]; continue; }
    if (";&|\n()`".includes(ch) || (ch === "$" && src[i + 1] === "(")) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  const out: string[][] = [];
  for (const p of parts) {
    const w = p.trim().split(/\s+/).filter(Boolean);
    for (;;) {
      if (!w.length) break;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!) || SKIP_WORDS.has(w[0]!)) { w.shift(); continue; }
      if (w[0] === "timeout") { w.splice(0, 2); continue; }
      break;
    }
    // Redirection-only fragments ("> out.log 2>&1") and bare words like "2" from "2>&1" are not commands.
    if (w.length && !/^[0-9]*[<>]/.test(w[0]!) && !/^\d+$/.test(w[0]!)) out.push(w);
  }
  return out;
}

const base = (w: string): string => w.replace(/^["']|["']$/g, "").split("/").pop()!;

/**
 * Read-only / tiny tools. A line made only of these is light whatever the learned table says. Nov 29: `cd` had learned
 * 1.86 GB from an unrelated run, so every `cd repo && grep …` was refused with 3-4 GB free.
 */
export const LIGHT_TOOLS = new Set([
  "cd", "pwd", "ls", "cat", "head", "tail", "less", "grep", "egrep", "fgrep", "rg", "ag", "find", "fd", "sed", "awk",
  "wc", "sort", "uniq", "cut", "tr", "echo", "printf", "true", "false", "test", "[", "[[", "sleep", "date", "which",
  "type", "file", "stat", "du", "df", "git", "gh", "curl", "wget", "sqlite3", "jq", "diff", "cmp", "basename",
  "dirname", "realpath", "readlink", "mkdir", "touch", "cp", "mv", "ln", "rm", "tee", "ps", "lsof", "export", "set",
  "unset", "for", "done", "fi", "esac", "case", "vm_stat", "memory_pressure", "uname", "whoami", "id", "open",
  "shasum", "md5", "base64", "xxd", "column", "nl", "comm", "paste", "join", "tac", "rev", "seq", "kill", "pkill",
  "pgrep", "defaults", "plutil", "mdfind", "zip", "unzip", "tar", "gzip", "gunzip", "xargs",
]);

export function isLightLine(command: string): boolean {
  const cmds = simpleCommands(command);
  return cmds.length > 0 && cmds.every((w) => LIGHT_TOOLS.has(base(w[0]!)));
}

const INTERPRETERS = new Set(["python", "node", "tsx", "deno", "bun", "uv run", "poetry run", "npx tsx"]);
const LAUNCHERS = new Set(["python", "node", "tsx", "ollama", "docker", "llama-server", "torchrun", "pytest", "vitest", "uv", "poetry", "npx", "deno", "bun"]);

/**
 * Stable shape of a command for the learned table: launcher + script basename (+ --model value), taken only from a
 * simple command that starts with a real launcher. "" when there is none: such lines are never learned or matched
 * (the old first-word fallback learned peaks for "cd" and "sleep index.ts").
 */
export function commandSignature(command: string): string {
  for (const w of simpleCommands(command)) {
    const first = base(w[0]!).replace(/^python[\d.]+$/, "python");
    if (!LAUNCHERS.has(first)) continue;
    let launcher = base(w[0]!);
    let rest = w.slice(1);
    if ((first === "uv" || first === "poetry") && rest[0] === "run") { launcher = `${first} run`; rest = rest.slice(1); }
    else if (first === "npx") {
      if (!rest[0] || rest[0].startsWith("-")) continue;
      launcher = `npx ${base(rest[0])}`;
      rest = rest.slice(1);
    }
    const script = rest.map(base).find((t) => /^[\w.-]+\.(py|mts|ts|js|mjs|cjs|sh)$/.test(t));
    const model = w.join(" ").match(/--model[ =]([\w./:-]+)/)?.[1];
    // An interpreter with no script (`python3 - <<EOF`, `node -e`) is a different program every time: one heavy
    // heredoc must not make every later heredoc heavy. Inline ML imports are still caught by the HEAVY patterns.
    if (!script && !model && INTERPRETERS.has(launcher.replace(/^python[\d.]+$/, "python"))) continue;
    return [launcher, script, model].filter(Boolean).join(" ");
  }
  return "";
}

/**
 * Learned-table key. Scheduled jobs get their own key ("job:<id> python3 main.py"): many jobs run a script called
 * main.py, and one job's 1.7 GB peak was blocking the Release Desk sync (Nov 29). Agent commands share keys by shape.
 */
export function learnedKey(signature: string, owner?: string): string {
  return signature && owner?.startsWith("job:") ? `${owner} ${signature}` : signature;
}

export function estimateCommandCost(command: string, learned: Record<string, number> = {}, owner?: string): CommandCost {
  const signature = learnedKey(commandSignature(command), owner);
  if (isLightLine(command)) return { cls: "light", estimateBytes: 0, signature, why: "light command" };
  const peak = signature ? learned[signature] : undefined;
  if (peak !== undefined && peak >= HEAVY_LEARNED_BYTES)
    return { cls: "heavy", estimateBytes: Math.round(peak * 1.1), signature, why: `peaked at ${(peak / GB).toFixed(1)} GB last time` };
  // Measured small before (e.g. an "eval_report.py" the name regex flags): trust the measurement, not the name.
  if (peak !== undefined && peak < HEAVY_LEARNED_BYTES / 2)
    return { cls: "medium", estimateBytes: Math.round(peak * 1.2), signature, why: `peaked at ${(peak / GB).toFixed(2)} GB last time` };
  // First word by basename, so "~/.venv/bin/python x.py" matches like "python x.py".
  const cmds = simpleCommands(command).map((w) => [base(w[0]!), ...w.slice(1)].join(" "));
  for (const [re, why] of HEAVY) if (cmds.some((c) => re.test(c))) return { cls: "heavy", estimateBytes: Math.max(HEAVY_DEFAULT_BYTES, peak ?? 0), signature, why };
  for (const [re, why] of MEDIUM) if (cmds.some((c) => re.test(c))) return { cls: "medium", estimateBytes: Math.max(MEDIUM_DEFAULT_BYTES, peak ?? 0), signature, why };
  return { cls: "light", estimateBytes: 0, signature, why: "light command" };
}

/** Learned peak RSS per command signature, persisted under the data dir (best effort). */
export class LearnedPeaks {
  private table: Record<string, number> = {};
  constructor(private readonly file: string | null) {
    if (file) try { this.table = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.table = {}; }
    // Entries written by the old first-word fallback ("cd", "sleep index.ts", "W=…; bash.ts") can never be a
    // launcher shape now; drop them so they stop showing up as heavy.
    for (const k of Object.keys(this.table)) {
      const head = k.replace(/^job:\S+ /, "").split(" ")[0]!.replace(/^python[\d.]+$/, "python");
      if (!LAUNCHERS.has(head)) delete this.table[k];
    }
  }
  get all(): Record<string, number> { return this.table; }
  record(signature: string, peakBytes: number): void {
    if (!signature || peakBytes < 256 * 1024 ** 2) return;
    // Remember the larger of the old and new peaks, decayed a little so a one-off spike fades over many runs.
    const prev = this.table[signature] ?? 0;
    this.table[signature] = Math.round(Math.max(peakBytes, prev * 0.9));
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.table));
    } catch { /* best effort */ }
  }
}
