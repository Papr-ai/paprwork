/**
 * apps.papr.ai Settings › Team and Billing: each desktop call has a web answer built from the
 * visitor's session and their selected Parse workspace, and Stripe pages come back as a URL.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const parseFetch = vi.hoisted(() => vi.fn());
const members = vi.hoisted(() => vi.fn());
const invite = vi.hoisted(() => vi.fn());
const planSummary = vi.hoisted(() => vi.fn());
const portal = vi.hoisted(() => vi.fn());
const creditsCheckout = vi.hoisted(() => vi.fn());

const webList = vi.hoisted(() => vi.fn());

vi.mock("../../../core/parse/parseTransport.js", () => ({ parseFetch }));
// Memory's per-browser workspace route: absent unless a test sets it (account selection is used).
vi.mock("./cloudAppWorkspace.js", () => ({ listWebWorkspaces: webList }));
vi.mock("../../../core/utils/paprWorkspaceTeam.js", () => ({
  fetchWorkspaceMembers: members,
  countSeatHolders: (m: Array<{ user: { isBuilder?: boolean } }>) => Math.max(m.filter((x) => x.user.isBuilder).length, 1),
}));
vi.mock("../../../core/utils/paprWorkspaceInvites.js", () => ({ sendWorkspaceInvite: invite }));
vi.mock("../../../core/billing/planSummary.js", () => ({
  buildPlanSummary: planSummary,
  getPlanSummaryCached: planSummary,
  invalidatePlanSummaryCache: vi.fn(),
  setSubscriptionMeteredBilling: vi.fn(),
}));
vi.mock("../../../core/billing/billingCheckout.js", () => ({
  createCustomerPortalUrl: portal,
  createCreditsCheckoutUrl: creditsCheckout,
}));

import { runTeamBilling, selectedWorkspace } from "./cloudAppTeamBilling.js";

const caller = { token: "r:tok", userId: "u1" };
const ws = { objectId: "ws1", workspace_name: "Papr", organization: { objectId: "org1", name: "Papr Inc" } };
const parseAnswers = (workspace: unknown) =>
  parseFetch.mockResolvedValue({ ok: true, json: async () => ({ data: { user: { isSelectedWorkspaceFollower: { workspace } } } }) });

afterEach(() => { vi.clearAllMocks(); webList.mockResolvedValue(null); });
webList.mockResolvedValue(null);

describe("selected workspace", () => {
  it("comes from Parse with the visitor's session", async () => {
    parseAnswers(ws);
    expect(await selectedWorkspace(caller)).toEqual({ workspaceId: "ws1", workspaceName: "Papr", organizationId: "org1", organizationName: "Papr Inc" });
    const [, init] = parseFetch.mock.calls[0];
    expect(init.headers["X-Parse-Session-Token"]).toBe("r:tok");
    expect(JSON.parse(init.body).variables).toEqual({ userId: "u1" });
  });

  it("no workspace reads as a plain error, not a crash", async () => {
    parseAnswers(null);
    expect(await runTeamBilling(caller, "team:list-members", {})).toEqual({ success: false, error: "No workspace found for your Papr account." });
  });
});

describe("team", () => {
  it("after a switch on the web, lists every workspace and uses this browser's choice", async () => {
    webList.mockResolvedValue({
      workspaces: [
        { workspaceId: "ws1", organizationId: "org1", namespaceId: "ns1", name: "Papr", accountDefault: true, active: false },
        { workspaceId: "ws2", organizationId: "org2", namespaceId: "ns3", name: "Acme", accountDefault: false, active: true },
      ],
      active: { workspaceId: "ws2", organizationId: "org2", namespaceId: "ns3", name: "Acme", accountDefault: false, active: true },
      namespaces: [{ id: "ns2", name: "Main" }, { id: "ns3", name: "Sales" }],
    });
    const orgs = await runTeamBilling(caller, "team:list-organizations", {});
    expect(orgs).toMatchObject({ success: true, activeOrganizationId: "ws2" });
    expect((orgs?.organizations as Array<{ id: string }>).map((o) => o.id)).toEqual(["ws1", "ws2"]);
    expect(await runTeamBilling(caller, "team:list-namespaces", {})).toMatchObject({ activeNamespaceId: "ns3",
      groups: [{ workspaceId: "ws2", organizationId: "org2", namespaces: [{ id: "ns2" }, { id: "ns3" }] }] });
    members.mockResolvedValue([]);
    await runTeamBilling(caller, "team:list-members", {});
    expect(members).toHaveBeenCalledWith("r:tok", "ws2");
    expect(parseFetch).not.toHaveBeenCalled();
  });


  it("lists members of the selected workspace with your role", async () => {
    parseAnswers(ws);
    members.mockResolvedValue([{ objectId: "f1", user: { objectId: "u1", role: "admin" } }]);
    const r = await runTeamBilling(caller, "team:list-members", {});
    expect(members).toHaveBeenCalledWith("r:tok", "ws1");
    expect(r).toMatchObject({ success: true, workspaceId: "ws1", currentUserId: "u1", currentUserRole: "admin" });
  });

  it("an invite to someone already on the team says so", async () => {
    parseAnswers(ws);
    invite.mockResolvedValue({ email: "a@b.c", inviteLink: "", alreadyMember: true });
    expect(await runTeamBilling(caller, "team:invite", { email: "a@b.c" })).toEqual({ success: false, error: "a@b.c is already on your team" });
  });
});

describe("billing", () => {
  it("portal: owners get a Stripe URL that returns to apps.papr.ai", async () => {
    parseAnswers(ws);
    planSummary.mockResolvedValue({ canManageBilling: true, stripeCustomerId: "cus_1" });
    portal.mockResolvedValue("https://stripe.test/p");
    expect(await runTeamBilling(caller, "billing:portal-url", { section: "invoices" })).toEqual({ success: true, url: "https://stripe.test/p#invoices" });
    expect(portal).toHaveBeenCalledWith("cus_1", "apps");
  });

  it("portal: non-owners are told who can", async () => {
    parseAnswers(ws);
    planSummary.mockResolvedValue({ canManageBilling: false });
    expect(await runTeamBilling(caller, "billing:portal-url", {})).toEqual({ success: false, error: "Only the workspace owner can manage billing." });
    expect(portal).not.toHaveBeenCalled();
  });

  it("credits checkout: one seat per builder, for the selected workspace", async () => {
    parseAnswers(ws);
    planSummary.mockResolvedValue({ canManageBilling: true });
    members.mockResolvedValue([{ user: { isBuilder: true } }, { user: { isBuilder: true } }, { user: {} }]);
    creditsCheckout.mockResolvedValue("https://stripe.test/c");
    expect(await runTeamBilling(caller, "billing:credits-checkout-url", { plan: "cloud_plus" })).toEqual({ success: true, url: "https://stripe.test/c" });
    expect(creditsCheckout).toHaveBeenCalledWith("r:tok", "apps", { workspaceId: "ws1", organizationId: "org1", kind: "plan", plan: "cloud_plus", seats: 2 });
  });

  it("unknown plan is refused before anything is called", async () => {
    expect(await runTeamBilling(caller, "billing:credits-checkout-url", { plan: "free-forever" })).toEqual({ success: false, error: "Unknown plan." });
    expect(parseFetch).not.toHaveBeenCalled();
  });

  it("messages that aren't team or billing fall through", async () => {
    expect(await runTeamBilling(caller, "account:phone-get", {})).toBeNull();
  });
});
