import { describe, it, expect, vi } from "vitest";

describe("customKeysStore.getKeyValue", () => {
  it("reads through the preload's customKeys.get (there is no getValue)", async () => {
    const get = vi.fn(async () => "sk-live");
    (globalThis as any).window = { electronAPI: { customKeys: { get } }, addEventListener: () => undefined };
    const { useCustomKeysStore } = await import("../stores/customKeysStore");
    expect(await useCustomKeysStore.getState().getKeyValue("k1")).toBe("sk-live");
    expect(get).toHaveBeenCalledWith("k1");
  });
});
