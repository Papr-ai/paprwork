/**
 * One picture per card. Each scene gets its own image so the story reads like a short film:
 * cover (the week's theme), time (rhythm), goal (that goal's theme), quiet (stillness),
 * wins (arrival), next (a road ahead). Same visual language across a week: deep navy and
 * electric blue, cinematic light, negative space where the words sit. Never text, people or faces.
 *
 * Uses the user's Google key through the existing generate_media service (Gemini image). Without a
 * key every card falls back to the brand gradient. Images are made 3 at a time and cached per week.
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprDataDir } from "../../../core/utils/paprRoot.js";
import type { Moment, WeekFacts } from "./types.js";
import { DAY_NAMES } from "./weeks.js";

export const ART_MODEL = "gemini-3.1-flash-image";
export const artDir = () => path.join(getPaprDataDir(), "week-review");

const STYLE = "Cinematic abstract photograph, soft directional light, deep navy and electric blue tones with one warm accent, " +
  "shallow depth of field, premium editorial look, calm and optimistic, lots of empty space in the lower left for title text. " +
  "No text, no letters, no numbers, no logos, no people, no faces, no hands, no screens.";

const theme = (t: string) => t.replace(/[^\p{L}\p{N}\s,&'-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 70);

/** The scene for one card. Pure, unit-tested. */
export function scenePrompt(m: Moment, f: WeekFacts): string {
  const peakDay = f.days.findIndex((d) => d.peak);
  switch (m.kind) {
    case "cover": {
      const lead = f.goals.find((g) => g.tasksDone.length || g.hours >= 0.5) ?? f.goals[0];
      return `A sweeping wide landscape at first light that evokes a working week ${lead ? `devoted to "${theme(lead.title)}"` : "of steady focus"}. ${STYLE}`;
    }
    case "stat":
      return m.goalId
        ? `A quiet metaphor for steady progress on "${theme(m.kicker)}": a path of small glowing stones crossing still water. ${STYLE}`
        : `Seven tall columns of light in a dark hall, the ${peakDay >= 0 ? DAY_NAMES[peakDay].toLowerCase() : "middle"} column brightest, rhythm and pace. ${STYLE}`;
    case "work": return `An architect's drafting table seen from above, neat stacks of plans and a single warm lamp, focused craft. ${STYLE}`;
    case "agents": return `A calm automated workshop at night, rows of small machines glowing softly, tireless and orderly. ${STYLE}`;
    case "people": return `Lanterns along a shared mountain path, linked by soft threads of light, a sense of teamwork. ${STYLE}`;
    case "decided": return `A signpost at a fork in a mountain trail at golden hour, one path clearly lit. ${STYLE}`;
    case "quiet": return `A still, unlit lantern on a calm lake at dusk, patient and hopeful, nothing wrong, just waiting. ${STYLE}`;
    case "wins": return `A mountain ridge catching the first sun after a long climb, a sense of arrival${m.goalId ? ` for "${theme(m.kicker)}"` : ""}. ${STYLE}`;
    case "next": return `A clean road at dawn leading forward into open country, three soft lights ahead on the horizon. ${STYLE}`;
  }
}

/** Art is stored as a JSON array (index = moment). Older rows hold one cover file name. */
export function parseArt(raw: unknown): (string | null)[] {
  if (typeof raw !== "string" || !raw) return [];
  if (!raw.startsWith("[")) return [raw];
  try { return (JSON.parse(raw) as unknown[]).map((x) => (typeof x === "string" && x ? x : null)); } catch { return []; }
}

export const safeName = (n: unknown): n is string => typeof n === "string" && !!n && !n.includes("/") && !n.includes("\\") && !n.includes("..");

export type ArtFn = (prompt: string, fileName: string) => Promise<string | null>;

const defaultArt: ArtFn = async (prompt, fileName) => {
  const { generateMedia } = await import("../mediaGeneration/MediaGenerationService.js");
  await fs.mkdir(artDir(), { recursive: true });
  const out = await generateMedia({ prompt, modelId: ART_MODEL, aspectRatio: "16:9", fileName }, { jobDir: artDir() });
  return path.basename(out.localPath);
};

/**
 * Paint every card that has no picture yet (keep = existing files). Runs `limit` at a time and
 * reports each finished scene. Failures leave that card on the gradient; the story never waits on art.
 */
export async function paintScenes(
  week: string, moments: Moment[], f: WeekFacts, keep: (string | null)[],
  onPainted: (done: number, total: number) => void, make: ArtFn = defaultArt, limit = 3,
): Promise<(string | null)[]> {
  const out = moments.map((_, i) => (safeName(keep[i]) ? keep[i] : null));
  const todo = moments.map((_, i) => i).filter((i) => !out[i]);
  let done = 0, next = 0, warned = false;
  onPainted(0, todo.length);
  const worker = async () => {
    while (next < todo.length) {
      const i = todo[next++];
      try { out[i] = await make(scenePrompt(moments[i], f), `week-${week}-${i}-${moments[i].kind}`); }
      catch (err) { if (!warned) { warned = true; console.warn("[week-review] no art:", (err as Error).message.slice(0, 160)); } }
      onPainted(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, todo.length) }, worker));
  return out;
}
