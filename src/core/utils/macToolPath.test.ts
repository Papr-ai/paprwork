import { afterEach, describe, expect, it } from "vitest";
import { preferHomebrewPath, withHomebrewPath } from "./macToolPath.js";

const all = () => true;
const brewOnly = (d: string) => d === "/opt/homebrew/bin" || d === "/opt/homebrew/sbin";

describe("preferHomebrewPath", () => {
  it("adds Homebrew before the system dirs for the packaged app's launchd PATH", () => {
    expect(preferHomebrewPath("/usr/bin:/bin:/usr/sbin:/sbin", brewOnly)).toBe(
      "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
  });

  it("puts keg-only curl ahead of /usr/bin/curl", () => {
    const out = preferHomebrewPath("/usr/bin:/bin", all).split(":");
    expect(out.indexOf("/opt/homebrew/opt/curl/bin")).toBeLessThan(out.indexOf("/usr/bin"));
  });

  it("keeps a job venv and nvm node first", () => {
    const p = "/job/.venv/bin:/nvm/v24/bin:/usr/bin:/bin";
    expect(preferHomebrewPath(p, brewOnly)).toBe(
      "/job/.venv/bin:/nvm/v24/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin",
    );
  });

  it("moves Homebrew ahead when it was listed after /usr/bin, without duplicates", () => {
    expect(preferHomebrewPath("/usr/bin:/opt/homebrew/bin:/bin", brewOnly)).toBe(
      "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin",
    );
  });

  it("is a no-op when Homebrew isn't installed", () => {
    expect(preferHomebrewPath("/usr/bin:/bin", () => false)).toBe("/usr/bin:/bin");
  });
});

describe("withHomebrewPath", () => {
  afterEach(() => {
    delete process.env.PAPR_NO_HOMEBREW_PATH;
  });

  it("only changes PATH on macOS", () => {
    const env = { PATH: "/usr/bin:/bin", HOME: "/h" };
    expect(withHomebrewPath(env, "linux", all)).toBe(env);
    expect(withHomebrewPath(env, "darwin", brewOnly)).toEqual({
      PATH: "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin",
      HOME: "/h",
    });
  });

  it("can be switched off with PAPR_NO_HOMEBREW_PATH=1", () => {
    process.env.PAPR_NO_HOMEBREW_PATH = "1";
    const env = { PATH: "/usr/bin:/bin" };
    expect(withHomebrewPath(env, "darwin", all)).toBe(env);
  });
});
