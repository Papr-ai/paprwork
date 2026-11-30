/**
 * /__papr__ SDK files live at fixed URLs, so they must revalidate (never "immutable"): after a deploy
 * a visitor otherwise keeps the old SDK for a year. An unchanged SDK costs a 304.
 */
import { describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { injectSdkImportMap, registerPaprMiniAppSdkRoutes, SDK_CACHE_CONTROL, sdkVersion, versionedSdkUrl } from "../../src/gateway/utils/registerPaprMiniAppSdkRoutes.js";

describe("mini-app SDK caching", () => {
  it("revalidates every load and answers 304 when unchanged", async () => {
    const app = express();
    registerPaprMiniAppSdkRoutes(app);
    const srv = app.listen(0);
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/__papr__/papr-notify.ts`;
    try {
      const first = await fetch(url);
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe(SDK_CACHE_CONTROL);
      expect(first.headers.get("cache-control")).not.toMatch(/immutable|max-age=[1-9]/);
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(await first.text()).toContain("actions/claim");
      const again = await fetch(url, { headers: { "If-None-Match": `W/${etag}` } });
      expect(again.status).toBe(304);
      const stale = await fetch(url, { headers: { "If-None-Match": '"old"' } });
      expect(stale.status).toBe(200);
    } finally {
      srv.close();
    }
  }, 60_000);

  it("a versioned URL serves the same file, so a stale immutable copy is never reused", async () => {
    const app = express();
    registerPaprMiniAppSdkRoutes(app);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      expect(versionedSdkUrl("/__papr__/papr-notify.ts")).toBe(`/__papr__/v/${sdkVersion()}/papr-notify.ts`);
      const plain = await (await fetch(`${base}/__papr__/papr-notify.ts`)).text();
      const v = await fetch(`${base}${versionedSdkUrl("/__papr__/papr-notify.ts")}`);
      expect(v.status).toBe(200);
      expect(await v.text()).toBe(plain);
      expect((await fetch(`${base}/__papr__/v/oldhash/papr-notify.ts`)).status).toBe(200);
    } finally {
      srv.close();
    }
  }, 60_000);

  it("the import map goes first in <head>, and never over the app's own", () => {
    const out = injectSdkImportMap('<html><head><meta charset="utf-8"><script type="module" src="dist/app.js"></script></head></html>');
    expect(out.indexOf("importmap")).toBeLessThan(out.indexOf("dist/app.js"));
    expect(out).toContain(`"/__papr__/":"/__papr__/v/${sdkVersion()}/"`);
    const own = '<head><script type="importmap">{"imports":{}}</script></head>';
    expect(injectSdkImportMap(own)).toBe(own);
  });
});
