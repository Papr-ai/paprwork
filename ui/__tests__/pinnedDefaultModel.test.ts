import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readNewChatDefaultModel,
  readPinnedDefaultModel,
  writeNewChatDefaultModel,
  writePinnedDefaultModel,
} from "../utils/chatModelMemory";

describe("pinned default model for new chats", () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, String(v)),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
    });
  });

  it("follows the last pick when nothing is pinned", () => {
    writeNewChatDefaultModel("gpt-5-6-sol");
    expect(readPinnedDefaultModel()).toBeNull();
    expect(readNewChatDefaultModel()).toBe("gpt-5-6-sol");
  });

  it("a pinned model outranks the last pick", () => {
    writePinnedDefaultModel("claude-sonnet-5-5");
    writeNewChatDefaultModel("auto");
    expect(readNewChatDefaultModel()).toBe("claude-sonnet-5-5");
  });

  it("clearing the pin goes back to the last pick", () => {
    writePinnedDefaultModel("claude-sonnet-5-5");
    writeNewChatDefaultModel("gpt-5-6-luna");
    writePinnedDefaultModel(null);
    expect(readNewChatDefaultModel()).toBe("gpt-5-6-luna");
  });
});
