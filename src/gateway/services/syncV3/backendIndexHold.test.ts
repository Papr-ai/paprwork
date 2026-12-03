import { describe, expect, it } from "vitest";
import {
  backendIndexLast,
  holdBackendIndexIfIncomplete,
} from "./collectAppOpFiles.js";

const op = (path: string, content: string | null = "x") => ({ path, content, parentHash: "" });

describe("backend index ordering", () => {
  it("walks manifest.json and bundle.json after every handler", () => {
    const order = backendIndexLast(
      ["app.ts", "backend/bundle.json", "backend/manifest.json", "backend/x_usage__r68.py", "index.html"].map(
        (repoPath) => ({ repoPath }),
      ),
    ).map((c) => c.repoPath);
    expect(order.slice(-2)).toEqual(["backend/bundle.json", "backend/manifest.json"]);
    expect(order.indexOf("backend/x_usage__r68.py")).toBeLessThan(order.indexOf("backend/manifest.json"));
  });
});

describe("holdBackendIndexIfIncomplete", () => {
  it("keeps the index when nothing was held back", () => {
    const files = [op("backend/x_a__r2.py"), op("backend/manifest.json"), op("backend/bundle.json")];
    expect(holdBackendIndexIfIncomplete(files, [], 0)).toEqual([]);
    expect(files).toHaveLength(3);
  });

  it("holds the index when the batch budget deferred files", () => {
    const files = [op("backend/x_a__r2.py"), op("backend/manifest.json"), op("backend/bundle.json")];
    expect(holdBackendIndexIfIncomplete(files, [], 3)).toEqual(["backend/manifest.json", "backend/bundle.json"]);
    expect(files.map((f) => f.path)).toEqual(["backend/x_a__r2.py"]);
  });

  it("holds the index when a handler was refused as too large", () => {
    const files = [op("backend/manifest.json")];
    const held = holdBackendIndexIfIncomplete(files, [{ path: "backend/x_srp__r76.py" }], 0);
    expect(held).toEqual(["backend/manifest.json"]);
    expect(files).toEqual([]);
  });

  it("ignores refused files outside backend/", () => {
    const files = [op("backend/manifest.json")];
    expect(holdBackendIndexIfIncomplete(files, [{ path: "assets/video.mp4" }], 0)).toEqual([]);
    expect(files).toHaveLength(1);
  });

  it("never holds a delete of the index", () => {
    const files = [op("backend/manifest.json", null)];
    expect(holdBackendIndexIfIncomplete(files, [], 2)).toEqual([]);
    expect(files).toHaveLength(1);
  });
});
