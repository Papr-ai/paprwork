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

  it("a finished run with no app shows Pen's answer, never \"Your app is ready\"", () => {
    const html = buildPageHtml();
    expect(html).toContain("bvAnswer(run.message, more)");
    expect(html).toContain("made ? '<p class=\"pc-flag\">");
    expect(html).toContain("Its answer is in the chat where you asked.");
    expect(html).toContain('get("k") === "ask"');
  });

  it("answers Pen from the page with the link token, and hands back the next run to watch", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { runId: "c".repeat(32), chatId: "claude-1", status: "running", watchUrl: "https://x/build/c?t=tok2", message: "secret" }));
    const a = express();
    registerBuildRoutes(a, { getSessionToken: () => undefined, getExternalUserId: () => undefined, getSessionEmail: () => undefined });
    const srv = a.listen(0);
    try {
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const post = (q: string, body: unknown) => globalThis.fetch(`${base}/build-api/${RID}/answer${q}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post("", { answer: "Yes" })).status).toBe(401);
      const tok = "A".repeat(24);
      const r = await post(`?t=${tok}`, { answer: "Let me check first" });
      expect(r.status).toBe(200);
      const body = (await r.json()) as Record<string, unknown>;
      expect(body.runId).toBe("c".repeat(32));
      expect(body.message).toBeUndefined();
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`https://mem.test/v1/cloud/agent-runs/${RID}/answer`);
      expect(JSON.parse(init.body)).toEqual({ answer: "Let me check first", t: tok });
      fetchMock.mockResolvedValueOnce(reply(409, {}));
      expect((await post(`?t=${tok}`, { answer: "again" })).status).toBe(409);
    } finally { srv.close(); }
  });
});
