import { describe, expect, it, vi, beforeEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";

const fetchMock = vi.fn();
vi.mock("./memoryRuntimeClient.js", () => ({ runtimeFetch: (...a: unknown[]) => fetchMock(...a) }));
vi.mock("../../utils/cloudApiClient.js", () => ({ getMemoryServerBaseUrl: () => "https://mem.test" }));

const { registerBuildRoutes, buildPageHtml } = await import("./cloudAppBuildPage.js");
const RID = "b".repeat(32);

/** GET a path on a fresh app; never follows redirects. */
async function get(path: string, token?: string) {
  const a = express();
  registerBuildRoutes(a, { getSessionToken: () => token, getExternalUserId: () => undefined, getSessionEmail: () => undefined });
  const srv = a.listen(0);
  try {
    const r = await globalThis.fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`, { redirect: "manual" });
    const text = await r.text();
    let body: any = null; try { body = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, headers: Object.fromEntries(r.headers), text, body };
  } finally { srv.close(); }
}
const reply = (status: number, body: unknown) => ({ status, ok: status < 400, json: async () => body });

describe("/build page", () => {
  beforeEach(() => fetchMock.mockReset());

  it("sends signed-out visitors to sign in and back", async () => {
    const r = await get(`/build/${RID}`);
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe(`/auth/login?returnTo=${encodeURIComponent(`/build/${RID}`)}`);
  });

  it("serves the page to signed-in visitors, never cached or indexed", async () => {
    const r = await get(`/build/${RID}`, "r:s");
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("private, no-store");
    expect(r.text).toContain('name="robots" content="noindex"');
  });

  it("reads the run from memory with the visitor's session", async () => {
    fetchMock.mockResolvedValue(reply(200, { runId: RID, status: "running", progress: { say: "Making the table." } }));
    const r = await get(`/build-api/${RID}`, "r:s");
    expect(r.status).toBe(200);
    expect(r.body.progress.say).toBe("Making the table.");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://mem.test/v1/cloud/agent-runs/${RID}`);
    expect(init.headers["X-Session-Token"]).toBe("r:s");
  });

  it("no access looks the same as no build", async () => {
    fetchMock.mockResolvedValue(reply(404, { detail: { code: "not_found" } }));
    expect((await get(`/build-api/${RID}`, "r:s")).status).toBe(404);
    expect((await get(`/build-api/not-a-run`, "r:s")).status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("needs a session for the API too", async () => {
    expect((await get(`/build-api/${RID}`)).status).toBe(401);
  });

  it("the texted link opens without sign-in and reads progress via the watch token", async () => {
    const T = "tok_" + "x".repeat(28);
    const page = await get(`/build/${RID}?t=${T}`);
    expect(page.status).toBe(200);
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    fetchMock.mockResolvedValue(reply(200, { runId: RID, status: "running", mine: false }));
    const r = await get(`/build-api/${RID}?t=${T}`);
    expect(r.status).toBe(200);
    expect(fetchMock.mock.calls[0][0]).toBe(`https://mem.test/v1/cloud/agent-runs/${RID}/watch?t=${T}`);
    expect((await get(`/build/${RID}?t=bad`)).status).toBe(302);
  });

  it("page has no inline data, only the shared view", () => {
    expect(buildPageHtml()).toContain("function renderBuild");
  });
});
