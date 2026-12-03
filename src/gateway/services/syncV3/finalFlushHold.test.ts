import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { backendRequiredPaths, finalFlushLast, holdFinalFlushIfIncomplete } from "./collectAppOpFiles.js";

const op = (p: string, content: string | null = "x") => ({ path: p, content, parentHash: "" });
const req = (p: string) => p === "backend/x_srp__r76.py" || p.startsWith("backend/lib/");

describe("finalFlushLast", () => {
  it("puts the revision marker and backend index after every other file", () => {
    const order = finalFlushLast(
      [".papr-cloud-revision", "app.ts", "backend/bundle.json", "backend/manifest.json", "backend/x_usage__r68.py"].map(
        (repoPath) => ({ repoPath }),
      ),
    ).map((c) => c.repoPath);
    expect(order.slice(0, 2)).toEqual(["app.ts", "backend/x_usage__r68.py"]);
    expect(new Set(order.slice(2))).toEqual(new Set([".papr-cloud-revision", "backend/bundle.json", "backend/manifest.json"]));
  });
});

describe("holdFinalFlushIfIncomplete", () => {
  const full = () => [op("backend/x_a__r2.py"), op(".papr-cloud-revision"), op("backend/manifest.json"), op("backend/bundle.json")];

  it("sends everything when the publish is complete", () => {
    const files = full();
    expect(holdFinalFlushIfIncomplete(files, [], 0, req).reason).toBeNull();
    expect(files).toHaveLength(4);
  });

  it("holds index and revision marker while files are deferred", () => {
    const files = full();
    const h = holdFinalFlushIfIncomplete(files, [], 3, req);
    expect(h.reason).toBe("deferred");
    expect(new Set(h.held)).toEqual(new Set([".papr-cloud-revision", "backend/manifest.json", "backend/bundle.json"]));
    expect(files.map((f) => f.path)).toEqual(["backend/x_a__r2.py"]);
  });

  it("blocks only the backend index when a handler it names is refused", () => {
    const files = full();
    const h = holdFinalFlushIfIncomplete(files, [{ path: "backend/x_srp__r76.py" }], 0, req);
    expect(h.reason).toBe("blocked");
    expect(h.blockers).toEqual(["backend/x_srp__r76.py"]);
    expect(files.map((f) => f.path)).toEqual(["backend/x_a__r2.py", ".papr-cloud-revision"]);
  });

  it("ignores refused files the backend doesn't use", () => {
    const files = full();
    expect(holdFinalFlushIfIncomplete(files, [{ path: "backend/data/big.csv" }, { path: "assets/v.mp4" }], 0, req).reason).toBeNull();
    expect(files).toHaveLength(4);
  });

  it("never holds a delete", () => {
    const files = [op("backend/manifest.json", null)];
    expect(holdFinalFlushIfIncomplete(files, [], 2, req).held).toEqual([]);
    expect(files).toHaveLength(1);
  });
});

describe("backendRequiredPaths", () => {
  it("reads handlers from the local manifest, plus backend/lib", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "req-"));
    await fs.mkdir(path.join(dir, "backend"));
    await fs.writeFile(path.join(dir, "backend/manifest.json"), JSON.stringify({ actions: { srp: { handler: "x_srp__r76.py" } } }));
    const isReq = await backendRequiredPaths(dir);
    expect([isReq("backend/x_srp__r76.py"), isReq("backend/lib/a.py"), isReq("backend/data/big.csv")]).toEqual([true, true, false]);
    expect((await backendRequiredPaths(path.join(dir, "nope")))("backend/x.py")).toBe(false);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
