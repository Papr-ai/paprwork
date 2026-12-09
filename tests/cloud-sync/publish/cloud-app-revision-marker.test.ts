import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseAppCloudRevisionContent,
} from "../../../src/gateway/services/cloudSync/cloudAppRevisionMarker.js";

describe("cloudAppRevisionMarker", () => {
  let appDir = "";

  afterEach(() => {
    if (appDir) {
      rmSync(appDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      appDir = "";
    }
  });

  it("parseAppCloudRevisionContent normalizes to lowercase", () => {
    expect(parseAppCloudRevisionContent("ABC123\n")).toBe("abc123");
    expect(parseAppCloudRevisionContent("")).toBe("0");
  });
});
