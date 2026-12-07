import { describe, expect, it } from "vitest";
import { readableTextOn } from "../../src/gateway/services/BrandService.js";

describe("readableTextOn", () => {
  it("keeps white text on dark/saturated brand colors", () => {
    for (const c of ["#0161E0", "#0F766E", "#7C3AED", "#DC2626", "#000"]) expect(readableTextOn(c)).toBe("#ffffff");
  });
  it("switches to dark text on light brand colors", () => {
    for (const c of ["#FACC15", "#FFEB3B", "#A7F3D0", "#0CCDFF", "#fff"]) expect(readableTextOn(c)).toBe("#1d1d1f");
  });
  it("ignores non-hex values", () => {
    expect(readableTextOn("rebeccapurple")).toBeNull();
    expect(readableTextOn("var(--x)")).toBeNull();
  });
});
