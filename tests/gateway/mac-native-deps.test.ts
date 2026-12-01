/**
 * Replaces packaged-native-arch.test.ts (which grepped release.yml text).
 * Checks the arch swap itself: each Mac build keeps only its own native
 * binaries, so an x64 .app never ships arm64 libsql/turso and vice versa.
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs build script, no types
import { MAC_NATIVE_PACKAGES, MAC_STRIP_PATHS, ALL_MAC_NATIVE_PACKAGES, scopedPackageName, stripWrongArchPaths } from "../../scripts/prepare-mac-native-deps.mjs";

type Spec = { install: string[]; remove: string[] };
const specs = MAC_NATIVE_PACKAGES as Record<"arm64" | "x64", Spec>;
const names = (list: string[]) => list.map((s) => scopedPackageName(s) as string);
const other = { arm64: "x64", x64: "arm64" } as const;

describe("prepare-mac-native-deps arch swap", () => {
  it("parses scoped specifiers with and without a version", () => {
    expect(scopedPackageName("@libsql/darwin-arm64@0.4.7")).toBe("@libsql/darwin-arm64");
    expect(scopedPackageName("@libsql/darwin-x64")).toBe("@libsql/darwin-x64");
  });

  for (const arch of ["arm64", "x64"] as const) {
    it(`${arch}: installs only darwin-${arch} packages, pinned to a version`, () => {
      for (const spec of specs[arch].install) {
        expect(spec).toMatch(new RegExp(`darwin-${arch}@\\d`));
      }
    });

    it(`${arch}: removes every native package the ${other[arch]} build installs`, () => {
      const removed = new Set(specs[arch].remove);
      for (const name of names(specs[other[arch]].install)) {
        expect(removed.has(name), name).toBe(true);
      }
    });

    it(`${arch}: never installs and removes the same package`, () => {
      const removed = new Set(specs[arch].remove);
      expect(names(specs[arch].install).filter((n) => removed.has(n))).toEqual([]);
    });
  }

  it("both arches pin the same version of each shared native package", () => {
    const version = (s: string) => s.slice(s.lastIndexOf("@") + 1);
    const base = (s: string) => scopedPackageName(s).replace(/darwin-(arm64|x64)/, "darwin-*");
    const x64 = new Map(specs.x64.install.map((s) => [base(s), version(s)]));
    for (const s of specs.arm64.install) {
      if (x64.has(base(s))) expect(version(s), base(s)).toBe(x64.get(base(s)));
    }
  });

  it("the strip list covers every package either arch touches", () => {
    const all = new Set(ALL_MAC_NATIVE_PACKAGES as string[]);
    for (const arch of ["arm64", "x64"] as const) {
      for (const n of [...names(specs[arch].install), ...specs[arch].remove]) expect(all.has(n), n).toBe(true);
    }
  });
  // v2.7.12 Intel build failed verify-packaged-native-arch: onnxruntime-node ships one .node per platform in a single
  // package (no darwin/x64 at all), so the arm64 binary rode into the Intel app. Intel uses cloud search instead.
  describe("wrong-arch binaries inside multi-platform packages", () => {
    const ORT_ARM64 = "onnxruntime-node/bin/napi-v6/darwin/arm64";
    const strip = MAC_STRIP_PATHS as Record<"arm64" | "x64", string[]>;

    it("x64 strips onnxruntime-node's darwin/arm64 binary; arm64 keeps it", () => {
      expect(strip.x64).toContain(ORT_ARM64);
      expect(strip.arm64).not.toContain(ORT_ARM64);
    });

    it("x64 removes the arm64 binary but leaves other platforms' binaries alone", () => {
      const nm = mkdtempSync(join(tmpdir(), "mac-native-deps-"));
      try {
        for (const dir of [ORT_ARM64, "onnxruntime-node/bin/napi-v6/linux/x64", "onnxruntime-node/bin/napi-v6/win32/x64"]) {
          mkdirSync(join(nm, dir), { recursive: true });
          writeFileSync(join(nm, dir, "onnxruntime_binding.node"), "");
        }
        expect(stripWrongArchPaths("x64", nm)).toEqual([ORT_ARM64]);
        expect(existsSync(join(nm, ORT_ARM64))).toBe(false);
        expect(existsSync(join(nm, "onnxruntime-node/bin/napi-v6/linux/x64"))).toBe(true);
        expect(existsSync(join(nm, "onnxruntime-node/bin/napi-v6/win32/x64"))).toBe(true);
        expect(stripWrongArchPaths("x64", nm)).toEqual([]); // idempotent
      } finally {
        rmSync(nm, { recursive: true, force: true });
      }
    });

    it("arm64 strips nothing", () => {
      const nm = mkdtempSync(join(tmpdir(), "mac-native-deps-"));
      try {
        mkdirSync(join(nm, ORT_ARM64), { recursive: true });
        expect(stripWrongArchPaths("arm64", nm)).toEqual([]);
        expect(existsSync(join(nm, ORT_ARM64))).toBe(true);
      } finally {
        rmSync(nm, { recursive: true, force: true });
      }
    });
  });
});
