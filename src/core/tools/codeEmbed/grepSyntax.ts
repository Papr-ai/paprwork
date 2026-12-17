/** Observe a conservative subset of shell syntax. No eval, subprocess, glob expansion or ambient env reads.
 * Never pass the parsed representation back to the shell. Unsupported syntax means no suggestions. */
export type SearchBinary = "grep" | "rg" | "git grep";
export interface SearchIntent {
  binary: SearchBinary;
  pattern: string;
  targets: string[];
  standalone: boolean;
  mode: "discover" | "count" | "explicit";
}
interface Segment {
  words: string[];
  // Keep provenance even for a second -e/--regexp. Expanded paths are never queries.
  expanded: Set<number>;
  separator: string;
}
const join = (d: string, t: string) =>
  !d || /^(?:\/|~\/|\$)/.test(t)
    ? t
    : t === "."
      ? d
      : `${d.replace(/\/$/, "")}/${t}`;
const glob = /[*?[]/;
const variable = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;

function segments(s: string, env: Map<string, string>): Segment[] | null {
  const result: Segment[] = [];
  let expanded = new Set<number>();
  let words: string[] = [],
    word = "",
    quote = "",
    active = false;
  function endWord() {
    if (active) words.push(word);
    word = "";
    active = false;
  }
  function endSegment(separator: string) {
    endWord();
    if (!words.length) return;
    // Only standalone, literal path aliases. Never evaluate an arbitrary variable or a pattern from a secret.
    const assign = words.length === 1 && /^([a-zA-Z_]\w*)=(.*)$/.exec(words[0]);
    if (assign && !["HOME", "PAPR_HOME"].includes(assign[1])) {
      if (/^(?:\/|~\/|\.\.?\/)/.test(assign[2])) env.set(assign[1], assign[2]);
      else env.delete(assign[1]);
    }
    result.push({ words, separator, expanded });
    expanded = new Set<number>();
    words = [];
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote && quote === c) {
      quote = "";
      continue;
    }
    if (quote === "'") {
      if (!word && c === "~") return null;
      word += c;
      continue;
    }
    if (c === "\\") {
      const next = s[++i];
      if (!next) return null;
      if (next !== "\n") {
        word += quote && !/["$`\\]/.test(next) ? "\\" + next : next;
        active = true;
      }
      continue;
    }
    if (c === "`" || (c === "$" && s[i + 1] === "(")) return null;
    if (c === "$") {
      const m = variable.exec(s.slice(i));
      if (m) {
        const value = env.get(m[1] ?? m[2]);
        if (
          !value ||
          (!quote && /\s/.test(value)) ||
          (word && !/^[a-zA-Z_]\w*=$/.test(word))
        )
          return null;
        if (!words.length && !word) return null;
        expanded.add(words.length);
        word += value;
        i += m[0].length - 1;
        active = true;
        continue;
      }
      if (/[{\d@*?!'"#-]/.test(s[i + 1] ?? "")) return null;
    }
    if (quote) {
      if (!word && c === "~") return null;
      word += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      active = true;
      continue;
    }
    if (c === "#" && !active) {
      while (i + 1 < s.length && s[i + 1] !== "\n") i++;
      continue;
    }
    if (
      c === "2" &&
      !active &&
      s.startsWith("2>/dev/null", i) &&
      !/[^\s;&|]/.test(s[i + 11] ?? "")
    ) {
      i += 10;
      continue;
    }
    if ("<>(){}".includes(c)) return null;
    if (c === "&" || c === "|") {
      if (c === "&" && s[i + 1] === "&") {
        endSegment("&&");
        i++;
        continue;
      }
      if (c === "&" || s[i + 1] === "|") return null;
      endSegment("|");
      continue;
    }
    if (c === ";" || c === "\n") {
      endSegment(";");
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      continue;
    }
    word += c;
    active = true;
  }
  if (quote) return null;
  endSegment("");
  return result;
}

const valued = new Set([
  "--glob",
  "--iglob",
  "--type",
  "--type-not",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--max-count",
  "--context",
  "--after-context",
  "--before-context",
  "--max-depth",
  "--maxdepth",
  "--max-columns",
  "--color",
  "--encoding",
  "--regexp",
  "--threads",
  "--sort",
  "--sortr",
  "--engine",
  "--max-filesize",
  "--binary-files",
]);
const flag = new Set([
  "--hidden",
  "--line-number",
  "--ignore-case",
  "--case-sensitive",
  "--smart-case",
  "--no-heading",
  "--heading",
  "--no-ignore",
  "--no-config",
  "--no-messages",
  "--no-ignore-messages",
  "--with-filename",
  "--no-filename",
  "--fixed-strings",
  "--extended-regexp",
  "--perl-regexp",
  "--word-regexp",
  "--recursive",
  "--files-with-matches",
  "--only-matching",
  "--text",
  "--multiline",
  "--pcre2",
  "--follow",
  "--no-follow",
  "--column",
  "--stats",
]);

function parseArgs(
  binary: SearchBinary,
  args: string[],
  dir: string,
  standalone: boolean,
  expanded: Set<number>,
  offset: number,
): SearchIntent | null {
  const patterns: string[] = [],
    paths: string[] = [];
  let stop = false,
    count = false,
    recursive = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (expanded.has(i + offset) && (!patterns.length || arg.startsWith("-")))
      return null;
    if (!stop && arg === "--") {
      stop = true;
      continue;
    }
    if (!stop && arg.startsWith("--")) {
      const key = arg.split("=", 1)[0];
      if (key === "--recursive") recursive = true;
      if (key === "--color" && binary === "grep" && !arg.includes("="))
        continue;
      if (
        [
          "--count",
          "--count-matches",
          "--quiet",
          "--json",
          "--files-without-match",
        ].includes(key)
      )
        count = true;
      else if (valued.has(key)) {
        const v = arg.includes("=") ? arg.slice(key.length + 1) : args[++i];
        if (!v || expanded.has(i + offset)) return null;
        if (key === "--regexp") patterns.push(v);
      } else if (!flag.has(key)) return null;
      continue;
    }
    if (!stop && arg.startsWith("-")) {
      if (arg === "-") return null;
      for (let j = 1; j < arg.length; j++) {
        const k = arg[j];
        if ("ABCem".includes(k) || (binary === "rg" && "gtTjMdE".includes(k))) {
          const v = arg.slice(j + 1) || args[++i];
          if (!v || expanded.has(i + offset)) return null;
          if (k === "e") patterns.push(v);
          break;
        }
        if ("cqv".includes(k) || (k === "L" && binary !== "rg")) count = true;
        if ("rR".includes(k)) {
          if (binary === "rg") return null;
          recursive = true;
        }
        if (!"inEHIhFPrRolwscqvLaxzUSuN".includes(k)) return null;
      }
      continue;
    }
    if (!patterns.length) patterns.push(arg);
    else if (binary !== "git grep" || stop) paths.push(arg);
    else if (
      /^(?:HEAD(?:[~^]\d*)*|[0-9a-f]{7,40}|(?:origin|refs)\/[\w./-]+)$/.test(
        arg,
      )
    )
      standalone = false;
    else paths.push(arg); // git grep also accepts pathspecs without --
  }
  if (
    !patterns.length ||
    patterns.some((p) => (!count && !p.trim()) || p.length > 1024) ||
    paths.some((p) => !p || p === "-" || /[$`]/.test(p))
  )
    return null;
  if (binary === "grep" && !paths.length && !recursive) return null;
  if (paths.length > 32) return null;
  const explicit =
    paths.length === 1 &&
    paths.every((p) => !glob.test(p) && /\.[\w+-]+$/.test(p));
  return {
    binary,
    pattern: patterns.join("|"),
    targets: (paths.length ? paths : ["."]).map((p) => join(dir, p)),
    standalone,
    mode: count ? "count" : explicit ? "explicit" : "discover",
  };
}

export function searchIntents(
  command: string,
  vars: Record<string, string> = {},
): SearchIntent[] {
  if (command.length > 32768 || !/\b(?:rg|grep)\s/.test(command)) return [];
  // A read-only prefix before a separate heredoc is observable. The heredoc command, its
  // body and all subsequent commands are opaque. Never scan embedded scripts as shell.
  const heredoc = command.indexOf("<<");
  let prefix = command;
  if (heredoc >= 0) {
    const before = command.slice(0, heredoc);
    const sep = Math.max(
      before.lastIndexOf("\n"),
      before.lastIndexOf(";"),
      before.lastIndexOf("&&"),
    );
    if (
      sep < 0 ||
      !/^\s*(?:python3?|node|cat)\b[^;&|'"`<>]*$/.test(
        before.slice(sep + (before[sep] === "&" ? 2 : 1)),
      )
    )
      return [];
    prefix = before.slice(0, sep);
  }
  const parts = segments(prefix, new Map(Object.entries(vars)));
  if (!parts || parts.length > 64) return [];
  const out: SearchIntent[] = [];
  let dir = "";
  for (const [i, part] of parts.entries()) {
    if (parts[i - 1]?.separator === "|") {
      if (/^\w+=/.test(part.words[0])) return [];
      continue;
    }
    const [first, ...args] = part.words;
    if (first === "cd") {
      if (args[0] === "--") args.shift();
      if (
        args.length !== 1 ||
        !args[0] ||
        args[0] === "-" ||
        /[$*?[]/.test(args[0]) ||
        part.separator === "|"
      )
        return [];
      dir = join(dir, args[0]);
      continue;
    }
    if (
      [
        "pushd",
        "popd",
        "source",
        ".",
        "eval",
        "exec",
        "if",
        "then",
        "do",
        "for",
        "while",
        "case",
        "function",
      ].includes(first) ||
      /^(?:export|unset|declare|local|typeset)$/.test(first)
    )
      return [];
    if (
      /^\w+=/.test(first) &&
      (args.length ||
        /^(?:PAPR_HOME|HOME)=/.test(first) ||
        parts[i - 1]?.separator === "|" ||
        part.separator === "|")
    )
      return [];
    let root = dir;
    let bin = first.replace(/^\/(?:usr\/)?(?:local\/)?bin\//, "");
    if (bin === "git") {
      if (args[0] === "-C") {
        if (!args[1]) return [];
        root = join(root, args[1]);
        args.splice(0, 2);
      }
      if (args.shift() !== "grep") continue;
      bin = "git grep";
    }
    if (bin !== "grep" && bin !== "rg" && bin !== "git grep") continue;
    const parsed = parseArgs(
      bin,
      args,
      root,
      parts.length === 1 && heredoc < 0,
      part.expanded,
      part.words.length - args.length,
    );
    if (!parsed || parsed.pattern.length > 2048) return [];
    if (part.separator === "|") {
      for (
        let j = i + 1;
        j < parts.length && parts[j - 1].separator === "|";
        j++
      ) {
        if (/^(?:\/usr\/bin\/)?wc$/.test(parts[j].words[0]))
          parsed.mode = "count";
      }
    }
    out.push(parsed);
  }
  return out;
}
