import { beforeEach, describe, expect, it } from "vitest";
import {
  readNewChatDefaultModel,
  readPinnedDefaultModel,
  writeNewChatDefaultModel,
  writePinnedDefaultModel,
} from "../utils/chatModelMemory";

describe("pinned default model for new chats", () => {
  beforeEach(() => localStorage.clear());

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
