import { describe, expect, it } from "vitest";
import { versionAssetUrls } from "./cloudAppDiscoverPage.js";

describe("versionAssetUrls: bundle URLs change with every build", () => {
  const hash = (dir: string, file: string) => (file === "missing.js" ? null : `${dir === "focus-web" ? "f" : "s"}${file.length}`.padEnd(12, "0"));
  it("stamps chat, settings, shell and focus bundles with their content hash", () => {
    const html = `<link rel="stylesheet" href="/settings/_/shell.css"><link rel="stylesheet" href="/chat/_/chat.css"><script type="module" src="/chat/_/chat.js"></script><script src="/focus/_/focus.js"></script>`;
    const out = versionAssetUrls(html, hash);
    expect(out).toContain('href="/settings/_/shell.css?v=s90000000000"');
    expect(out).toContain('href="/chat/_/chat.css?v=s80000000000"');
    expect(out).toContain('src="/chat/_/chat.js?v=s70000000000"');
    expect(out).toContain('src="/focus/_/focus.js?v=f80000000000"');
  });
  it("leaves other URLs and missing bundles alone", () => {
    const html = `<img src="/images/a.png"><script src="/chat/_/missing.js"></script><a href="/chat">Chat</a>`;
    expect(versionAssetUrls(html, hash)).toBe(html);
  });
});
