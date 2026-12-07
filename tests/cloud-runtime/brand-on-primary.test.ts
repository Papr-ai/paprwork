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

import { brandColorReadableOn } from "../../src/gateway/services/BrandService.js";

describe("brandColorReadableOn", () => {
  it("keeps brand colors that already read well on white", () => {
    expect(brandColorReadableOn("#0161E0", "#ffffff")).toBe("#0161e0");
  });
  it("darkens light brand colors for links on a white card", () => {
    const c = brandColorReadableOn("#FACC15", "#ffffff")!;
    expect(c).not.toBe("#facc15");
    expect(parseInt(c.slice(1, 3), 16)).toBeLessThan(0xfa);
  });
  it("lightens dark brand colors for links on a dark card", () => {
    expect(brandColorReadableOn("#0161E0", "#1c1c1e")).not.toBe("#0161e0");
    expect(brandColorReadableOn("#FACC15", "#1c1c1e")).toBe("#facc15");
  });
  it("ignores non-hex values", () => {
    expect(brandColorReadableOn("teal", "#ffffff")).toBeNull();
  });
});
