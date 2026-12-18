/**
 * apps.papr.ai Settings › Team and Billing. Same answers the desktop IPC handlers give
 * (src/electron/ipc/paprLogin.ts team handlers, paprBilling.ts), built from the visitor's
 * session and their selected workspace in Parse instead of the desktop's saved profile.
 *
 * Stripe pages come back as { url } for the browser to open (desktop opens them itself).
 * The workspace is the one this browser works in (cloudAppWorkspace.ts): its own choice when it
 * switched, else the account's selected one.
 */
import { parseFetch } from "../../../core/parse/parseTransport.js";
import { getConfiguredParseGraphqlUrl } from "../../../core/utils/paprPlatformUrl.js";
import { memoryBaseUrl, type BillingContext } from "../../../core/billing/billingContext.js";
import { ensureDeveloperStripeSubscription } from "../../../core/billing/billingSubscription.js";
import {
  buildPlanSummary,
  getPlanSummaryCached,
  invalidatePlanSummaryCache,
  setSubscriptionMeteredBilling,
} from "../../../core/billing/planSummary.js";
import { createCreditsCheckoutUrl, createCustomerPortalUrl } from "../../../core/billing/billingCheckout.js";
import { isCreditPlanId, isSelfServeExpertBuild } from "../../../core/types/paprCreditPlans.js";
import { countSeatHolders, fetchWorkspaceMembers } from "../../../core/utils/paprWorkspaceTeam.js";
import { updateWorkspaceMemberRole } from "../../../core/utils/paprWorkspaceMemberRole.js";
import { sendWorkspaceInvite } from "../../../core/utils/paprWorkspaceInvites.js";
import {
  decideMemberRequest,
  fetchBuilders,
  requestMember,
  setBuilder,
  setMemberCap,
  setMemberPolicy,
} from "../../../core/utils/paprCreditSeats.js";
import { listWebWorkspaces, type WebWorkspaces } from "./cloudAppWorkspace.js";

type Row = Record<string, unknown>;
export interface TeamBillingCaller { token: string; userId?: string }

const PARSE_APP_ID = process.env.PARSE_APP_ID ?? "671e705a-f735-4ec0-8474-15899a475440";

/**
 * Parse GraphQL with the visitor's session (same transport the desktop uses). Follows the host's
 * PARSE_SERVER_URL: apps-dev signs people in on dev Parse, and production Parse rejects those
 * sessions (HTTP 400, "Invalid session token").
 */
export function parseGraphQLFor(token: string) {
  return async (query: string, variables: Row): Promise<Row> => {
    const res = await parseFetch(getConfiguredParseGraphqlUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Parse-Application-Id": PARSE_APP_ID, "X-Parse-Session-Token": token },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Parse GraphQL error: ${res.status}`);
    const json = (await res.json()) as { data?: Row; errors?: unknown[] };
    if (json.errors) throw new Error(`GraphQL errors: ${JSON.stringify(json.errors).slice(0, 300)}`);
    return json.data ?? {};
  };
}

const ORG_NAMESPACES = `
  query OrgNamespaces($orgId: ID!) {
    namespaces(where: { organization: { have: { objectId: { equalTo: $orgId } } } }, order: createdAt_DESC) {
      edges { node { objectId name environment_type } }
    }
  }`;

const SELECTED_WORKSPACE = `
  query SelectedWorkspace($userId: ID!) {
    user(id: $userId) {
      isSelectedWorkspaceFollower {
        workspace { objectId workspace_name organization { objectId name default_namespace { objectId } } }
      }
    }
  }`;

export interface SelectedWorkspace {
  workspaceId: string; workspaceName: string; organizationId: string; organizationName: string; defaultNamespaceId?: string;
}

/** The account's selected workspace in Parse (what the desktop and the dashboard use). */
async function accountWorkspace(c: TeamBillingCaller, gql: ReturnType<typeof parseGraphQLFor>): Promise<SelectedWorkspace> {
  if (!c.userId) throw new Error("Sign in to Papr first.");
  const data = (await gql(SELECTED_WORKSPACE, { userId: c.userId })) as {
    user?: { isSelectedWorkspaceFollower?: { workspace?: { objectId?: string; workspace_name?: string;
      organization?: { objectId?: string; name?: string; default_namespace?: { objectId?: string } } } } };
  };
  const ws = data.user?.isSelectedWorkspaceFollower?.workspace;
  if (!ws?.objectId || !ws.organization?.objectId) throw new Error("No workspace found for your Papr account.");
  return {
    workspaceId: ws.objectId,
    workspaceName: ws.workspace_name || "Workspace",
    organizationId: ws.organization.objectId,
    organizationName: ws.organization.name || "Organization",
    defaultNamespaceId: ws.organization.default_namespace?.objectId,
  };
}

/** Memory's list for this browser, or null when memory doesn't have it yet (never throws). */
async function webList(c: TeamBillingCaller): Promise<WebWorkspaces | null> {
  try { return await listWebWorkspaces(c.token); } catch { return null; }
}

/** The workspace this browser works in: its own switch if it made one, else the account's selection. */
export async function selectedWorkspace(c: TeamBillingCaller, gql = parseGraphQLFor(c.token), list?: WebWorkspaces | null): Promise<SelectedWorkspace> {
  const web = list === undefined ? await webList(c) : list;
  const a = web?.active;
  if (a) {
    return { workspaceId: a.workspaceId, workspaceName: a.name, organizationId: a.organizationId,
      organizationName: a.name, defaultNamespaceId: a.namespaceId };
  }
  return accountWorkspace(c, gql);
}

async function billingContext(c: TeamBillingCaller): Promise<BillingContext> {
  const gql = parseGraphQLFor(c.token);
  const ws = await selectedWorkspace(c, gql);
  return { sessionToken: c.token, userId: c.userId!, workspaceId: ws.workspaceId, organizationId: ws.organizationId, runGraphQL: gql, source: "apps" };
}

const fail = (e: unknown, fallback: string) => ({ success: false, error: e instanceof Error ? e.message : fallback });

/** One handler per desktop electronAPI.papr method the Team and Billing tabs call. */
export const TEAM_BILLING: Record<string, (c: TeamBillingCaller, p: Row) => Promise<Row>> = {
  "team:list-organizations": async (c) => {
    const web = await webList(c);
    if (web?.active && web.workspaces.length) {
      return {
        success: true,
        activeOrganizationId: web.active.workspaceId,
        organizations: web.workspaces.map((w) => ({ id: w.workspaceId, name: w.name, organizationId: w.organizationId,
          organizationName: w.name, workspaceName: w.name, defaultNamespaceId: w.namespaceId })),
      };
    }
    const ws = await selectedWorkspace(c, undefined, null);
    return {
      success: true,
      activeOrganizationId: ws.workspaceId,
      organizations: [{ id: ws.workspaceId, name: ws.organizationName, organizationId: ws.organizationId,
        organizationName: ws.organizationName, workspaceName: ws.workspaceName }],
    };
  },
  "team:list-namespaces": async (c) => {
    const web = await webList(c);
    if (web?.active) {
      const a = web.active;
      return {
        success: true,
        activeOrganizationId: a.workspaceId,
        activeNamespaceId: a.namespaceId,
        groups: [{ workspaceId: a.workspaceId, organizationId: a.organizationId, organizationName: a.name, namespaces: web.namespaces }],
      };
    }
    const gql = parseGraphQLFor(c.token);
    const ws = await selectedWorkspace(c, gql, null);
    const data = (await gql(ORG_NAMESPACES, { orgId: ws.organizationId })) as {
      namespaces?: { edges?: Array<{ node: { objectId: string; name: string; environment_type?: string } }> };
    };
    const namespaces = (data.namespaces?.edges ?? []).map((e) => ({ id: e.node.objectId, name: e.node.name, environmentType: e.node.environment_type }));
    return {
      success: true,
      activeOrganizationId: ws.workspaceId,
      activeNamespaceId: ws.defaultNamespaceId ?? namespaces[0]?.id,
      groups: [{ workspaceId: ws.workspaceId, organizationId: ws.organizationId, organizationName: ws.organizationName, namespaces }],
    };
  },
  "team:list-members": async (c) => {
    const ws = await selectedWorkspace(c);
    const members = await fetchWorkspaceMembers(c.token, ws.workspaceId);
    const currentUserRole = members.find((m) => m.user.objectId === c.userId)?.user.role ?? "member";
    return { success: true, workspaceId: ws.workspaceId, workspaceName: ws.workspaceName, currentUserId: c.userId, currentUserRole, members };
  },
  "team:invite": async (c, p) => {
    const ws = await selectedWorkspace(c);
    const r = await sendWorkspaceInvite({ sessionToken: c.token, workspaceId: ws.workspaceId, email: String(p.email ?? "") });
    if (r.alreadyMember) return { success: false, error: `${r.email} is already on your team` };
    if (r.alreadyPending) return { success: false, error: `${r.email} already has a pending invite` };
    return { success: true, email: r.email, inviteLink: r.inviteLink };
  },
  "team:update-role": async (c, p) => {
    const ws = await selectedWorkspace(c);
    await updateWorkspaceMemberRole({ sessionToken: c.token, workspaceId: ws.workspaceId, userId: String(p.userId ?? ""),
      currentRole: String(p.currentRole ?? ""), newRole: p.newRole as "owner" | "admin" | "member" });
    return { success: true };
  },
  "billing:plan-summary": async (c, p) => {
    const ctx = await billingContext(c);
    if (p.force) invalidatePlanSummaryCache(ctx);
    return { success: true, summary: await getPlanSummaryCached(ctx, { force: p.force === true }) };
  },
  "billing:portal-url": async (c, p) => {
    const ctx = await billingContext(c);
    const summary = await getPlanSummaryCached(ctx);
    if (!summary.canManageBilling) throw new Error("Only the workspace owner can manage billing.");
    const customer = (typeof p.stripeCustomerId === "string" && p.stripeCustomerId) || summary.stripeCustomerId;
    if (!customer) throw new Error("No billing account found. Upgrade your plan first.");
    const base = await createCustomerPortalUrl(customer, "apps");
    return { success: true, url: typeof p.section === "string" ? `${base}#${p.section}` : base };
  },
  "billing:credits-checkout-url": async (c, p) => {
    if (!isCreditPlanId(p.plan)) throw new Error("Unknown plan.");
    const ctx = await billingContext(c);
    if (!(await buildPlanSummary(ctx)).canManageBilling) throw new Error("Only the workspace owner can change plans.");
    const seats = p.track === "individual" ? 1 : countSeatHolders(await fetchWorkspaceMembers(c.token, ctx.workspaceId));
    const url = await createCreditsCheckoutUrl(c.token, "apps", { workspaceId: ctx.workspaceId, organizationId: ctx.organizationId, kind: "plan", plan: p.plan, seats });
    invalidatePlanSummaryCache(ctx);
    return { success: true, url };
  },
  "billing:expert-build-checkout-url": async (c, p) => {
    if (!isSelfServeExpertBuild(p.size)) throw new Error("Unknown build size.");
    const ctx = await billingContext(c);
    const url = await createCreditsCheckoutUrl(c.token, "apps", { workspaceId: ctx.workspaceId, organizationId: ctx.organizationId,
      kind: "expert_build", size: p.size, notes: typeof p.notes === "string" ? p.notes.slice(0, 450) : undefined });
    return { success: true, url };
  },
  "billing:builder-seats": async (c) => ({ success: true, view: await fetchBuilders(memoryBaseUrl(), c.token) }),
  "billing:set-builder": async (c, p) => {
    if (typeof p.builder !== "boolean") throw new Error("builder must be true or false");
    const result = await setBuilder(memoryBaseUrl(), c.token, String(p.userId ?? ""), p.builder, undefined,
      typeof p.plan === "string" ? p.plan : undefined);
    invalidatePlanSummaryCache();
    return { success: true, result };
  },
  "billing:request-member": async (c, p) => ({ success: true, result: await requestMember(memoryBaseUrl(), c.token, p.kind as never) }),
  "billing:decide-member-request": async (c, p) => {
    const result = await decideMemberRequest(memoryBaseUrl(), c.token, p as never);
    invalidatePlanSummaryCache();
    return { success: true, result };
  },
  "billing:set-member-policy": async (c, p) => ({ success: true, result: await setMemberPolicy(memoryBaseUrl(), c.token, p.policy as never) }),
  "billing:set-member-cap": async (c, p) => ({ success: true, result: await setMemberCap(memoryBaseUrl(), c.token, Number(p.capCredits)) }),
  "billing:subscribe-developer": async (c) => {
    const ctx = await billingContext(c);
    const summary = await buildPlanSummary(ctx);
    if (!summary.canManageBilling) throw new Error("Only the workspace owner can subscribe to a plan.");
    if (!summary.stripeCustomerId) throw new Error("No billing account found for this workspace.");
    const r = await ensureDeveloperStripeSubscription({ sessionToken: c.token, workspaceId: ctx.workspaceId, organizationId: ctx.organizationId });
    if (!r) throw new Error("Could not activate the Builder plan.");
    invalidatePlanSummaryCache(ctx);
    return { success: true, created: r.created, alreadyActive: r.alreadyActive, summary: await buildPlanSummary(ctx) };
  },
  "billing:set-metered": async (c, p) => {
    const r = await setSubscriptionMeteredBilling(await billingContext(c), p.enabled === true);
    return { success: true, enabled: r.enabled };
  },
};

/** Desktop IPC shape: never throws, failures come back as { success: false, error }. */
export async function runTeamBilling(c: TeamBillingCaller, type: string, p: Row): Promise<Row | null> {
  const fn = TEAM_BILLING[type];
  if (!fn) return null;
  try {
    return await fn(c, p);
  } catch (e) {
    return fail(e, "Something went wrong. Try again.");
  }
}
