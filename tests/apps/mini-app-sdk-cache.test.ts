/**
 * /__papr__ SDK files live at fixed URLs, so they must revalidate (never "immutable"): after a deploy
 * a visitor otherwise keeps the old SDK for a year. An unchanged SDK costs a 304.
 */
import { describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { registerPaprMiniAppSdkRoutes, SDK_CACHE_CONTROL } from "../../src/gateway/utils/registerPaprMiniAppSdkRoutes.js";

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
});
