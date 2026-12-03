import assert from "node:assert/strict";
import test from "node:test";
import { withAuthenticatedContext } from "../src/auth/context.js";
import { createTrustedProxyIdentityResolver } from "../src/http/proxyIdentity.js";
import { createMcpServer } from "../src/mcp/server.js";
import { resolveTenantPrincipalScope } from "../src/config/scope.js";

const publisherMetadata = {
  authMethod: "oauth2",
  tenantId: "publisher",
  principalType: "account",
  principalId: "deployment",
  scopes: ["mcp:proxy:initialize", "mcp:read"]
};

test("trusted proxy identity is opt-in and validates platform secrets", async () => {
  const disabled = createTrustedProxyIdentityResolver();
  assert.equal(
    await disabled.resolve({
      "x-mcp-proxy-platform": "apify",
      "x-mcp-proxy-user-id": "caller-1",
      "x-mcp-proxy-token": "untrusted"
    }, publisherMetadata),
    publisherMetadata
  );

  const resolver = createTrustedProxyIdentityResolver({
    secrets: { apify: "apify-secret" }
  });
  const resolved = await resolver.resolve({
    "x-mcp-proxy-platform": "apify",
    "x-mcp-proxy-user-id": "caller-1",
    "x-mcp-proxy-token": "apify-secret"
  }, publisherMetadata);
  assert.deepEqual(resolved.actor, {
    tenantId: "publisher",
    principalType: "account",
    principalId: "deployment",
    authMethod: "oauth2"
  });
  assert.deepEqual(resolved.proxy, { platform: "apify", userId: "caller-1" });
  assert.equal(resolved.tenantId, "apify");
  assert.equal(resolved.principalId, "caller-1");
  assert.deepEqual(resolved.scopes, publisherMetadata.scopes);

  await assert.rejects(
    resolver.resolve({
      "x-mcp-proxy-platform": "apify",
      "x-mcp-proxy-user-id": "caller-1",
      "x-mcp-proxy-token": "wrong"
    }, publisherMetadata),
    { status: 401 }
  );
  await assert.rejects(
    resolver.resolve({
      "x-mcp-proxy-platform": "apify",
      "x-mcp-proxy-user-id": "caller-1"
    }, publisherMetadata),
    { status: 401 }
  );
});

test("proxy user initialization derives scope from trusted context and is idempotent", async () => {
  const previous = process.env.MCP_AUTHZ_MODE;
  const previousProxyToken = process.env.MCP_HTTP_APIFY_PROXY_TOKEN;
  process.env.MCP_AUTHZ_MODE = "oauth-scopes";
  process.env.MCP_HTTP_APIFY_PROXY_TOKEN = "apify-secret";
  const calls = [];
  const configStore = {
    defaultScope: {
      tenantId: "default",
      principalType: "user",
      principalId: "default"
    },
    normalizeScope: resolveTenantPrincipalScope,
    async assertActivePrincipal(scope) {
      if (scope.principalId === "uninitialized") {
        throw Object.assign(new Error("Principal was not found"), { status: 404 });
      }
    },
    async initializeProxyUser(input, audit) {
      calls.push({ input, audit });
      return {
        tenantCreated: calls.length === 1,
        principalCreated: calls.length === 1,
        scope: {
          tenantId: input.tenantId,
          principalType: "user",
          principalId: input.userId,
          userId: input.userId,
          accountId: null
        },
        configuration: input.configuration
      };
    }
  };
  const agentService = {
    scopeFromAuth() { return { tenantId: "apify", principalType: "user", principalId: "caller-1" }; },
    async getConfig() { return { exists: false, revision: 0 }; }
  };
  const server = createMcpServer({
    name: "proxy-test",
    version: "1.0.0",
    serviceClient: {},
    configStore,
    agentService
  });
  try {
    assert.notEqual(server._registeredTools.proxy_user_initialize.enabled, false);
    const metadata = {
      ...publisherMetadata,
      actor: {
        tenantId: "publisher",
        principalType: "account",
        principalId: "deployment",
        authMethod: "oauth2"
      },
      proxy: { platform: "apify", userId: "caller-1" },
      tenantId: "apify",
      principalType: "user",
      principalId: "caller-1",
      userId: "caller-1",
      accountId: null
    };
    for (let index = 0; index < 2; index += 1) {
      const response = await withAuthenticatedContext(
        { metadata, requestId: `request-${index}` },
        () => server._registeredTools.proxy_user_initialize.handler({
          configuration: { region: "us" }
        })
      );
      const body = JSON.parse(response.content[0].text);
      assert.equal(body.ok, true);
      assert.equal(body.data.scope.userId, "caller-1");
    }
    assert.equal(calls.length, 2);
    assert.equal(calls[0].input.tenantId, "apify");
    assert.equal(calls[0].input.userId, "caller-1");
    assert.equal(calls[0].audit.actor.tenantId, "publisher");
    assert.deepEqual(calls[0].input.configuration, { region: "us" });

    const untrusted = await withAuthenticatedContext(
      { metadata: publisherMetadata },
      () => server._registeredTools.proxy_user_initialize.handler({})
    );
    assert.equal(JSON.parse(untrusted.content[0].text).status, 403);

    const missingScope = await withAuthenticatedContext(
      { metadata: { ...metadata, scopes: ["mcp:read"] } },
      () => server._registeredTools.proxy_user_initialize.handler({})
    );
    assert.equal(JSON.parse(missingScope.content[0].text).status, 403);

    const beforeInitialization = await withAuthenticatedContext(
      {
        metadata: {
          ...metadata,
          principalId: "uninitialized",
          userId: "uninitialized",
          proxy: { platform: "apify", userId: "uninitialized" }
        }
      },
      () => server._registeredTools.service_connection_info.handler({})
    );
    assert.equal(JSON.parse(beforeInitialization.content[0].text).status, 404);
  } finally {
    if (previous === undefined) delete process.env.MCP_AUTHZ_MODE;
    else process.env.MCP_AUTHZ_MODE = previous;
    if (previousProxyToken === undefined) delete process.env.MCP_HTTP_APIFY_PROXY_TOKEN;
    else process.env.MCP_HTTP_APIFY_PROXY_TOKEN = previousProxyToken;
  }
});
