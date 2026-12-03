# MCPize Proxy Deployment Runbook

This runbook deploys the HTTP MCP proxy in this directory to MCPize Cloud. The
proxy listens on MCPize's `PORT`, exposes `/mcp`, authenticates upstream with a
publisher-managed OAuth access token, and leaves caller billing to MCPize.

## Architecture

```text
MCP client
  -> MCPize gateway/authentication/billing
  -> hosted proxy on /mcp
  -> HTTPS upstream MCP server
  -> upstream OAuth bearer token
```

MCPize owns the caller identity, subscription, gateway, marketplace, and usage
surface. The hosted proxy owns upstream protocol forwarding, OAuth injection,
timeout and size controls, and redirect protection. The upstream MCP server owns
tool execution.

## Prerequisites

- An MCPize account.
- MCPize CLI installed and authenticated.
- A public HTTPS MCP endpoint reachable from MCPize Cloud.
- A valid upstream OAuth access token.
- Permission to expose the upstream tools.
- A stable upstream `tools/list` catalog before enabling x402 pricing.
- A real EIP-55 payout wallet only when x402 pricing is approved.

The proxy supports a preconfigured access token, not interactive OAuth login,
authorization-code exchange, or token refresh.

## Manifest and configuration

`mcpize/mcpize.yaml` declares a container runtime, HTTP start command,
`src/index.js`, and two required secrets.

| Variable | MCPize setup | Purpose |
| --- | --- | --- |
| `UPSTREAM_MCP_URL` | `mcpize secrets set UPSTREAM_MCP_URL` | Absolute HTTPS upstream MCP endpoint |
| `UPSTREAM_OAUTH_TOKEN` | `mcpize secrets set UPSTREAM_OAUTH_TOKEN` | Upstream OAuth bearer token |
| `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` | Optional `mcpize secrets set` value | Matches upstream `MCP_HTTP_MCPIZE_PROXY_TOKEN`; enables fixed-tenant per-caller scope |
| `PORT` | Injected by MCPize | HTTP listener port |
| `UPSTREAM_REQUEST_TIMEOUT_MS` | Optional secret/configuration | Upstream timeout, default 30000 |
| `MCP_PROXY_MAX_REQUEST_BYTES` | Optional secret/configuration | Request limit, default 1048576 |
| `MCP_PROXY_MAX_RESPONSE_BYTES` | Optional secret/configuration | Buffered response limit, default 10485760 |
| `FORWARD_MCPIZE_IDENTITY` | Optional `true` or `false` | Forward trusted identity headers; default false |

MCPize's `Authorization` header is gateway infrastructure and is not a stable
subscriber identity. The proxy never forwards it upstream. It replaces it with
`UPSTREAM_OAUTH_TOKEN`.


## Local validation

```bash
cd mcpize
npm ci
npm test
npx mcpize doctor
```

Run locally with a separate valid test upstream:

```bash
PORT=8080 \
UPSTREAM_MCP_URL="https://mcp.example.com/mcp" \
UPSTREAM_OAUTH_TOKEN="$UPSTREAM_OAUTH_TOKEN" \
npm start
```

Verify the health endpoint:

```bash
curl -fsS http://127.0.0.1:8080/health
```

Expected shape:

```json
{"status":"healthy","upstreamConfigured":true}
```

## Authentication and identity

The proxy uses one publisher-managed upstream OAuth token. Therefore it is
appropriate for a shared upstream identity where all subscribers can be served
through the same upstream authorization.

MCPize supplies trusted headers including:

- `X-MCPize-User-ID`
- `X-MCPize-Server-ID`
- `X-MCPize-Subscription-ID`

These headers may be absent for anonymous calls. They are not forwarded by
default. Set `FORWARD_MCPIZE_IDENTITY=true` only if:

1. the upstream explicitly supports these headers;
2. it treats them as advisory identity and not as complete authorization; and
3. exposing subscriber identifiers is permitted by the upstream's data policy.

Subscriber-specific OAuth/BYOK credentials require a separate credential
mapping design in `mcpize.yaml`; this shared-token proxy does not read or map
subscriber credentials.

The protected initialization identity is separate from
`FORWARD_MCPIZE_IDENTITY`. When `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` is configured,
the proxy requires `X-MCPize-User-ID` and sends a normalized platform, user ID,
and matching secret to the upstream. Leave the original `X-MCPize-*` headers
disabled unless another upstream feature explicitly needs them. Call
`proxy_user_initialize` once per user; it creates or verifies only the user
under the fixed `mcpize` tenant and never trusts caller-supplied tenant IDs.

## Private deployment

Authenticate without putting a token in the repository:

```bash
mcpize login
cd mcpize
```

Configure and inspect the required secrets:

```bash
mcpize secrets set UPSTREAM_MCP_URL
mcpize secrets set UPSTREAM_OAUTH_TOKEN
# Optional, for fixed-tenant per-caller scope:
mcpize secrets set UPSTREAM_PROXY_BOOTSTRAP_TOKEN
mcpize secrets list
mcpize doctor
```

Deploy:

```bash
mcpize deploy
```

The CLI may prompt to create, link, or update an MCPize server. Keep the server
private or unlisted during validation. Use `mcpize status` and `mcpize logs` to
monitor startup and build health.

Do not run `mcpize publish --auto` until end-to-end verification, pricing
selection, documentation, and public approval are complete.

## Billing and publication models

MCPize's gateway handles caller authentication and records usage. The proxy
does not call a payment or metering API.

### Marketplace subscription pricing

Configure marketplace tiering through the publishing flow or:

```bash
mcpize publish --show
mcpize publish --pricing "Free 100 req/day, Pro $10/mo"
```

Use the actual approved free quota and subscription text, not the example
verbatim.

### x402 per-tool pricing

To add x402 pricing, first call `tools/list` and freeze a tool catalog. A
`pricing` block requires:

- protocol `x402`;
- network `base` or `base-sepolia`;
- a real, EIP-55 mixed-case payout wallet;
- asset `usdc`;
- exact unique tool names;
- USDC prices from 0.01 to 100 with at most six decimal places.

Add the block to `mcpize.yaml` only after the recipient wallet and prices are
approved. MCPize rejects invalid or mismatched tool names and wallet checksums.
Do not fabricate those values or infer them from Apify event configuration.

The included manifest intentionally has no x402 block.

## End-to-end verification

After deployment:

```bash
mcpize status
mcpize logs --follow
```

Use the live MCP URL supplied by MCPize and verify:

1. `/health` returns healthy.
2. MCP initialization succeeds through the MCPize gateway.
3. `tools/list` matches the expected upstream catalog.
4. With bootstrap enabled, call `proxy_user_initialize`; verify the tenant is
   `mcpize` and the user matches the MCPize user.
5. Repeat initialization and confirm it is idempotent.
6. One read-only tool reaches the upstream in the initialized user scope.
7. A controlled mutating tool works only if explicitly authorized by the
   upstream.
8. A second MCPize user cannot access the first user's scoped configuration.
9. The upstream receives the configured OAuth token.
10. Caller `Authorization` and unrelated sensitive headers are not forwarded.
11. Usage appears in MCPize analytics.
12. If x402 is configured, every priced tool maps to the exact tool name.
13. Timeouts and upstream 401/403 responses remain explicit and sanitized.

## Publishing

Before public publication:

- complete the server title, description, logo, documentation, and supported
  client examples;
- verify tool catalog and descriptions;
- choose subscription or x402 pricing;
- verify wallet ownership and approved tool prices if using x402;
- confirm the shared upstream credential is safe for all subscribers, and test
  caller scope isolation when bootstrap is enabled;
- document free-tier or quota limitations;
- verify quality/reachability checks;
- keep source, OAuth token, and subscriber data out of public metadata.

Then use the MCPize publishing flow:

```bash
mcpize publish --show
mcpize publish
```

Use `--auto` only when you intentionally accept AI-generated listing metadata
and marketplace status changes.

## Rotation, update, and rollback

Rotate `UPSTREAM_OAUTH_TOKEN`:

```bash
mcpize secrets set UPSTREAM_OAUTH_TOKEN
mcpize deploy
```

Rotate `UPSTREAM_PROXY_BOOTSTRAP_TOKEN` together with upstream
`MCP_HTTP_MCPIZE_PROXY_TOKEN`. Never update only one side: a mismatch intentionally
fails closed.

Redeploy after changing the URL, identity-forwarding setting, manifest,
container, or tool pricing. Use MCPize deployment history or `mcpize status`
to identify a known-good release. Revert the manifest/commit and deploy that
revision when behavior degrades.

Rollback indicators:

- upstream authentication failures increase;
- tool catalog differs from x402 manifest entries;
- sessions or streams stop working;
- `/health` fails;
- upstream timeouts/egress costs rise unexpectedly;
- a previously trusted upstream begins redirecting.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| Doctor says not authenticated | No MCPize login session | Run `mcpize login`; never commit the resulting token |
| Doctor says not linked | First deployment or local link missing | Run `mcpize deploy` or `mcpize link` with target approval |
| `/health` fails | Server did not bind `PORT` or container failed startup | Check build/runtime logs and secret validation |
| Upstream 401/403 | Expired/wrong OAuth token, audience, or scope | Reissue and rotate `UPSTREAM_OAUTH_TOKEN` |
| Redirect error | Upstream canonical endpoint changed or redirects | Point to the direct HTTPS endpoint; redirects are intentionally blocked |
| Session failures | MCP headers/upstream session requirements changed | Confirm `MCP-Session-Id` and protocol compatibility |
| x402 tool mismatch | `pricing.tools[].name` differs from `tools/list` | Correct the manifest and redeploy |
| Original `X-MCPize-*` headers missing upstream | Advisory forwarding remains disabled | Enable `FORWARD_MCPIZE_IDENTITY` only if explicitly required; protected bootstrap uses separate normalized headers |
| Initialization 403 | Missing proxy scope, disabled principal/tenant, or bootstrap-token mismatch | Verify `mcp:proxy:initialize` and rotate the two bootstrap secrets together |
| Docker local diagnostic unavailable | Docker/Podman not installed | Use MCPize Cloud or install a local container runtime; manifest checks still validate |
