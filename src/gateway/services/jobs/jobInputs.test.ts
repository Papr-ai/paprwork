import { describe, expect, it } from "vitest";
import { normalizeJobInputs } from "./jobInputs.js";

describe("normalizeJobInputs", () => {
  it("trims, dedupes and keeps only set fields", () => {
    expect(
      normalizeJobInputs([
        { name: " COMPANY ", description: " Company domain ", example: "acme.com" },
        { name: "COMPANY", description: "dupe" },
        { name: "TONE", required: false, description: "  " },
        { name: "LIMIT", required: true },
      ]),
    ).toEqual([
      { name: "COMPANY", description: "Company domain", example: "acme.com" },
      { name: "TONE", required: false },
      { name: "LIMIT" },
    ]);
  });

  it("empty means no declared inputs", () => {
    expect(normalizeJobInputs([])).toBeUndefined();
    expect(normalizeJobInputs(undefined)).toBeUndefined();
  });

  it("rejects names that can't be env vars", () => {
    expect(() => normalizeJobInputs([{ name: "company domain" }])).toThrow(/not a valid env var name/);
    expect(() => normalizeJobInputs([{ name: "1ST" }])).toThrow();
  });
});
