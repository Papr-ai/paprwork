/**
 * Account tools: who am I, what have I used, add credits, change plan.
 *
 * All calls go to memory's /v1/credits/* as the signed-in caller (X-Session-Token), so memory's
 * own checks apply: owner/admin for money moves, the caller's org only. Nothing here charges a
 * card: top-ups return a Stripe Checkout link the user opens and pays in their own browser.
 * Plan changes need an existing subscription; without one the user is sent to the billing page.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { McpCaller } from "./auth.js";
import { SESSION_LOST, withSessionRetry } from "./sessionRetry.js";

export const BILLING_URL = "https://dashboard.papr.ai/billing";
export const PLANS = ["cloud", "cloud_plus", "cloud_max"] as const;

export class AccountError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
  }
}

export interface AccountApi {
  usage(period?: string): Promise<Record<string, unknown>>;
  topup(amountUsd: number): Promise<{ url: string; usd: number }>;
  changePlan(plan: string): Promise<Record<string, unknown>>;
}

function detailOf(body: unknown): string | undefined {
  const d = (body as { detail?: unknown } | null)?.detail;
  if (typeof d === "string") return d;
  if (d && typeof d === "object" && typeof (d as { message?: unknown }).message === "string") return (d as { message: string }).message;
  return undefined;
}

/** memory's credits API as this caller. */
export function memoryAccountApi(memoryBaseUrl: string, caller: McpCaller, fetchImpl: typeof fetch = fetch): AccountApi {
  const base = `${memoryBaseUrl.replace(/\/$/, "")}/v1/credits`;
  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
    let res: Response;
    try {
      res = await withSessionRetry(caller, (session) =>
        fetchImpl(`${base}${path}`, {
          method,
          headers: { accept: "application/json", "content-type": "application/json", "X-Session-Token": session },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(15_000),
        }),
      );
    } catch {
      throw new AccountError("Papr is unreachable right now. Try again in a moment.");
    }
    const parsed = await res.json().catch(() => null);
    if (res.status === 403) throw new AccountError("Only a workspace owner or admin can do that.", 403);
    if (res.status === 401) throw new AccountError(SESSION_LOST, 401);
    if (!res.ok) throw new AccountError(detailOf(parsed) ?? `Papr returned HTTP ${res.status}.`, res.status);
    return parsed;
  };
  return {
    usage: async (period) => (await call("GET", `/usage${period ? `?period=${encodeURIComponent(period)}` : ""}`)) as Record<string, unknown>,
    topup: async (amountUsd) =>
      (await call("POST", "/topup", { amountUsd, successUrl: `${BILLING_URL}?topup=done`, cancelUrl: BILLING_URL })) as { url: string; usd: number },
    changePlan: async (plan) => (await call("POST", "/plan", { plan })) as Record<string, unknown>,
  };
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ isError: true, ...text(e instanceof Error ? e.message : "Something went wrong.") });

/** One line a person can read: "12.3 of 100 credits used in 2026-11 (cloud plan), about $4.10." */
export function usageLine(u: Record<string, unknown>): string {
  const a = u.allowance as { plan?: string; grant?: number; used?: number; state?: string } | null | undefined;
  const used = typeof a?.used === "number" ? a.used : Number(u.credits ?? 0);
  const of = typeof a?.grant === "number" ? ` of ${a.grant}` : "";
  const plan = a?.plan ? ` (${a.plan} plan)` : "";
  const state = a?.state && a.state !== "ok" ? ` Status: ${a.state}.` : "";
  return `${used}${of} credits used in ${u.period ?? "this period"}${plan}, about $${Number(u.usd ?? 0).toFixed(2)}.${state}`;
}

export function registerAccountTools(server: McpServer, caller: McpCaller, api: AccountApi): void {
  server.registerTool(
    "papr_whoami",
    {
      title: "Papr account",
      description: "Who is signed in to Papr in this chat: name, email and workspace. Use before account or billing questions.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const me = {
        userId: caller.userId,
        email: caller.email ?? null,
        name: caller.displayName ?? null,
        organizationId: caller.organizationId ?? null,
        workspaceId: caller.workspaceId ?? null,
        namespaceId: caller.namespaceId ?? null,
        billingUrl: BILLING_URL,
      };
      return { ...text(`Signed in to Papr as ${me.name ?? me.email ?? me.userId}${me.email && me.name ? ` (${me.email})` : ""}.`), structuredContent: me };
    },
  );

  server.registerTool(
    "papr_get_usage",
    {
      title: "Papr usage and credits",
      description: "Credits used this billing period, what's left on the plan, and live cloud apps. Use when the user asks about usage, limits or why something stopped.",
      inputSchema: z.object({ period: z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/).optional().describe("YYYY-MM; default the current period") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const u = await api.usage(args.period);
        return { ...text(usageLine(u)), structuredContent: { ...u, billingUrl: BILLING_URL } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "papr_add_credits",
    {
      title: "Add Papr credits",
      description:
        "Make a Stripe Checkout link to prepay Papr credits. Nothing is charged here: give the user the link to pay in their browser. Workspace owner or admin only.",
      inputSchema: z.object({ amountUsd: z.number().positive().describe("Dollars to add, e.g. 25") }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const out = await api.topup(args.amountUsd);
        return { ...text(`Pay $${out.usd} here to add credits: ${out.url}`), structuredContent: { checkoutUrl: out.url, usd: out.usd } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "papr_change_plan",
    {
      title: "Change Papr plan",
      description:
        "Move the workspace to another paid plan. Upgrades apply now and charge the difference to the card on file; downgrades apply at the end of the period. " +
        "Always confirm the plan with the user first. Owner or admin only. Without a subscription, send the user to the billing page.",
      inputSchema: z.object({ plan: z.enum(PLANS) }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const out = await api.changePlan(args.plan);
        return { ...text(`Plan change to ${args.plan} accepted.`), structuredContent: out };
      } catch (e) {
        if (e instanceof AccountError && /no subscription/i.test(e.message)) {
          return { ...text(`This workspace has no paid plan yet. Subscribe at ${BILLING_URL}`), structuredContent: { billingUrl: BILLING_URL } };
        }
        return fail(e);
      }
    },
  );
}
