// Replays real bash-tool command lines through the command-cost classifier against a learned-peaks table, and
// reports which ones the governor would gate. Used to check the Nov 29 refusals (issue #1160) on a real table.
//
//   npx tsx scripts/governor-replay.mts <resource-governor-peaks.json> <cases.json>
// cases file: blocks separated by a blank line; first line = light | heavy | not-heavy, rest = the command
// (see scripts/governor-replay-cases.txt). Lines starting with # outside a block are comments.
import * as fs from "fs";
import { estimateCommandCost, LearnedPeaks } from "../src/core/system/commandCost.js";

const [peaksFile, casesFile] = process.argv.slice(2) as [string, string];
const before = Object.keys(JSON.parse(fs.readFileSync(peaksFile, "utf8"))).length;
const table = new LearnedPeaks(null);
Object.assign(table.all, new LearnedPeaks(peaksFile).all);
const cases = fs.readFileSync(casesFile, "utf8").split(/\n\s*\n/)
  .map((b) => b.split("\n").filter((l) => !l.startsWith("# ")))
  .filter((ls) => ls.length >= 2)
  .map((ls) => [ls[0]!.trim(), ls.slice(1).join("\n")] as [string, string]);
let bad = 0;
for (const [want, cmd] of cases) {
  const c = estimateCommandCost(cmd, table.all);
  const ok = want === "not-heavy" ? c.cls !== "heavy" : c.cls === want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${want.padEnd(9)} ${c.cls.padEnd(6)} ${(c.signature || "-").padEnd(24)} ${cmd.slice(0, 80).replace(/\n/g, " ")}`);
}
console.log(`learned entries kept ${Object.keys(table.all).length} of ${before}; failures ${bad} of ${cases.length}`);
process.exit(bad ? 1 : 0);
