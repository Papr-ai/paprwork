import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gateway/services/appRuntime/memoryRuntimeClient.js", () => ({
  fetchRuntimeRepoFile: vi.fn(async () => null),
  fetchRuntimeRepoCredentials: vi.fn(async () => ({
    githubOrg: "papr-work",
    repoName: "app-1",
    repoPath: ".",
    token: "ghs_test",
    expiresAt: "2099-01-01T00:00:00.000Z",
    defaultBranch: "main",
  })),
}));

import {
  fetchCachedRuntimeRepoFile,
  invalidateRepoCacheForPublishedApp,
  lookupCachedSlugForApp,
  pinPublishedAppCommit,
  resetCloudAppHostCachesForTests,
  resolveAppContentRevision,
  resolveAppFileVersions,
  validateCachedAccess,
} from "../../src/gateway/services/appRuntime/cloudAppHostCache.js";
import { appendStaticAssetCacheBusters } from "../../src/gateway/utils/miniAppBuild.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const auth = { namespaceId: "ns", slug: "app" };

/** blob sha -> content; trees per commit. */
type Tree = Record<string, string>;
function stub(trees: Record<string, Tree | "fail">, head: () => string) {
  const raw: string[] = [];
  const treeCalls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const m = url.match(/\/git\/trees\/([0-9a-f]+)/);
      if (m) {
        treeCalls.push(m[1]!);
        const t = trees[m[1]!];
        if (!t) return new Response("{}", { status: 404 });
        if (t === "fail") return new Response("boom", { status: 500 });
        return Response.json({
          truncated: false,
          tree: Object.entries(t).map(([path, sha]) => ({ path, type: "blob", sha })),
        });
      }
      if (url.startsWith("https://api.github.com/")) return new Response(head(), { status: 200 });
      raw.push(url);
      const ref = url.split("/")[5];
      const path = url.split("/").slice(6).join("/");
      return new Response(`${path}@${ref}`, { status: 200, headers: { "content-type": "text/plain" } });
    }),
  );
  return { raw, treeCalls };
}

const blob = (c: string) => c.repeat(40).slice(0, 40);
const base: Tree = {
  "index.html": blob("1"),
  "style.css": blob("2"),
  "app.js": blob("3"),
  "jobs/sync/main.py": blob("4"),
  "databases/x/migrations/0001_init.sql": blob("5"),
};

beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => {
  resetCloudAppHostCachesForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function publish(sha: string) {
  invalidateRepoCacheForPublishedApp("ns", "app");
  pinPublishedAppCommit("ns", "app", sha);
}

describe("host reads the commit's file list (stale CSS fix)", () => {
  it("CSS-only publish moves the revision and only the CSS ?v=", async () => {
    stub({ [SHA_A]: base, [SHA_B]: { ...base, "style.css": blob("9") } }, () => SHA_A);
    const revA = await resolveAppContentRevision(auth);
    const vA = (await resolveAppFileVersions(auth))!;
    await publish(SHA_B);
    const revB = await resolveAppContentRevision(auth);
    const vB = (await resolveAppFileVersions(auth))!;
    expect(revA).toBeTruthy();
    expect(revB).not.toBe(revA);
    expect(vB("style.css")).not.toBe(vA("style.css"));
    expect(vB("app.js")).toBe(vA("app.js"));
    const html = '<link href="style.css"><script src="./app.js"></script>';
    expect(appendStaticAssetCacheBusters(html, "r", vB)).toContain(`style.css?v=${"9".repeat(12)}`);
    expect(appendStaticAssetCacheBusters(html, "r", vB)).toContain(`./app.js?v=${"3".repeat(12)}`);
  });

  it("jobs-only and database-only publishes keep the revision", async () => {
    const jobsOnly = { ...base, "jobs/sync/main.py": blob("8") };
    const dbOnly = { ...jobsOnly, "databases/x/migrations/0002_more.sql": blob("7") };
    const C = "c".repeat(40);
    stub({ [SHA_A]: base, [SHA_B]: jobsOnly, [C]: dbOnly }, () => SHA_A);
    const revA = await resolveAppContentRevision(auth);
    await publish(SHA_B);
    expect(await resolveAppContentRevision(auth)).toBe(revA);
    await publish(C);
    expect(await resolveAppContentRevision(auth)).toBe(revA);
  });

  it("unchanged files are not downloaded again after a publish", async () => {
    const { raw } = stub({ [SHA_A]: base, [SHA_B]: { ...base, "style.css": blob("9") } }, () => SHA_A);
    expect(await fetchCachedRuntimeRepoFile(auth, "app.js")).toMatchObject({ content: `app.js@${SHA_A}` });
    await publish(SHA_B);
    // Same blob: served from the content cache, no new GitHub read.
    expect(await fetchCachedRuntimeRepoFile(auth, "app.js")).toMatchObject({ content: `app.js@${SHA_A}` });
    expect((await fetchCachedRuntimeRepoFile(auth, "style.css"))?.content).toBe(`style.css@${SHA_B}`);
    expect(raw.filter((u) => u.endsWith("/app.js"))).toHaveLength(1);
  });

  it("one file-list call per commit", async () => {
    const { treeCalls } = stub({ [SHA_A]: base }, () => SHA_A);
    for (const p of ["index.html", "style.css", "app.js"]) await fetchCachedRuntimeRepoFile(auth, p);
    await resolveAppContentRevision(auth);
    expect(treeCalls).toEqual([SHA_A]);
  });

  it("a path missing from the commit is a miss, not an old copy", async () => {
    const { raw } = stub({ [SHA_A]: base }, () => SHA_A);
    expect(await fetchCachedRuntimeRepoFile(auth, "gone.css")).toBeNull();
    expect(raw).toHaveLength(0);
  });

  it("falls back to today's by-path reads when the file list fails", async () => {
    const { raw } = stub({ [SHA_A]: "fail" }, () => SHA_A);
    expect((await fetchCachedRuntimeRepoFile(auth, "style.css"))?.content).toBe(`style.css@${SHA_A}`);
    expect(await resolveAppContentRevision(auth)).toBeNull();
    expect(await resolveAppFileVersions(auth)).toBeNull();
    // Same as before this change: the file plus the revision-marker reads.
    expect(raw.filter((u) => u.endsWith("/style.css"))).toHaveLength(1);
  });

  it("ignores a file list that doesn't contain the app (wrong prefix)", async () => {
    stub({ [SHA_A]: { "other/index.html": blob("1") } }, () => SHA_A);
    expect((await fetchCachedRuntimeRepoFile(auth, "style.css"))?.content).toBe(`style.css@${SHA_A}`);
    expect(await resolveAppContentRevision(auth)).toBeNull();
  });

  it("learns appId -> slug from access checks (no memory lookup on notify)", async () => {
    const resolver = {
      validateAccess: vi.fn(async () => ({
        orgId: "o", namespaceId: "ns", userId: "u", appId: "app-123",
        mode: "public", canRead: true, canWrite: false,
      })),
    };
    expect(lookupCachedSlugForApp("ns", "app-123")).toBeNull();
    await validateCachedAccess(resolver as never, { namespaceId: "ns", slug: "app" } as never);
    expect(lookupCachedSlugForApp("ns", "app-123")).toBe("app");
    expect(lookupCachedSlugForApp("other", "app-123")).toBeNull();
  });
});

describe("appendStaticAssetCacheBusters", () => {
  it("uses the app revision for files the list doesn't know", () => {
    const html = '<link href="theme.css"><img src="logo.svg">';
    const out = appendStaticAssetCacheBusters(html, "rev1", (p) => (p === "theme.css" ? "abc" : undefined));
    expect(out).toContain("theme.css?v=abc");
    expect(out).toContain("logo.svg?v=rev1");
  });
});
