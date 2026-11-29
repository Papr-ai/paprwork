# Papr connector for Claude: production setup

The connector runs inside the Cloud App Host (`papr-cloud-app-host`, Cloud Run, us-west1).
It is off unless `PAPR_MCP_ENABLED=1`. Deploys keep service env vars, so this is set once on the service.

## Prod (enabled 2026-11-29, break-glass via gcloud; recorded here)

| Var | Value |
|---|---|
| `PAPR_MCP_ENABLED` | `1` |
| `PAPR_MCP_RESOURCE_URL` | `https://mcp.papr.ai/mcp` |
| `PAPR_MCP_OAUTH_CLIENT_ID` | Auth0 client "Claude (MCP connector)" |
| `PAPR_MCP_OAUTH_CLIENT_SECRET` | secret `papr-mcp-oauth-client-secret` |
| `PAPR_MCP_SERVICE_KEY` | secret `papr-mcp-service-key` (same key as memoryserver-staging) |

Domain mapping `mcp.papr.ai` → `papr-cloud-app-host` (was `mcpserver-staging`, the old Memory MCP,
still reachable at its run.app URL). Revision `papr-cloud-app-host-00119-qay`.

Rollback: `gcloud run services update-traffic papr-cloud-app-host --to-revisions=papr-cloud-app-host-00117-xib=100 --region=us-west1`,
then remap `mcp.papr.ai` to `mcpserver-staging`.

## Dev
`papr-cloud-app-host-dev`: `PAPR_MCP_ENABLED=1`, `PAPR_MCP_RESOURCE_URL=<dev run.app>/mcp`, papr-development Auth0, claims bridge (no service key).

## Check
```
curl -s https://mcp.papr.ai/.well-known/oauth-protected-resource/mcp   # JSON
curl -si -X POST https://mcp.papr.ai/mcp -H 'content-type: application/json' -d '{}'  # 401 + WWW-Authenticate
```
