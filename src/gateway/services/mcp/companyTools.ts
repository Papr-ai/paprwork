/**
 * Company tools for Claude/ChatGPT: papr_find_companies and papr_enrich_companies.
 * Same operations as Pen's find_companies/enrich_companies, called on memory's /v1/commons/*
 * as the signed-in caller (X-Session-Token), so their plan limits and usage log apply.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { McpCaller } from "./auth.js";
import {
  ENRICH_COMPANIES_DESCRIPTION, FIND_COMPANIES_DESCRIPTION, enrichCompaniesSchema, findCompaniesSchema,
  httpCommons, type CommonsCall,
} from "../../../core/scout/companies.js";
import { enrichCompanies, enrichSummary, findCompanies, findSummary } from "../../../core/scout/companyOps.js";

export function memoryCommons(memoryBaseUrl: string, caller: McpCaller, fetchImpl: typeof fetch = fetch): CommonsCall {
  return httpCommons(memoryBaseUrl, { "X-Session-Token": caller.sessionToken, "X-Papr-Client": "mcp" }, fetchImpl);
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ isError: true, ...text(e instanceof Error ? e.message : "Something went wrong.") });

export function registerCompanyTools(server: McpServer, call: CommonsCall): void {
  server.registerTool(
    "papr_find_companies",
    {
      title: "Find companies",
      description: FIND_COMPANIES_DESCRIPTION.replace("enrich_companies", "papr_enrich_companies"),
      inputSchema: findCompaniesSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const r = await findCompanies(call, findCompaniesSchema.parse(args));
        return { ...text(findSummary(r)), structuredContent: { ...r } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "papr_enrich_companies",
    {
      title: "Company details",
      description: ENRICH_COMPANIES_DESCRIPTION,
      inputSchema: enrichCompaniesSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const r = await enrichCompanies(call, enrichCompaniesSchema.parse(args));
        return { ...text(`${enrichSummary(r)}\n${JSON.stringify(r.companies).slice(0, 30_000)}`), structuredContent: { ...r } };
      } catch (e) {
        return fail(e);
      }
    },
  );
}
