import { promises as fs } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { useIsolatedPaprWorkspace } from "../../setup/isolatedWorkspace.js";
import { collectAppOpFiles } from "../../../src/gateway/services/syncV3/collectAppOpFiles.js";
import { applyAckedBlobOids, removeCachedPaths } from "../../../src/gateway/services/syncV3/OidCache.js";
import { computeBlobOidForContent } from "../../../src/gateway/services/syncV3/computeParentHash.js";
import { approveSyncDeletes } from "../../../src/gateway/services/syncV3/SyncManifest.js";
// Handler sizes from TruPointe ISR Academy's backend (Dec 2026): 22 actions, ~11MB.
const sizes: Record<string, number> = {"ping": 334, "intro-save": 455722, "admin": 456756, "load": 458638, "progress": 493346, "certify": 935995, "roleplay": 938865, "export": 455850, "content": 495856, "nbo": 457836, "usage": 456588, "ask": 458452, "srp": 956087, "supq": 459034, "devplan": 457000, "rplay": 460820, "scorecard": 461188, "rev": 454720, "run": 455128, "today": 455260, "livefocus": 456236, "desk": 456710};

const APP = "replay-app";
const name = (a: string, r: number) => (a === "ping" ? "ping.py" : `x_${a.replace(/-/g, "_")}__r${r}.py`);
async function writeVersion(dir: string, r: number) {
  const b = path.join(dir, "backend");
  await fs.rm(b, { recursive: true, force: true });
  await fs.mkdir(b, { recursive: true });
  const actions: Record<string, { handler: string; runtime: string }> = {};
  for (const [a, n] of Object.entries(sizes as Record<string, number>)) {
    const h = name(a, r);
    actions[a] = { handler: h, runtime: "python" };
    await fs.writeFile(path.join(b, h), `# r${r}\n` + "y".repeat(Math.max(0, n - 6)));
  }
  await fs.writeFile(path.join(b, "manifest.json"), JSON.stringify({ version: 1, actions }));
  await fs.writeFile(path.join(b, "bundle.json"), JSON.stringify({ version: 1, r }));
  await fs.writeFile(path.join(dir, ".papr-cloud-revision"), `rev${r}\n`);
  await fs.writeFile(path.join(dir, "index.html"), `<p>r${r}</p>`);
}
async function flush(paprHome: string, web: Map<string, string>, log: string[], label: string) {
  for (let round = 1; round <= 12; round += 1) {
    const r = await collectAppOpFiles(paprHome, APP);
    if (r.files.length === 0) break;
    const acked: Array<{ path: string; blobOid: string }> = [];
    const removed: string[] = [];
    for (const f of r.files) {
      if (f.content === null) { web.delete(f.path); removed.push(f.path); }
      else { web.set(f.path, f.content); acked.push({ path: f.path, blobOid: await computeBlobOidForContent(f.content) }); }
    }
    await applyAckedBlobOids(APP, acked);
    if (removed.length) await removeCachedPaths(APP, removed);
    const m = JSON.parse(web.get("backend/manifest.json") ?? '{"actions":{}}');
    const missing = Object.values(m.actions as Record<string, { handler: string }>).map((a) => `backend/${a.handler}`).filter((h) => !web.has(h));
    log.push(`${label} round ${round}: sent ${r.files.filter((f) => f.content !== null).length} + ${removed.length} deletes, ` +
      `manifest=${r.files.some((f) => f.path === "backend/manifest.json")}, revision=${r.files.some((f) => f.path === ".papr-cloud-revision")}, ` +
      `deferred=${r.deferred}, web manifest missing=${missing.length}, web revision=${web.get(".papr-cloud-revision")?.trim()}`);
    expect(missing, log.join("\n")).toEqual([]);
    if (r.deferred === 0) break;
  }
}

describe("large backend publish (TruPointe replay)", () => {
  const ws = useIsolatedPaprWorkspace("replay");
  it("the web copy never names a missing handler between flushes, and old handlers are removed with the switch", async () => {
    const dir = path.join(ws.paprHome, "apps", APP);
    const web = new Map<string, string>();
    const log: string[] = [];
    await writeVersion(dir, 67);
    await flush(ws.paprHome, web, log, "r67");
    await collectAppOpFiles(ws.paprHome, APP); // seeds the sync manifest (delete baseline)
    await writeVersion(dir, 68);
    await approveSyncDeletes(APP, await Promise.all(Object.keys(sizes).filter((a) => a !== "ping").map(async (a) => {
      const p = `backend/${name(a, 67)}`;
      return { path: p, oid: await computeBlobOidForContent(web.get(p)!) };
    })));
    await flush(ws.paprHome, web, log, "r68");
    expect(web.get(".papr-cloud-revision")).toBe("rev68\n");
    expect([...web.keys()].filter((k) => k.includes("__r67"))).toEqual([]);
  }, 60000);
});
