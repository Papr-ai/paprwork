/**
 * Pen tools for Scout company data: find_companies and enrich_companies.
 * Calls memory's /v1/commons/* with the workspace's Papr key, like the other memory tools.
 */
import { createTool } from "@mastra/core/tools";
import {
  ENRICH_COMPANIES_DESCRIPTION, FIND_COMPANIES_DESCRIPTION, enrichCompaniesSchema, findCompaniesSchema,
  httpCommons, ScoutError, type CommonsCall,
} from "../scout/companies.js";
import { enrichCompanies, enrichSummary, findCompanies, findSummary } from "../scout/companyOps.js";
import { PAPR_DEFAULT_HEADERS } from "./paprSurface.js";

async function penCommons(): Promise<CommonsCall> {
  const { getPaprApiKey } = await import("../../gateway/utils/keyResolver.js");
  const { getMemoryServerBaseUrl } = await import("../../gateway/utils/cloudApiClient.js");
  const apiKey = await getPaprApiKey();
  if (!apiKey) throw new ScoutError("Sign in to Papr to use company search.", 401);
  return httpCommons(getMemoryServerBaseUrl(), { "X-API-Key": apiKey, ...PAPR_DEFAULT_HEADERS });
}

const argsOf = <T>(input: unknown): T => ((input as { context?: T }).context ?? input) as T;
const failed = (e: unknown) => ({ success: false as const, error: e instanceof Error ? e.message : String(e) });

export const findCompaniesTool = createTool({
  id: "find_companies",
  description: FIND_COMPANIES_DESCRIPTION,
  inputSchema: findCompaniesSchema,
  execute: async (input) => {
    try {
      const r = await findCompanies(await penCommons(), findCompaniesSchema.parse(argsOf(input)));
      return { success: true as const, summary: findSummary(r), ...r };
    } catch (e) {
      return failed(e);
    }
  },
});

export const enrichCompaniesTool = createTool({
  id: "enrich_companies",
  description: ENRICH_COMPANIES_DESCRIPTION,
  inputSchema: enrichCompaniesSchema,
  execute: async (input) => {
    try {
      const r = await enrichCompanies(await penCommons(), enrichCompaniesSchema.parse(argsOf(input)));
      return { success: true as const, summary: enrichSummary(r), ...r };
    } catch (e) {
      return failed(e);
    }
  },
});

export const scoutCompanyTools = [findCompaniesTool, enrichCompaniesTool];
