# Apify Proxy Deployment Runbook

This runbook deploys the HTTP MCP proxy in this directory as a private Apify
Server Actor. The Actor exposes `/mcp`, authenticates callers through Apify,
and forwards requests to `UPSTREAM_MCP_URL` with a publisher-managed OAuth
access token.

## Architecture

```text
MCP client
  -> Apify token validation and Server Actor URL
  -> Actor HTTP proxy on /mcp
  -> HTTPS upstream MCP server
  -> upstream OAuth bearer token
```

The Actor runtime owns:

- caller-facing Streamable HTTP MCP;
- upstream OAuth header injection;
- request and response limits;
- redirect protection;
- Apify PPE charging.

Apify owns:

- caller authentication;
- the stable Server Actor URL;
- scaling and idle runs;
- user identity injection;
- billing collection and analytics.

The upstream MCP server owns tool execution, its own authorization policy, and
the returned results.

## Prerequisites

- An Apify account with Actor build access.
- Apify CLI installed and authenticated.
- A public, stable HTTPS MCP endpoint reachable from Apify.
- A valid OAuth access token accepted by that endpoint.
- The exact upstream tool names to price.
- Apify billing/payment details when publishing a paid Actor.
- Approval to expose the upstream MCP functionality.

The proxy requires HTTPS. It cannot use plaintext HTTP upstream endpoints.
OAuth authorization-code login and token refresh are not implemented; provision
the resulting access token outside the Actor.

## Files and configuration

`apify/.actor/actor.json` enables Server Actor mode and declares `/mcp`.
`pay_per_event.json` is an event template, not an automatic billing upload; the
same event names must be configured in Apify Console.

| Variable | Storage | Required | Purpose |
| --- | --- | --- | --- |
| `UPSTREAM_MCP_URL` | Actor environment variable | Yes | Absolute HTTPS upstream MCP URL |
| `UPSTREAM_OAUTH_TOKEN` | Secret Actor environment variable | Yes | Upstream bearer access token |
| `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` | Secret Actor environment variable | No | Must match upstream `MCP_HTTP_APIFY_PROXY_TOKEN`; enables fixed-tenant per-caller scope |
| `MCP_PROXY_TOOL_BILLING` | Actor environment variable | Yes for explicit tool pricing | JSON mapping of tool name to Apify event |
| `UPSTREAM_REQUEST_TIMEOUT_MS` | Actor environment variable | No | Upstream timeout, default 30000 |
| `MCP_PROXY_BILLING_TIMEOUT_MS` | Actor environment variable | No | Charge API timeout, default 10000 |
| `MCP_PROXY_MAX_REQUEST_BYTES` | Actor environment variable | No | Request limit, default 1048576 |
| `MCP_PROXY_MAX_RESPONSE_BYTES` | Actor environment variable | No | Buffered non-stream response limit, default 10485760 |

Apify supplies `ACTOR_WEB_SERVER_PORT`, `ACTOR_RUN_ID`, and `APIFY_TOKEN`.
Never set or commit `APIFY_TOKEN` yourself.

## Select the billing model

Map exact MCP tool names to custom Apify PPE event names:

```json
{
  "service_api_request": "service-api-request",
  "service_suspend_logging": "service-mutation",
  "service_resume_logging": "service-mutation",
  "*": "tool-request"
}
```

Store this JSON as `MCP_PROXY_TOOL_BILLING`. Exact tool names override `*`.
For a strict allowlist, omit `*`; an unconfigured tool is rejected before any
request reaches the upstream server.

Create each referenced custom event in the Actor monetization settings with a
price for the intended Apify discount tiers. Synthetic Actor-start and dataset
events do not charge multi-tenant Server Actor callers, so tool charging uses
only custom events.

Price events using measured infrastructure, egress, upstream API, and compute
cost. Apify retains its commission, and multi-tenant usage for paying callers
is deducted from the Actor's payout.

## Local validation

```bash
cd apify
npm ci
npm test
```

Run the proxy locally only with the explicit unbilled-development switch:

```bash
UPSTREAM_MCP_URL="https://mcp.example.com/mcp" \
UPSTREAM_OAUTH_TOKEN="$UPSTREAM_OAUTH_TOKEN" \
APIFY_PROXY_ALLOW_UNBILLED_LOCAL=true \
MCP_PROXY_TOOL_BILLING='{"your_tool":"tool-request","*":"tool-request"}' \
npm start
```

Verify readiness:

```bash
curl -i \
  -H 'x-apify-container-server-readiness-probe: 1' \
  http://127.0.0.1:3001/
```

Do not use `APIFY_PROXY_ALLOW_UNBILLED_LOCAL` on Apify. It exists only to allow
local protocol testing without a platform run ID and token.

## Private deployment

Authenticate the CLI without placing a token in this repository:

```bash
apify login
cd apify
apify push
```

In Apify Console:

1. Open the Actor created or updated by `apify push`.
2. Confirm the version uses the Server Actor build.
3. Configure `UPSTREAM_MCP_URL`.
4. Add `UPSTREAM_OAUTH_TOKEN` as a secret environment variable.
5. For per-caller scope, add the upstream-matching
   `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` secret. The upstream OAuth token must have
   `mcp:proxy:initialize`.
6. Configure `MCP_PROXY_TOOL_BILLING`.
7. Set conservative memory limits and an idle timeout.
8. Confirm limited Actor permissions.
9. Keep the Actor private during validation.
10. Run the Actor once and verify it becomes ready.
11. Enable the server interface when the build does not already report it.

Copy the MCP URL from the Actor's **Server** tab. It is the stable Server Actor
URL followed by `/mcp`, for example:

```text
https://<actor-owner>--<actor-name>.apify.actor/mcp
```

Do not manually construct the hostname when the Console provides the canonical
URL.

## Configure PPE

In **Publishing > Monetization**:

1. Select pay per event.
2. Add every event referenced by `MCP_PROXY_TOOL_BILLING`.
3. Set a primary event.
4. Configure prices by tier and the minimum permitted spending limit.
5. Match titles/descriptions to the event names in `pay_per_event.json`.
6. Test the setup while the Actor remains private.

Billing occurs before the proxy returns a successful upstream MCP response. It
uses `X-Actor-Request-ID` and an idempotency key. If the charge is missing,
expired, incomplete, or rejected, the proxy returns an explicit error rather
than an unbilled success.

## End-to-end verification

First verify readiness from the Actor URL:

```bash
curl -i \
  -H 'x-apify-container-server-readiness-probe: 1' \
  "https://<actor-server-url>/"
```

Then connect an MCP client to:

```text
https://<actor-server-url>/mcp
```

Authenticate with the caller's Apify token. Confirm:

1. MCP initialization succeeds.
2. `tools/list` returns the upstream tool catalog.
3. With bootstrap enabled, call `proxy_user_initialize` and verify its
   `tenantId` is `apify` and its `userId` matches the authenticated Apify user.
4. Repeat initialization and confirm it is idempotent.
5. A billable `tools/call` reaches the upstream in that initialized user scope.
6. The upstream receives its configured OAuth token.
7. The Actor response has the expected MCP session/protocol headers.
8. Apify analytics show exactly one intended custom event.
9. A second Apify caller cannot read or mutate the first caller's config.
10. Repeating an identical retried request does not create duplicate charges.
11. A tool omitted from the strict map is rejected before upstream execution.
12. Upstream 401/403 and timeout responses are visible and sanitized.

Do not expose token-bearing logs or Authorization headers while collecting
evidence.

## Multi-tenant isolation

Apify supplies `X-Apify-User-ID` after authenticating the caller. The proxy
uses one publisher OAuth token for upstream authorization in both modes:

- without a bootstrap secret, all callers share the publisher identity;
- with a matching upstream bootstrap secret, trusted caller IDs become users
  under the fixed `apify` tenant after `proxy_user_initialize`.

This provides Postgres/agent/task scope isolation but not separate upstream
credentials. If users need distinct OAuth credentials for an external target,
use a single-tenant model or implement a secure per-user credential mechanism.
Never derive tenant ownership from a caller-supplied header.

## Publication

Before publishing:

- Define input and output schemas.
- Complete the Actor README, logo, description, sample output, and permissions.
- Accept the Store publishing terms.
- Complete billing/payment and identity requirements.
- Run a successful build.
- Verify the limited-permission setting.
- Verify every billable event with paying and free-plan behavior.
- Document any free-tier limits transparently.
- Publish only after the private verification above succeeds.

## Rotation and rollback

Rotate an expired or compromised upstream token by updating the secret variable
and restarting/redeploying as required. Never place the old or new token in Git
history.

Rotate `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` only with a coordinated upstream
`MCP_HTTP_APIFY_PROXY_TOKEN` update. A mismatch fails closed and prevents
trusted per-caller operations.

Rollback by selecting a previous build in the Actor's server configuration.
Monitor behavior and rollback immediately if:

- upstream authentication failures increase;
- charge errors increase;
- requests are missing events;
- an event price or tool map no longer matches the tool catalog;
- cold-start readiness or timeout behavior violates the platform limits.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| Run never becomes ready | Port/readiness mismatch | Verify `ACTOR_WEB_SERVER_PORT`, `0.0.0.0`, and probe handling |
| Upstream 401/403 | Expired token, wrong audience, or missing scope | Rotate/reissue the token and verify it outside the proxy |
| Proxy caller missing | `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` configured but no platform user ID | Verify the request passed through Apify Server Actor authentication |
| Initialization 403 | Publisher token lacks `mcp:proxy:initialize`, or caller/tenant is disabled | Check scopes and ask an upstream administrator; do not re-enable automatically |
| Redirect error | Upstream redirects or URL changed | Configure the canonical HTTPS endpoint; redirects are intentionally rejected |
| Billing HTTP 400 | Missing/expired request ID or mismatched Actor/pool | Confirm request passed through Server Actor and charge occurred before response completion |
| Billing HTTP 402-style proxy error | User spending limit prevented full charge | Confirm minimum spending limit and event prices |
| Tool rejected locally | Missing exact mapping and no `*` fallback | Add an approved tool/event pair |
| MCP session fails | Upstream server/session header incompatibility | Inspect protocol/session behavior and preserve `MCP-Session-Id` |
| Response truncated/error | Request/response size or upstream timeout | Adjust validated limits only after measuring risk and cost |
