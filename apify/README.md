# Apify OAuth MCP Proxy

This directory is a standalone Apify Server Actor. It exposes Streamable HTTP
MCP at `/mcp` and proxies requests to an external HTTPS MCP endpoint.

The root `unido-indstat-mcp` server is not modified or started by this Actor.

See the complete [Apify deployment runbook](DEPLOYMENT.md) for Actor creation,
secret setup, PPE configuration, private validation, multi-tenant checks,
publication, rotation, and rollback.

## Configuration

Set these Actor environment variables:

| Variable | Required | Description |
| --- | --- | --- |
| `UPSTREAM_MCP_URL` | Yes | Absolute HTTPS URL of the upstream MCP endpoint |
| `UPSTREAM_OAUTH_TOKEN` | Yes, secret | OAuth bearer token sent only to the configured upstream |
| `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` | No, secret | Shared secret matching the upstream `MCP_HTTP_APIFY_PROXY_TOKEN` for trusted per-caller scope |
| `UPSTREAM_REQUEST_TIMEOUT_MS` | No | Upstream initial-request timeout; defaults to 30000 |
| `MCP_PROXY_TOOL_BILLING` | No | JSON map of tool names to PPE event names; exact names override `*` |
| `MCP_PROXY_BILLING_TIMEOUT_MS` | No | Apify charge API timeout; defaults to 10000 |
| `MCP_PROXY_MAX_REQUEST_BYTES` | No | Maximum request body; defaults to 1048576 |
| `MCP_PROXY_MAX_RESPONSE_BYTES` | No | Maximum buffered non-streaming response; defaults to 10485760 |

Apify injects `ACTOR_WEB_SERVER_PORT`, `ACTOR_RUN_ID`, and `APIFY_TOKEN`.
The Actor requires `ACTOR_RUN_ID` and `APIFY_TOKEN` together. For local
development only, set `APIFY_PROXY_ALLOW_UNBILLED_LOCAL=true` to run without
billing credentials.

## Authentication

Callers authenticate to the Actor with an Apify API token. Apify validates
that token and forwards the authenticated user ID to the Actor. The proxy does
not forward the caller's Apify `Authorization` header.

The configured `UPSTREAM_OAUTH_TOKEN` is sent as a bearer token only to the
configured upstream host. Store it as an Apify secret, never in source control.
Unsafe redirects are rejected so the token cannot be forwarded to another
host.

If `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` is configured, the Actor forwards the
platform-authenticated `X-Apify-User-ID` as a protected, normalized trusted
identity. The upstream publisher token must have `mcp:proxy:initialize`. Call
`proxy_user_initialize` once per caller before scoped operations; repeated calls
are safe and do not re-enable disabled tenants or users. Without the bootstrap
secret, no caller identity is forwarded and existing shared-scope behavior is
unchanged.

## Upstream deployment tenant

Without `UPSTREAM_PROXY_BOOTSTRAP_TOKEN`, this proxy uses the publisher OAuth
identity and a separate upstream administrator must pre-provision whatever
shared tenant/principal that token represents.

With the bootstrap secret configured, do not accept caller-provided
`tenantId` or `userId`. The Actor derives the principal from Apify's trusted
`X-Apify-User-ID`, targets the fixed `apify` tenant, and the upstream
`proxy_user_initialize` tool creates/verifies the tenant, user, and optional
non-secret configuration. The first client after deployment should call:

```json
{
  "name": "proxy_user_initialize",
  "arguments": {
    "configuration": {}
  }
}
```

The call is idempotent. Tenant or principal conflicts that are disabled must be
resolved by an upstream administrator; initialization never re-enables them.

## Billing

The included pricing schema defines PPE events for `tools/call`,
`resources/read`, and `prompts/get`. Readiness, initialization, notifications,
and listing requests are not charged. Tool pricing is selected from the tool
name in `tools/call` parameters:

```json
{
  "service_api_request": "service-api-request",
  "service_suspend_logging": "service-mutation",
  "service_resume_logging": "service-mutation",
  "*": "tool-request"
}
```

Set the JSON as `MCP_PROXY_TOOL_BILLING`. Exact tool-name mappings take
precedence over `*`. The corresponding event names must also exist in the
Actor's Apify PPE configuration. Remove `*` to reject unconfigured tools
before they are forwarded upstream.

For each billable request, the proxy uses the Apify-provided
`X-Actor-Request-ID`, calls the Actor run charge endpoint before completing the
response, and includes a stable idempotency key. A missing or failed complete
charge is treated as an error rather than returning an unbilled result.

MCP Server-Sent Events are streamed and therefore are not buffered by the
non-streaming response-size limit.

## Test and build

```bash
cd apify
npm ci
npm test
docker build -t unido-indstat-mcp-apify-proxy .
```

Run locally with a separate test upstream:

```bash
UPSTREAM_MCP_URL=https://mcp.example.test/mcp \
UPSTREAM_OAUTH_TOKEN="$UPSTREAM_OAUTH_TOKEN" \
APIFY_PROXY_ALLOW_UNBILLED_LOCAL=true \
npm start
```

## Deployment summary

From this directory, authenticate the Apify CLI and run `apify push`.
Configure the upstream URL and OAuth secret in the Actor, then deploy privately.
Verify:

1. `GET /` readiness with the Apify probe header.
2. MCP initialization at `/mcp`.
3. Upstream tool listing.
4. One successful billed tool call.
5. Exactly one corresponding analytics event.

Use limited permissions. Publish the multi-caller deployment only after
billing, per-caller scope isolation, cost, and timeout behavior have been
verified when trusted bootstrap is enabled.
