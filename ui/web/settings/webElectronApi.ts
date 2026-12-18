/**
 * window.electronAPI for apps.papr.ai Settings: the parts the Profile and Brand screens call,
 * answered from the account on the server. Sign-in and sign-out are the site's own (/auth/*).
 * Anything not wired yet answers { success: false } with a plain reason instead of throwing.
 */
import { gateway } from "./webGateway";

const DESKTOP = "Open Papr Work on your computer for this.";
const notYet = async () => ({ success: false, error: DESKTOP });
const noop = () => {};

async function rpc<T>(type: string, payload?: unknown): Promise<T> {
  return (await gateway.send(type, payload)).data as T;
}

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
} as Record<string, unknown>, {
  // onLoginSuccess / removeXListener and friends: nothing to listen to on the web.
  get: (t, k: string) => (k in t ? t[k] : /^(on|remove)[A-Z]/.test(k) ? noop : notYet),
});

export function installWebElectronApi(): void {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    papr,
    // Keys move to the vault in the Connectors PR; until then the Profile chips read "Connect".
    customKeys: { list: async () => [], getVaultContext: async () => ({ organizationId: null, isLocalVault: false }) },
  };
}
