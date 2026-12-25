import { getPaprRoot, getPaprDataDir } from "../../utils/paprRoot.js";
import { getUserMessageForTools } from "../context.js";
import { routeSearch, type SearchRoute } from "./grepRoute.js";
import {
  startDecision,
  type Pending,
  type SearchTrace,
} from "./searchTrace.js";
import { codeSearchQuery } from "./searchQuery.js";
import { isExactLookupHit, shownHits } from "./hitFilter.js";
import { grepCloudMemoryEnabled } from "../searchDefaults.js";
import type { DeviceGrepHits, MemoryCodeSearch } from "../bash.js";

interface Helpers {
  earlier: (
    pattern: string,
    kind: "chat" | "doc",
    prefix?: string,
  ) => Promise<string>;
  cloud: (pattern: string, path: string) => Promise<MemoryCodeSearch>;
  merge: (
    hits: DeviceGrepHits["hits"],
    cloud: MemoryCodeSearch["hits"],
  ) => MemoryCodeSearch["hits"];
  render: (dev: DeviceGrepHits) => string;
  consent: (root: string) => string;
}
interface Observation {
  route?: SearchRoute;
  trace: SearchTrace;
  root: string;
}
export function observeSearch(
  command: string,
  cwd: string,
  id?: string,
  override?: string,
): Observation | undefined {
  if (!/\b(?:rg|grep)\s/.test(command)) return;
  try {
    const root = getPaprRoot();
    const route =
      override && override !== root
        ? undefined
        : routeSearch(command, { cwd: cwd || process.cwd(), paprRoot: root });
    const trace = startDecision(
      route?.binary ?? "bash",
      route?.scope ?? "skip",
      id,
    );
    if (!route) trace.finish("unsupported");
    return { route, trace, root };
  } catch {
    return;
  }
}

interface Evidence {
  block: string;
  outcome: "shown" | "filtered" | "empty" | "consent" | "disabled" | Pending;
  candidates?: number;
  shown?: number;
  jev?: boolean;
  graph?: boolean;
  mappings?: number;
}
const none = (outcome: Evidence["outcome"]): Evidence => ({
  outcome,
  block: "",
});
const BUDGET = 2000;
export const HINT_CHARS = 2400;
async function retrieve(
  r: SearchRoute,
  root: string,
  stdout: string,
  helpers: Helpers,
  deadline: number,
): Promise<Evidence> {
  const { pattern, scope, path } = r;
  if (getPaprRoot() !== root) return none("disabled");
  if (scope === "chat" || scope === "doc") {
    const block = await helpers.earlier(pattern, scope);
    return { block, outcome: block ? "shown" : "empty" };
  }
  const request = getUserMessageForTools();
  const query = codeSearchQuery(pattern, request);
  // Do not send the compound shell string (unrelated statements, substituted secrets) to a reranker.
  const command = [r.binary, pattern, ...r.anchors].join(" ");
  const project = scope === "app" || scope === "job";
  const cloud =
    project && grepCloudMemoryEnabled()
      ? helpers.cloud(pattern, path).catch(() => null)
      : null;
  let dev: DeviceGrepHits & { pending?: Pending };
  if (scope === "repo") {
    const { folderForGrep } = await import("../contextSearch/folders.js");
    const folder = folderForGrep(
      process.env.PAPR_CODE_EMBED_DATA_DIR || getPaprDataDir(),
      path,
    );
    if (folder) {
      const block = await helpers.earlier(
        pattern,
        "doc",
        `${folder.split(/[\\/]/).pop()}/`,
      );
      return { block, outcome: block ? "shown" : "empty" };
    }
    const { repoHitsForGrep } = await import("./repoGrep.js");
    const res = await repoHitsForGrep(path, query, BUDGET, undefined, {
      command,
      pattern,
      userRequest: request,
    });
    if (res.askRepo)
      return { block: helpers.consent(res.askRepo), outcome: "consent" };
    dev = res;
  } else {
    const { deviceHitsForGrep } = await import("./runtime.js");
    dev = await deviceHitsForGrep(path, query, BUDGET);
  }
  const memory = await cloud;
  if (Date.now() >= deadline || getPaprRoot() !== root) return none("timeout");
  const eligible = shownHits(dev.hits);
  const hits = eligible.length
    ? helpers.merge(eligible, memory?.hits ?? [])
    : (memory?.hits ?? []);
  const shown = shownHits(dev.hits, { grepStdout: stdout }).slice(0, 8);
  const blocks: string[] = [];
  let pointers = "",
    graph = false,
    jev = !!dev.reranked,
    mappings = 0;
  if (project && hits.length) {
    const { codePointersForGrep } = await import("../codeSearchV2.js");
    if (Date.now() >= deadline) return none("timeout");
    pointers = await codePointersForGrep(
      path,
      command,
      pattern,
      pattern,
      hits,
      stdout,
      request,
    );
    graph = !!pointers;
    jev ||= pointers.includes("ranked by Jev");
    mappings = pointers
      .split("\n")
      .filter((line) => line.startsWith("Field link: ")).length;
    if (pointers) blocks.push(pointers);
  }
  // Suppress the generic semantic list when pointers already cover those paths.
  const extra = shown.filter(
    (h) =>
      !pointers
        .split("\n")
        .some(
          (line) =>
            line.startsWith(h.path + ":") || line.startsWith(h.path + "  "),
        ),
  );
  if (extra.length) blocks.push(helpers.render({ ...dev, hits: extra }));
  if (memory?.block && !blocks.length) blocks.push(memory.block);
  const block = blocks.join("\n").slice(0, HINT_CHARS);
  const displayed = block
    .split("\n")
    .filter(
      (l) =>
        l &&
        !l.startsWith("===") &&
        !l.startsWith("also check") &&
        !l.startsWith("Field link: "),
    ).length;
  return {
    block,
    candidates: dev.hits.length + (memory?.hits.length ?? 0),
    shown: displayed,
    graph,
    jev,
    mappings,
    outcome: block
      ? "shown"
      : (dev.pending ??
        (dev.hits.length || hits.length
          ? "filtered"
          : dev.tier === "disabled" || dev.tier === "off"
            ? "disabled"
            : "empty")),
  };
}

/** The real command ran exactly once before this point. Nothing here can turn its failure into a success. */
export async function searchHints(
  o: Observation | undefined,
  stdout: string,
  helpers: Helpers,
): Promise<string | undefined> {
  if (!o?.route) return;
  const { route: r, trace } = o;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (process.env.PAPR_GREP_HINTS === "0") {
      trace.finish("disabled");
      return;
    }
    if (
      r.mode === "count" ||
      (r.mode === "explicit" && r.scope !== "doc" && r.scope !== "chat")
    ) {
      trace.finish(r.mode);
      return;
    }
    if (
      r.scope !== "doc" &&
      r.scope !== "chat" &&
      isExactLookupHit(r.pattern, stdout)
    ) {
      trace.finish("exact");
      return;
    }
    const wait = new Promise<Evidence>((resolve) => {
      timer = setTimeout(() => resolve(none("timeout")), BUDGET);
    });
    const e = await Promise.race([
      retrieve(
        r,
        o.root,
        stdout.slice(0, 100000),
        helpers,
        Date.now() + BUDGET,
      ),
      wait,
    ]);
    if (getPaprRoot() !== o.root) {
      trace.finish("disabled");
      return;
    }
    trace.d.candidates = e.candidates ?? 0;
    trace.d.shown = e.shown ?? 0;
    trace.d.jev = !!e.jev;
    trace.d.graph = !!e.graph;
    trace.d.mappings = e.mappings ?? 0;
    trace.finish(e.outcome);
    // Earlier-context hits already have a whole-message-aware cap in contextBlock.
    if (e.block.startsWith("=== On-device earlier-context search"))
      return e.block;
    return e.block.slice(0, HINT_CHARS) || undefined;
  } catch {
    trace.finish("error");
    return;
  } finally {
    clearTimeout(timer);
  }
}
