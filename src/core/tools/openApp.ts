/**
 * open_app_beside_chat: show a mini-app to the user on the right of the current chat (split view).
 *
 * The gateway only checks the app is on this machine and returns its id + title. The desktop UI
 * opens it when the tool result arrives (ui/hooks/useAgent.ts auto-open, same path create_app and
 * edits use): it reuses an existing app tab and does nothing if the app is already beside this chat.
 */
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

const openAppBesideChatSchema = z.object({
  appId: z.string().min(1).describe("App id from list_apps"),
});

export const openAppBesideChatTool = createTool({
  id: "open_app_beside_chat",
  description:
    "Show an installed mini-app to the user on the right of this chat (split view). " +
    "Not installed? install_cloud_app first. webview_launch_app is a hidden test preview.",
  inputSchema: openAppBesideChatSchema,
  execute: async (input) => {
    const args =
      (input as { context?: z.infer<typeof openAppBesideChatSchema> }).context ?? input;
    const { getAppService } = await import("../../gateway/services/AppService.js");
    const app = await getAppService().getApp(args.appId);
    if (!app) {
      return {
        success: false,
        error: `App not found on this machine: ${args.appId}`,
        hint:
          "Call list_apps for the id. If the app is in Team or Community Apps, install it with " +
          "install_cloud_app first, then open it with the returned appId.",
      };
    }
    return {
      success: true,
      data: { appId: app.id, title: app.title, placement: "beside_chat" },
      hint: "The app is open on the right of this chat. Do not also launch a preview.",
    };
  },
});

export const openAppTools = [openAppBesideChatTool];
