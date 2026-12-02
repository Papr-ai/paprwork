/**
 * update_brand: the one way the agent changes a brand (replaces hand-editing brand.json / BRAND.md).
 *  - scope "app": writes $PAPR_HOME/apps/{appId}/brand.json right away (only that app changes).
 *  - scope "workspace": stages the change and shows a confirm card (before/after, Apply / Undo).
 *    Nothing reaches the team until the user clicks Apply. Non-admins get the admins to ask instead.
 * suggest_brand_change: the nightly steward's only brand write. It leaves a suggestion an admin
 * reviews in Settings › Brand; it never changes the brand.
 */
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

const css = z.string().max(200);
const changesSchema = z.object({
  name: z.string().max(120).optional(),
  colors: z.object({ primary: css, accent: css, highlight: css, background: css, text: css }).partial().optional(),
  fonts: z.object({ heading: css, body: css }).partial().optional(),
  logo: z.object({ light: z.string().max(2000), dark: z.string().max(2000) }).partial().optional(),
  voice: z.string().max(600).optional(),
  style: z.enum(["glass", "flat", "editorial"]).optional(),
}).describe("Only the fields to change. \"\" clears a field. Colors are hex like #0F766E; fonts are CSS font stacks.");

const ADMIN_ROLES = new Set(["owner", "admin", "moderator", "expert"]);

async function workspaceAdmins(): Promise<Array<{ name: string; email: string }>> {
  try {
    const { listNamespaceUsersForAgent } = await import("../../gateway/services/namespaceUsersService.js");
    const { getPaprUserId } = await import("../../gateway/utils/paprUserId.js");
    const me = getPaprUserId();
    return (await listNamespaceUsersForAgent()).members
      .filter((m) => ADMIN_ROLES.has((m.role || "").toLowerCase()) && m.externalUserId !== me)
      .map((m) => ({ name: m.displayName || m.email, email: m.email }));
  } catch {
    return [];
  }
}

export const updateBrandTool = createTool({
  id: "update_brand",
  description:
    "Change a brand: colors, fonts, logo, voice or style (glass/flat/editorial). Use this instead of editing brand.json or BRAND.md. " +
    "Before calling, ask the user once whether the change is for THIS APP or the WHOLE WORKSPACE unless they already said. " +
    "scope \"app\" changes only that app, right away. scope \"workspace\" shows the user a confirm card with before/after; " +
    "nothing changes for the team until they click Apply, so say \"Apply it on the card below\" and do not claim it is done. " +
    "If the user is not a workspace admin the result lists the admins: offer to ask one with mention_person.",
  inputSchema: z.object({
    scope: z.enum(["workspace", "app"]),
    appId: z.string().optional().describe("Required for scope app"),
    changes: changesSchema,
    reason: z.string().min(1).max(300).describe("One sentence the user will read: why, in their words (\"Match the new pitch deck\")."),
  }),
  execute: async (args) => {
    const svc = await import("../../gateway/services/brandChanges.js");
    const problem = svc.validateBrandChange(args.changes);
    if (problem) return { success: false, error: problem };

    if (args.scope === "app") {
      if (!args.appId || !/^[\w-]{1,80}$/.test(args.appId)) return { success: false, error: "scope app needs a valid appId." };
      const { getBrandService } = await import("../../gateway/services/BrandService.js");
      const { promises: fs } = await import("fs");
      const path = await import("path");
      const brandSvc = getBrandService();
      const file = brandSvc.getAppBrandJsonPath(args.appId);
      if (!(await fs.stat(path.dirname(file)).catch(() => null))) return { success: false, error: `No app ${args.appId}.` };
      const before = (await brandSvc.loadAppBrand(args.appId)) ?? {};
      const after = svc.applyBrandChange(before, args.changes);
      await fs.writeFile(file, `${JSON.stringify(after, null, 2)}\n`, "utf8");
      return { success: true, data: { type: "brand_app_change", appId: args.appId, diff: svc.diffBrand(before, after),
        note: "Saved to this app only. Reload the app to see it." } };
    }

    const sync = await import("../../gateway/services/brandCloudSync.js");
    const result = await sync.syncWorkspaceBrand().catch(() => ({ canEdit: false, action: "offline" as const }));
    const state = await sync.readBrandSyncState();
    const canEdit = result.canEdit || state.canEdit === true;
    const before = (await sync.readLocalBrand()) ?? {};
    const after = svc.applyBrandChange(before, args.changes);
    const diff = svc.diffBrand(before, after);
    if (!diff.length) return { success: false, error: "The workspace brand already has these values." };
    if (!canEdit) {
      return { success: true, data: { type: "brand_needs_admin", diff, reason: args.reason, admins: await workspaceAdmins(),
        note: "Only workspace admins can change the brand. Offer to ask an admin (mention_person) with this change." } };
    }
    const { getCurrentChatId } = await import("./context.js");
    const staged = await svc.stageBrandChange({ changes: args.changes, reason: args.reason, chatId: getCurrentChatId() ?? undefined });
    return { success: true, data: { type: "brand_change", changeId: staged.id, reason: args.reason, diff,
      note: "Not applied yet. The user applies it on the card; it then reaches the team within a few minutes." } };
  },
});

export const suggestBrandChangeTool = createTool({
  id: "suggest_brand_change",
  description:
    "Sleep cycle only: leave a workspace brand suggestion for an admin to review in Settings › Brand. Never changes the brand. " +
    "Use when several apps drift from the brand the same way (the same override or new font). " +
    "Give the evidence (app names and what they use). Repeats of a suggestion the user dismissed are ignored.",
  inputSchema: z.object({
    changes: changesSchema,
    reason: z.string().min(1).max(300),
    evidence: z.array(z.string().max(200)).min(1).max(8).describe("e.g. \"Sales Deck Studio: --accent #0F766E\""),
  }),
  execute: async (args) => {
    const svc = await import("../../gateway/services/brandChanges.js");
    const problem = svc.validateBrandChange(args.changes);
    if (problem) return { success: false, error: problem };
    const { suggestion, added } = await svc.addBrandSuggestion(args);
    if (added) {
      const { trackFeature } = await import("../../gateway/services/featureTelemetry.js");
      trackFeature("paprwork_brand_change", { action: "suggestion_added", source: "steward", fields: Object.keys(args.changes ?? {}).length });
    }
    return { success: true, data: { suggestionId: suggestion.id, added, status: suggestion.status } };
  },
});

export const brandTools = [updateBrandTool, suggestBrandChangeTool];
