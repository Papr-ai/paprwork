import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { searchIntents, type SearchIntent } from "./grepSyntax.js";

export type Scope = "app" | "job" | "chat" | "doc" | "context" | "repo";
export type SearchRoute = {
  scope: Scope;
  path: string;
  pattern: string;
  anchors: string[];
  binary: SearchIntent["binary"];
  standalone: boolean;
  mode: SearchIntent["mode"];
};
export interface RoutingOptions {
  paprRoot: string;
  cwd: string;
  home?: string;
  checkDisk?: boolean;
}
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const inside = (root: string, p: string) =>
  p === root || p.startsWith(root + path.sep);
function classify(
  p: string,
  root: string,
  disk: boolean,
): { scope: Scope; key: string } | undefined {
  const parent = p.split(/[?*[]/, 1)[0];
  const base =
    parent === p || parent.endsWith(path.sep) ? parent : path.dirname(parent);
  if (!inside(root, p)) {
    // A foreign or malformed Papr path must not fall through to an enclosing git repo.
    if (
      /\/(?:Papr|orgs\/[^/]+\/namespaces|(?:apps|jobs)\/[\da-f-]{36})(?:\/|$)/i.test(
        p,
      )
    )
      return;
    if (
      disk &&
      fs.existsSync(root) &&
      inside(fs.realpathSync(root), fs.realpathSync(base))
    )
      return;
    return { scope: "repo", key: disk ? fs.realpathSync(base) : base };
  }
  const [kind, id = ""] = path.relative(root, p).split(path.sep);
  let scope: Scope,
    key = path.join(root, kind);
  if (kind === "apps" || kind === "Jobs" || kind === "jobs") {
    if (!uuid.test(id)) return;
    scope = kind === "apps" ? "app" : "job";
    key = path.join(key, id);
  } else if (kind === "documents") scope = "doc";
  else if (kind === "Chats") scope = "chat";
  else if (kind === "workspace") scope = "context";
  else if (kind === "repos" && id && !/[?*[]/.test(id)) {
    scope = "context";
    key = path.join(key, id);
  } else return;
  if (disk) {
    const canonical = path.join(
      fs.realpathSync(root),
      path.relative(root, key),
    );
    if (
      fs.realpathSync(key) !== canonical ||
      !inside(canonical, fs.realpathSync(base))
    )
      return;
  }
  return { scope, key };
}

/** Pure when checkDisk=false (fixtures only). At runtime validate the actual root and literal path prefix.
 * A whole shell tool call gets at most one suggestion block. Never combine projects. */
export function routeSearch(
  command: string,
  opts: RoutingOptions,
): SearchRoute | undefined {
  try {
    const home = opts.home ?? os.homedir(),
      root = path.resolve(opts.paprRoot),
      disk = opts.checkDisk !== false;
    const expand = (s: string) => s.replace(/^~(?=\/|$)/, () => home);
    if (opts.cwd.split(/[\\/]/).includes("..")) return;
    const intents = searchIntents(command, { PAPR_HOME: root, HOME: home });
    let chosen: SearchRoute | undefined, key: string | undefined;
    let remainingTargets = 48;
    for (const intent of intents) {
      if ((remainingTargets -= intent.targets.length) < 0) return;
      if (intent.targets.some((p) => /(?:^|\/)\.\.(?:\/|$)/.test(p))) return;
      const targets = intent.targets.map((t) =>
        path.resolve(expand(opts.cwd), expand(t)),
      );
      for (const target of targets) {
        const match = classify(target, root, disk);
        if (!match || (key && key !== match.key)) return;
        key = match.key;
        if (
          chosen &&
          (chosen.mode === "discover" || intent.mode !== "discover")
        )
          continue;
        const mode =
          intent.mode === "discover" &&
          targets.length === 1 &&
          disk &&
          !/[?*[]/.test(target) &&
          fs.statSync(target).isFile()
            ? "explicit"
            : intent.mode;
        const scope = match.scope;
        // Project lookup needs the root, not the (possibly nonexistent) literal '*.ts'.
        const resolved =
          scope === "app" || scope === "job" || scope === "context"
            ? key
            : scope === "repo" && /[?*[]/.test(target)
              ? key
              : target;
        if (scope === "repo" && /["']/.test(resolved)) return;
        chosen = {
          scope,
          path:
            scope === "repo" && /\s/.test(resolved)
              ? JSON.stringify(resolved)
              : resolved,
          mode,
          binary: intent.binary,
          pattern: intent.pattern,
          // Preserve useful local filename anchors without exposing the full shell command.
          anchors: targets
            .map((t) => path.basename(t))
            .filter((t) => /^[\w.-]{1,90}\.[a-zA-Z]{1,6}$/.test(t))
            .slice(0, 8),
          standalone: intent.standalone,
        };
      }
    }
    return chosen;
  } catch {
    return;
  }
}

/** Compatibility API for syntax-only callers; never used to authorize a runtime lookup. */
export function grepTarget(
  command: string,
  type: "app" | "chat" | "context" | "repo",
  cwd = "",
) {
  const intent = searchIntents(command, {
    PAPR_HOME: "$PAPR_HOME",
    HOME: "~",
  })[0];
  if (!intent) return null;
  let target = intent.targets[0];
  if (cwd && !/^(?:~|\/|\$)/.test(target)) target = path.resolve(cwd, target);
  const sub = target
    .match(
      /(?:\/orgs\/[^/]+\/namespaces\/[^/]+|\/Papr|\$PAPR_HOME)\/(apps|jobs|Chats|documents|workspace|repos)(?:\/|$)/i,
    )?.[1]
    ?.toLowerCase();
  if (type === "app" && sub !== "apps" && sub !== "jobs") return null;
  if (type === "chat" && sub !== "chats") return null;
  if (
    type === "context" &&
    !["documents", "workspace", "repos"].includes(sub ?? "")
  )
    return null;
  if (type === "chat" && /\s/.test(target)) target = JSON.stringify(target);
  return { pattern: intent.pattern, path: target };
}
