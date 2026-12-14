/** papr_api app files (Expand view): only safe, read-only app files reach the host, as the caller. */
import { describe, expect, it, vi } from "vitest";
import { assertAppFileAllowed, dispatchAppFile, TunnelError } from "./apiTunnel.js";
import { isPrivateAppPath } from "../appRuntime/privateAppPaths.js";

const caller = { userId: "u1", sessionToken: "s1" } as never;
const ref = { namespaceId: "ns1", slug: "gtm-gap-audit-report" };

describe("assertAppFileAllowed", () => {
  it.each(["content/findings.html", "./content/structure.json", "assets/rr-mark.svg", "content/c/a1.html", "roadmap.md", "styles.css", "metadata.json", "data-sources.json"])(
    "allows %s",
    (p) => expect(assertAppFileAllowed(p)).toBe(p.replace(/^\.\//, "")),
  );

  it.each([
    "requirements.json", "linked-databases.json", "papr-cloud-dependencies.json", "job.json",
    "backend/manifest.json", "BACKEND/x.json", "migrations/001.sql", "data/x.json", "data/app.db",
    "__papr__/papr-sdk.ts", "node_modules/x/package.json", "jobs/a/job.json", "code/run.py",
    ".env", ".git/config", "assets/.hidden.svg", "app.ts", "dist/app.js", "assets/logo.png", "x.sqlite",
  ])("blocks %s", (p) => expect(() => assertAppFileAllowed(p)).toThrow(TunnelError));

  it.each([
    "../other/secret.json", "content/../../x.json", "content/%2e%2e/x.json", "%2e%2e/x.json", "content%2fx.json",
    "content\\..\\x.json", "content//x.json", "content/./x.json", "content/x.json\u0000.svg", "",
    "a/b/c/d/e/f/g/h/i.json",
  ])("rejects traversal/odd path %j", (p) => expect(() => assertAppFileAllowed(p)).toThrow(TunnelError));
});

describe("isPrivateAppPath (apps.papr.ai uses the same list)", () => {
  it("blocks wiring files, server code and dotfiles", () => {
    for (const p of ["requirements.json", "linked-databases.json", "papr-cloud-dependencies.json", "backend/x.json", "migrations/1.sql", ".env", ".git/config"]) {
      expect(isPrivateAppPath(p)).toBe(true);
    }
  });
  it("keeps what apps load at runtime", () => {
    for (const p of ["index.html", "metadata.json", "data-sources.json", "content/requirements.json", "assets/logo.svg", "dist/app.js"]) {
      expect(isPrivateAppPath(p)).toBe(false);
    }
  });
});

describe("dispatchAppFile", () => {
  it("fetches the host's normal app-file route as the caller", async () => {
    const f = vi.fn(async () => new Response("<p>hi</p>", { status: 200, headers: { "content-type": "text/html" } }));
    const out = await dispatchAppFile(9, caller, { ...ref, path: "./content/findings.html" }, f as never);
    expect(out).toEqual({ status: 200, body: "<p>hi</p>", contentType: "text/html" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/ns1/gtm-gap-audit-report/content/findings.html");
    expect(init.headers).toMatchObject({ "x-session-token": "s1", "x-papr-external-user-id": "u1", "x-papr-via": "mcp" });
    expect(init.redirect).toBe("manual");
  });

  it("passes the host's access decision through (no access, no file)", async () => {
    const f = vi.fn(async () => new Response('{"error":"authentication_required"}', { status: 401 }));
    const out = await dispatchAppFile(9, caller, { ...ref, path: "content/x.html" }, f as never);
    expect(out.status).toBe(401);
    expect(out.body).not.toContain("authentication_required\"}x");
  });

  it("treats a login redirect as no access", async () => {
    const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: "/auth/login" } }));
    expect((await dispatchAppFile(9, caller, { ...ref, path: "content/x.html" }, f as never)).status).toBe(403);
  });

  it("never calls the host for blocked paths", async () => {
    const f = vi.fn();
    await expect(dispatchAppFile(9, caller, { ...ref, path: "requirements.json" }, f as never)).rejects.toThrow(TunnelError);
    await expect(dispatchAppFile(9, caller, { ...ref, path: "../x/y.html" }, f as never)).rejects.toThrow(TunnelError);
    await expect(dispatchAppFile(9, caller, { namespaceId: "../x", slug: "s", path: "a.html" }, f as never)).rejects.toThrow(TunnelError);
    expect(f).not.toHaveBeenCalled();
  });
});
