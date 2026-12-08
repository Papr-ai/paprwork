import { describe, expect, it } from "vitest";
import type { Tab } from "../../types/tabs";
import { mergedAppIdIn, pairedChatTabIdIn } from "../../utils/appChatPairing";

const t = (id: string, type: string, entityId: string, parentTabId: string | null, childTabIds: string[]) =>
  ({ id, type, entityId, parentTabId, childTabIds, title: id, displayMode: "standalone" }) as unknown as Tab;

describe("appChatPairing", () => {
  const appParent = [t("app-a", "app", "a", null, ["chat-1"]), t("chat-1", "chat", "1", "app-a", [])];
  const chatParent = [t("chat-2", "chat", "2", null, ["app-a"]), t("app-a", "app", "a", "chat-2", [])];

  it("finds the chat beside an app, whichever side is the parent", () => {
    expect(pairedChatTabIdIn(appParent, "app-a")).toBe("chat-1");
    expect(pairedChatTabIdIn(chatParent, "app-a")).toBe("chat-2");
    expect(pairedChatTabIdIn([t("app-a", "app", "a", null, [])], "app-a")).toBeNull();
  });

  it("finds the app beside a chat", () => {
    expect(mergedAppIdIn(appParent, "chat-1")).toBe("a");
    expect(mergedAppIdIn(chatParent, "chat-2")).toBe("a");
    expect(mergedAppIdIn([t("chat-3", "chat", "3", null, [])], "chat-3")).toBeNull();
  });
});
