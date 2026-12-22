/**
 * window.electronAPI for apps.papr.ai Settings: the methods the Profile, Brand, Team and Billing
 * screens call, answered by /settings-api with the visitor's session. Sign-in and sign-out are the
 * site's own (/auth/*). Stripe pages open in this tab (the desktop opens them in the browser).
 * Anything not wired yet answers { success: false } with a plain reason instead of throwing.
 */
import { gateway } from "./webGateway";
import { switchWebWorkspace } from "./webWorkspaceSwitch";

const DESKTOP = "Open Papr Work on your computer for this.";
const notYet = async () => ({ success: false, error: DESKTOP });
const noop = () => {};

async function rpc<T>(type: string, payload?: unknown): Promise<T> {
  return (await gateway.send(type, payload)).data as T;
}
/** Team/Billing calls already answer { success, ... }; transport errors become the same shape. */
type Answer = { success: boolean; error?: string; url?: string; [k: string]: unknown };
const call = (type: string) => (payload?: unknown): Promise<Answer> =>
  rpc<Answer>(type, payload ?? {}).catch((e: Error) => ({ success: false, error: e.message }));
/** Ask for a Stripe URL, then go there. */
const go = (type: string) => async (payload?: unknown) => {
  const r = await call(type)(payload);
  if (r.success && typeof r.url === "string") window.location.assign(r.url);
  return r;
};

type Profile = { userId: string; email: string; displayName?: string; profileImage?: string; authenticatedAt: string };
let me: Promise<{ success: boolean; profile?: Profile; error?: string }> | null = null;
const getProfile = (force = false) => {
  if (!me || force) me = rpc<{ success: boolean; profile?: Profile }>("profile:get").catch((e: Error) => ({ success: false, error: e.message }));
  return me;
};

const papr = new Proxy({
  checkLoginStatus: async () => {
    const p = await getProfile();
    return { success: true, isLoggedIn: p.success, email: p.profile?.email ?? null };
  },
  getProfile: () => getProfile(),
  refreshProfile: () => getProfile(true),
  syncProfile: (input: { name?: string; email?: string; imageUrl?: string }) =>
    rpc<{ success: boolean; profileImageUrl?: string; syncedImageUrl?: string }>("profile:sync", input)
      .then((r) => { me = null; return r; })
      .catch((e: Error) => ({ success: false, error: e.message })),
  startLogin: async () => { window.location.href = `/auth/login?returnTo=${encodeURIComponent("/settings")}`; return { success: true }; },
  logout: async () => { window.location.href = "/auth/logout?returnTo=%2F"; return { success: true }; },

  // Team: this browser's workspace. Switching moves only this browser (not the desktop) and reloads.
  listOrganizations: call("team:list-organizations"),
  switchOrganization: (workspaceId: string, _name?: string, opts?: { preferredNamespaceId?: string }) =>
    switchWebWorkspace({ workspaceId, ...(opts?.preferredNamespaceId ? { namespaceId: opts.preferredNamespaceId } : {}) }),
  switchNamespace: (namespaceId: string, _name?: string, organizationId?: string) =>
    switchWebWorkspace({ namespaceId, ...(organizationId ? { organizationId } : {}) }),
  listAllNamespaces: call("team:list-namespaces"),
  listWorkspaceMembers: call("team:list-members"),
  inviteWorkspaceMember: (email: string) => call("team:invite")({ email }),
  updateWorkspaceMemberRole: call("team:update-role"),

  // Billing
  getPlanSummary: call("billing:plan-summary"),
  openBillingPortal: (input?: string | { section?: string; stripeCustomerId?: string }) =>
    go("billing:portal-url")(typeof input === "string" ? { section: input } : input ?? {}),
  startCreditsCheckout: go("billing:credits-checkout-url"),
  startExpertBuildCheckout: go("billing:expert-build-checkout-url"),
  getBuilderSeats: call("billing:builder-seats"),
  setBuilder: call("billing:set-builder"),
  requestMember: call("billing:request-member"),
  decideMemberRequest: call("billing:decide-member-request"),
  setMemberPolicy: call("billing:set-member-policy"),
  setMemberCap: call("billing:set-member-cap"),
  subscribeDeveloperPlan: call("billing:subscribe-developer"),
  setMeteredBilling: (enabled: boolean) => call("billing:set-metered")({ enabled }),
} as Record<string, unknown>, {
  // onLoginSuccess / removeXListener and friends: nothing to listen to on the web.
  get: (t, k: string) => (k in t ? t[k] : /^(on|remove)[A-Z]/.test(k) ? noop : notYet),
});

export function installWebElectronApi(): void {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    papr,
    // API keys live only in the cloud vault here (no Keychain in a browser). Values go in, never
    // come back out: get() is null, so a key is replaced rather than revealed.
    customKeys: {
      list: () => rpc("vault:list"),
      getVaultContext: () => rpc("vault:context"),
      add: (input: unknown) => rpc("vault:add", input),
      update: (id: string, updates: Record<string, unknown>) => rpc("vault:update", { name: id, ...updates }),
      // Removal runs through the sync-key call the sheet makes first (it knows who the key was shared with).
      delete: async () => ({ success: true }),
      get: async () => null,
      // No copy on this device: a teammate's key can't be "removed from this Mac" here.
      cloudOnly: true,
    },
    // Contact links (Expert Build, Enterprise) open in a new tab.
    system: {
      invoke: async (channel: string, url: unknown) => {
        if (channel === "shell.openExternal" && typeof url === "string") window.open(url, "_blank", "noopener");
        return { success: channel === "shell.openExternal" };
      },
    },
  };
}
