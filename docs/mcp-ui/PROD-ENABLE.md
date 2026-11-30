# Papr MCP connector (Claude, ChatGPT, other agents): setup

The connector runs inside the Cloud App Host (`papr-cloud-app-host`, Cloud Run, us-west1).
It is off unless `PAPR_MCP_ENABLED=1`. Deploys keep service env vars, so this is set once on the service.

## Prod (enabled 2026-11-29, break-glass via gcloud; recorded here)

| Var | Value |
|---|---|
| `PAPR_MCP_ENABLED` | `1` |
| `PAPR_MCP_RESOURCE_URL` | `https://mcp.papr.ai/mcp` |
| `PAPR_MCP_OAUTH_CLIENT_ID` | Auth0 client "Papr MCP connector" (one shared client for every agent) |
| `PAPR_MCP_OAUTH_CLIENT_SECRET` | secret `papr-mcp-oauth-client-secret` |
| `PAPR_MCP_SERVICE_KEY` | secret `papr-mcp-service-key` (same key as memoryserver-staging) |

Domain mapping `mcp.papr.ai` → `papr-cloud-app-host` (was `mcpserver-staging`, the old Memory MCP,
still reachable at its run.app URL). Revision `papr-cloud-app-host-00119-qay`.

Rollback: `gcloud run services update-traffic papr-cloud-app-host --to-revisions=papr-cloud-app-host-00117-xib=100 --region=us-west1`,
then remap `mcp.papr.ai` to `mcpserver-staging`.

## Agent callbacks
The shared Auth0 client must list every supported agent's callback. Built in (`oauthFacade.ts`):
- Claude: `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`
- ChatGPT: `https://chatgpt.com/connector_platform_oauth_redirect`

New agent: add its callback to the Auth0 client and to `PAPR_MCP_OAUTH_REDIRECT_URIS` (comma-separated). No code change.

## Dev (enabled 2026-11-29)
`papr-cloud-app-host-dev` (revision `papr-cloud-app-host-dev-00218-tk8`):

| Var | Value |
|---|---|
| `PAPR_MCP_ENABLED` | `1` |
| `PAPR_MCP_RESOURCE_URL` / `PAPR_MCP_AUDIENCE` | `https://papr-cloud-app-host-dev-7dckb3v3oa-uw.a.run.app/mcp` (Auth0 dev API "Papr MCP (dev)") |
| `PAPR_MCP_OAUTH_CLIENT_ID` | dev "Papr Web Application" (`xPuq…`), reused: the dev tenant is at its app cap. Agent callbacks added to it. |
| `PAPR_MCP_OAUTH_CLIENT_SECRET` | secret `papr-mcp-oauth-client-secret-dev` |
| `PAPR_MCP_SERVICE_KEY` | secret `papr-mcp-service-key-dev` |

Dev Auth0 tenant setting: **Resource Parameter Compatibility Profile = compatibility** (prod already had it). Without it Auth0 ignores the agent's `resource=` and issues tokens without the MCP audience, so every `/mcp` call is 401 and the agent shows "no tools".

`memoryserver-development` (revision `00690-v56`): `PAPR_MCP_AUDIENCE` (same dev URL) and `PAPR_MCP_SERVICE_KEY` (same dev secret).

Dev tenant cleanup: deleted unused "Google calendar (Test Application)"; backups of it and of the Papr Web Application
before the change are in Auth0 export files kept outside the repo.

## Check
```
curl -s https://mcp.papr.ai/.well-known/oauth-protected-resource/mcp   # JSON
curl -si -X POST https://mcp.papr.ai/mcp -H 'content-type: application/json' -d '{}'  # 401 + WWW-Authenticate
```
