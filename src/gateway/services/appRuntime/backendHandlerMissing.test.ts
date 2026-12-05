import { beforeEach, describe, expect, it, vi } from "vitest";

const cached = vi.fn();
const origin = vi.fn();
vi.mock("./cloudAppHostCache.js", () => ({
  fetchCachedRuntimeRepoFile: (...a: unknown[]) => cached(...a),
  resolveAppCacheRevision: async () => "rev1",
}));
vi.mock("./memoryRuntimeClient.js", () => ({
  fetchRuntimeRepoFile: (...a: unknown[]) => origin(...a),
}));

const { loadBackendHandlerContent } = await import("./backendArtifactCache.js");
type Args = Parameters<typeof loadBackendHandlerContent>;
const auth = { namespaceId: "ns", slug: "app" } as unknown as Args[0];
const artifacts = () => ({ handlers: new Map<string, string>(), modules: new Map() }) as unknown as Args[2];

describe("loadBackendHandlerContent", () => {
  beforeEach(() => {
    cached.mockReset();
    origin.mockReset();
  });

  it("returns 404 only when the memory server confirms the file is missing", async () => {
    cached.mockResolvedValue(null);
    origin.mockResolvedValue(null);
    await expect(loadBackendHandlerContent(auth, "backend/x_usage__r68.py", artifacts())).rejects.toMatchObject({
      status: 404,
    });
  });

  it("serves the file when only the GitHub read missed it", async () => {
    cached.mockResolvedValue(null);
    origin.mockResolvedValue({ content: "print(1)", contentType: "text/x-python" });
    await expect(loadBackendHandlerContent(auth, "backend/x.py", artifacts())).resolves.toBe("print(1)");
  });

  it("keeps fetch failures as server errors, not 404", async () => {
    cached.mockRejectedValue(new Error("Runtime repo-file failed (503)"));
    const err = (await loadBackendHandlerContent(auth, "backend/x.py", artifacts()).catch((e: unknown) => e)) as { status?: number };
    expect(err.status).toBeUndefined();
    cached.mockResolvedValue(null);
    origin.mockRejectedValue(new Error("Runtime repo-file failed (502)"));
    const err2 = (await loadBackendHandlerContent(auth, "backend/x.py", artifacts()).catch((e: unknown) => e)) as { status?: number };
    expect(err2.status).toBeUndefined();
  });

  it("asks for strict reads so a failed reload refetch isn't a miss", async () => {
    cached.mockResolvedValue({ content: "ok", contentType: "text/plain" });
    await loadBackendHandlerContent(auth, "backend/x.py", artifacts(), { bypassFresh: true });
    expect(cached.mock.calls[0]?.[2]).toEqual({ bypassFresh: true, strict: true });
  });
});
