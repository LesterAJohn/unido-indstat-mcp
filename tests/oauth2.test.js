import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadOAuth2Providers } from "../src/config/oauth2.js";
import { createMultiProviderOAuth2Verifier, createOAuth2IntrospectionVerifier } from "../src/http/oauth2.js";
import { createHttpMcpServer } from "../src/http/server.js";
import { createMcpServer } from "../src/mcp/server.js";
import { authorize, usesScopeAuthorization } from "../src/auth/authorization.js";
import { getAuthenticatedContext, withAuthenticatedContext } from "../src/auth/context.js";
import { ToolRegistry } from "../src/agent/toolRegistry.js";
import { schedulingHarness, owner } from "./helpers/scheduling.js";

const logger = { info() {}, warn() {}, error() {} };
const asIdentity = (scopes, authMethod = "oauth2") => ({ authMethod, scopes, tenantId: owner.tenantId, accountId: owner.principalId });
const inContext = (scopes, callback, authMethod) => withAuthenticatedContext({ metadata: asIdentity(scopes, authMethod) }, callback);

async function introspectionServer(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = { path: req.url, token: new URLSearchParams(body).get("token"), authorization: req.headers.authorization };
    requests.push(request);
    const response = respond(request);
    res.writeHead(response.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(response.payload ?? response));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test("OAuth provider configuration preserves legacy settings and parses named provider scope maps", () => {
  const legacy = loadOAuth2Providers({
    MCP_HTTP_OAUTH2_INTROSPECTION_URL: "https://legacy.example/introspect",
    MCP_HTTP_OAUTH2_REQUIRED_SCOPES: "mcp:invoke, mcp:write"
  });
  assert.equal(legacy[0].name, "default");
  assert.deepEqual(legacy[0].requiredScopes, ["mcp:invoke", "mcp:write"]);
  const providers = loadOAuth2Providers({
    MCP_HTTP_OAUTH2_PROVIDERS: "okta,keycloak",
    MCP_HTTP_OAUTH2_OKTA_INTROSPECTION_URL: "https://okta.example/introspect",
    MCP_HTTP_OAUTH2_OKTA_SCOPE_MAP: "api.invoke:mcp:invoke,api.admin:mcp:admin,api.tenancy:mcp:tenancy:admin,api.agent-config:mcp:agent-config:admin",
    MCP_HTTP_OAUTH2_KEYCLOAK_INTROSPECTION_URL: "https://keycloak.example/introspect",
    MCP_HTTP_OAUTH2_KEYCLOAK_CACHE_TTL_MS: "0"
  });
  assert.equal(providers.length, 2);
  assert.deepEqual(providers[0].scopeMap, {
    "api.invoke": "mcp:invoke",
    "api.admin": "mcp:admin",
    "api.tenancy": "mcp:tenancy:admin",
    "api.agent-config": "mcp:agent-config:admin"
  });
  assert.equal(providers[1].cacheTtlMs, 0);
});

test("invalid or ambiguous provider configuration fails explicitly", () => {
  for (const names of ["okta,OKTA", "bad-name", "1bad"]) {
    assert.throws(() => loadOAuth2Providers({ MCP_HTTP_OAUTH2_PROVIDERS: names }), /unique alphanumeric/);
  }
  assert.throws(() => loadOAuth2Providers({ MCP_HTTP_OAUTH2_PROVIDERS: "okta" }), /INTROSPECTION_URL is required/);
  const base = { MCP_HTTP_OAUTH2_INTROSPECTION_URL: "https://example.com/introspect" };
  for (const map of ["api.admin:mcp:unknown", "bad", "x:mcp:admin,x:mcp:write"]) {
    assert.throws(() => loadOAuth2Providers({ ...base, MCP_HTTP_OAUTH2_SCOPE_MAP: map }), /SCOPE_MAP/);
  }
  assert.throws(() => loadOAuth2Providers({ ...base, MCP_HTTP_OAUTH2_TIMEOUT_MS: "0" }), /TIMEOUT_MS/);
  assert.throws(() => loadOAuth2Providers({ ...base, MCP_HTTP_OAUTH2_CACHE_TTL_MS: "-1" }), /CACHE_TTL_MS/);
  assert.throws(() => loadOAuth2Providers({ MCP_HTTP_OAUTH2_INTROSPECTION_URL: "file:///tmp/token" }), /HTTP/);
});

test("scope-only mode fails startup without OAuth and named providers automatically enable OAuth", async () => {
  const run = promisify(execFile);
  const script = "const {env} = await import('./src/config/env.js'); console.log(JSON.stringify({mode:env.transport.http.authMode,authz:env.authzMode}))";
  const environment = {
    ...process.env, MCP_AUTHZ_MODE: "oauth-scopes", MCP_HTTP_AUTH_MODE: "token",
    MCP_HTTP_OAUTH2_PROVIDERS: "", MCP_HTTP_OAUTH2_INTROSPECTION_URL: ""
  };
  await assert.rejects(run(process.execPath, ["--input-type=module", "-e", script], { env: environment }), /requires MCP_HTTP_AUTH_MODE/);
  delete environment.MCP_HTTP_AUTH_MODE;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...environment, MCP_HTTP_OAUTH2_PROVIDERS: "okta", MCP_HTTP_OAUTH2_OKTA_INTROSPECTION_URL: "https://okta.example/introspect" }
  });
  assert.match(stdout, /"mode":"oauth2","authz":"oauth-scopes"/);
});

test("JWT issuer routing is only a hint and introspection enforces issuer, audience and scopes", async (t) => {
  const issuer = "https://issuer-b.example";
  const fixture = await introspectionServer(t, ({ token }) => ({
    active: true, iss: token.endsWith(".wrong") ? "https://wrong.example" : issuer,
    aud: ["mcp"], scope: "mcp:invoke mcp:write"
  }));
  const verifier = createMultiProviderOAuth2Verifier({ logger, providers: [
    { name: "a", issuer: "https://issuer-a.example", introspectionUrl: `${fixture.url}/a` },
    { name: "b", issuer, introspectionUrl: `${fixture.url}/b`, requiredAudience: "mcp", requiredScopes: ["mcp:invoke"] }
  ] });
  const jwt = `header.${Buffer.from(JSON.stringify({ iss: issuer })).toString("base64url")}.signature`;
  const result = await verifier.verify(jwt);
  assert.equal(result.ok, true);
  assert.equal(result.metadata.provider, "b");
  assert.equal(result.metadata.authMethod, "oauth2");
  assert.deepEqual(fixture.requests.map((request) => request.path), ["/b"]);
  assert.equal((await verifier.verify(jwt.replace(".signature", ".wrong"))).ok, false);
  const unknown = `header.${Buffer.from(JSON.stringify({ iss: "https://unknown.example" })).toString("base64url")}.signature`;
  const count = fixture.requests.length;
  assert.equal((await verifier.verify(unknown)).ok, false);
  assert.equal(fixture.requests.length, count);
});

test("opaque tokens fall back across providers, tolerate outages and cache negative results", async (t) => {
  const fixture = await introspectionServer(t, ({ path, token }) => path === "/a"
    ? { status: 503, payload: { error: "unavailable" } }
    : { active: token === "valid-opaque", scope: "mcp:invoke" });
  const verifier = createMultiProviderOAuth2Verifier({ logger, providers: [
    { name: "a", introspectionUrl: `${fixture.url}/a` },
    { name: "b", introspectionUrl: `${fixture.url}/b`, clientId: "client", clientSecret: "secret" }
  ] });
  assert.equal((await verifier.verify("valid-opaque")).metadata.provider, "b");
  assert.equal(fixture.requests[1].authorization, `Basic ${Buffer.from("client:secret").toString("base64")}`);
  assert.equal((await verifier.verify("invalid-opaque")).ok, false);
  const count = fixture.requests.length;
  assert.equal((await verifier.verify("invalid-opaque")).ok, false);
  assert.equal(fixture.requests.length, count);
  assert.equal((await verifier.verify("")).ok, false);
});

test("provider scope maps are allowlists and required scopes use original provider scopes", async (t) => {
  const fixture = await introspectionServer(t, () => ({ active: true, scope: "api.invoke api.write mcp:admin" }));
  const verifier = createOAuth2IntrospectionVerifier({
    introspectionUrl: fixture.url, requiredScopes: ["api.invoke"],
    scopeMap: { "api.invoke": "mcp:invoke", "api.write": "mcp:write" }, logger
  });
  assert.deepEqual((await verifier.verify("opaque")).metadata.scopes, ["mcp:invoke", "mcp:write"]);
});

test("introspection denies invalid claims and never caches success beyond token expiry", async (t) => {
  let now = Date.now();
  const expiry = (now + 1000) / 1000;
  t.mock.method(Date, "now", () => now);
  const fixture = await introspectionServer(t, ({ token }) => {
    const payload = { active: true, exp: expiry, scope: "mcp:invoke", aud: "mcp" };
    if (token === "inactive") payload.active = false;
    if (token === "expired") payload.exp = 1;
    if (token === "invalid-exp") payload.exp = "not-a-number";
    if (token === "missing-scope") payload.scope = "";
    if (token === "wrong-audience") payload.aud = "other";
    return payload;
  });
  const verifier = createOAuth2IntrospectionVerifier({
    introspectionUrl: fixture.url, requiredScopes: ["mcp:invoke"], requiredAudience: "mcp", cacheTtlMs: 30000, logger
  });
  for (const token of ["inactive", "expired", "invalid-exp", "missing-scope", "wrong-audience"]) {
    assert.equal((await verifier.verify(token)).ok, false, token);
  }
  assert.equal((await verifier.verify("valid")).ok, true);
  const count = fixture.requests.length;
  await verifier.verify("valid");
  assert.equal(fixture.requests.length, count);
  now += 1001;
  assert.equal((await verifier.verify("valid")).ok, false);
  assert.equal(fixture.requests.length, count + 1);
});

test("authorization modes enforce scopes without falling back to a supplied admin key", () => {
  const options = { adminAuthKey: "admin", authorizationKey: "admin" };
  assert.equal(usesScopeAuthorization("auto", { scopes: ["mcp:admin"] }), false);
  assert.equal(usesScopeAuthorization("auto", { provider: "okta", scopes: ["mcp:admin"] }), false);
  inContext(["mcp:write"], () => {
    authorize(options);
    authorize({ ...options, mode: "oauth-scopes" });
    assert.throws(() => authorize({ ...options, requiredScope: "mcp:admin" }), { status: 403 });
  });
  inContext([], () => {
    assert.throws(() => authorize(options), { status: 403 });
    assert.throws(() => authorize({ ...options, mode: "oauth-scopes" }), { status: 403 });
  });
  inContext(["mcp:admin"], () => authorize({ requiredScope: "mcp:admin", requireConfiguredKey: true }));
  inContext([], () => authorize({ ...options, mode: "admin-key" }));
  inContext(["mcp:admin"], () => {
    assert.throws(() => authorize({ adminAuthKey: "admin" }), { status: 401 });
    authorize(options);
  }, "token");
  assert.throws(() => authorize({ ...options, mode: "oauth-scopes" }), { status: 403 });
  authorize({ mode: "admin-key" });
  assert.throws(() => authorize({ mode: "admin-key", requireConfiguredKey: true }), { status: 503 });
});

test("agent and composition capabilities use OAuth scopes without injecting the admin key", async () => {
  const registry = new ToolRegistry({ adminAuthKey: "admin" });
  const observed = [];
  registry.register("unido_dataset_download_xls_prepare", { inputSchema: {} }, async (args) => {
    observed.push({ args, identity: getAuthenticatedContext()?.metadata });
    authorize({ adminAuthKey: "admin", authorizationKey: args.authorizationKey });
    return { ok: true };
  }, { requiresAuthorizationKey: true });
  const identity = asIdentity(["mcp:write"]);
  assert.equal((await registry.invoke("unido_dataset_download_xls_prepare", {}, { identity })).ok, true);
  const [capability] = registry.runnableTools({ permittedCapabilities: ["unido_dataset_download_xls_prepare"], identity });
  await capability.invoke({});
  assert.equal(observed.length, 2);
  for (const invocation of observed) {
    assert.equal(invocation.args.authorizationKey, undefined);
    assert.equal(invocation.identity.authMethod, "oauth2");
  }
  await assert.rejects(registry.invoke("unido_dataset_download_xls_prepare", {}, { identity: asIdentity([]) }), { status: 403 });
});

test("durable tasks preserve OAuth authorization and resume replaces it with the resuming caller", async () => {
  const h = schedulingHarness();
  const task = await inContext(["mcp:invoke", "mcp:write"], () => h.agent.submitGoal(owner, "Check health"));
  const row = await h.agent.getTask(owner, task.id);
  assert.equal(row.auth_method, "oauth2");
  assert.deepEqual(row.auth_scopes, ["mcp:invoke", "mcp:write"]);
  row.status = "failed";
  await inContext(["mcp:invoke"], () => h.agent.resumeTask(owner, task.id), "token");
  const resumed = await h.agent.getTask(owner, task.id);
  assert.equal(resumed.auth_method, "token");
  assert.deepEqual(resumed.auth_scopes, ["mcp:invoke"]);
});

test("HTTP MCP OAuth callers can mutate and administer without authorizationKey; mixed token callers still need the key", async (t) => {
  const oldKey = process.env.MCP_ADMIN_AUTH_KEY;
  const oldMode = process.env.MCP_AUTHZ_MODE;
  process.env.MCP_ADMIN_AUTH_KEY = "admin";
  process.env.MCP_AUTHZ_MODE = "AUTO";
  t.after(() => {
    if (oldKey === undefined) delete process.env.MCP_ADMIN_AUTH_KEY;
    else process.env.MCP_ADMIN_AUTH_KEY = oldKey;
    if (oldMode === undefined) delete process.env.MCP_AUTHZ_MODE;
    else process.env.MCP_AUTHZ_MODE = oldMode;
  });
  const fixture = await introspectionServer(t, ({ token }) => ({
    active: ["writer", "reader", "administrator"].includes(token),
    scope: token === "administrator" ? "mcp:invoke mcp:admin" : token === "writer" ? "mcp:invoke mcp:write" : "mcp:invoke",
    tenant_id: owner.tenantId, account_id: owner.principalId
  }));
  const h = schedulingHarness();
  let mutations = 0;
  const http = createHttpMcpServer({
    host: "127.0.0.1", port: 0, mcpPath: "/mcp", healthPath: "/healthz",
    authMode: "both", authTokens: ["static"],
    tokenVerifier: {
      async verify(token) {
        return { ok: token === "static", metadata: asIdentity(["mcp:admin"]) };
      }
    },
    oauth2Verifier: createMultiProviderOAuth2Verifier({ providers: [{ introspectionUrl: fixture.url }], logger }),
    trustedProxy: false, allowedOrigins: [], allowedIps: [],
    maxBodyBytes: 1048576, rateLimitWindowMs: 60000, rateLimitMaxRequests: 100, logger,
    createMcpServer: () => createMcpServer({
      name: "oauth-test", version: "0.1.0", configStore: h.configStore, agentService: h.agent, scheduleService: h.schedules,
      vaultService: { async tokenLookupSelf() { return { data: { display_name: "test" } }; } },
      serviceClient: {
        getConnectionInfo: () => ({}),
        async request() { mutations++; return { ok: true }; }
      }
    })
  });
  await http.start();
  t.after(() => http.close());
  for (const token of ["writer", "reader", "administrator", "static"]) {
    const client = new Client({ name: "oauth-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`), {
      authProvider: { token: async () => token }
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const adminTool = tools.find((tool) => tool.name === "token_lookup_self");
      assert.ok(!adminTool.inputSchema.required?.includes("authorizationKey"));
      const info = await client.callTool({ name: "service_connection_info", arguments: {} });
      assert.equal(JSON.parse(info.content[0].text).data.server.authorizationMode,
        token === "static" ? "admin-key" : "oauth-scopes");
      const suggestion = await client.callTool({ name: "service_query_suggestion", arguments: {
        method: "POST", path: "/dataset/download/xls/prepare", includeToolSchemas: false
      } });
      assert.equal(JSON.parse(suggestion.content[0].text).data.summary.adminAuthorizationKeyRequired, token === "static");
      const mutate = await client.callTool({ name: "unido_dataset_download_xls_prepare", arguments: { body: { datasetId: 1 } } });
      assert.equal(Boolean(mutate.isError), token === "reader" || token === "static");
      const admin = await client.callTool({ name: "token_lookup_self", arguments: {} });
      assert.equal(Boolean(admin.isError), token !== "administrator");
      const preview = await client.callTool({ name: "agent_schedule_preview", arguments: {
        timing: { kind: "once", at: "2027-01-01T00:00:00Z" }
      } });
      assert.equal(Boolean(preview.isError), token !== "administrator");
      if (token === "static") {
        const keyed = await client.callTool({ name: "unido_dataset_download_xls_prepare", arguments: { body: { datasetId: 1 }, authorizationKey: "admin" } });
        assert.ok(!keyed.isError);
      }
    } finally {
      await client.close();
    }
  }
  assert.equal(mutations, 3);
  assert.ok(!fixture.requests.some((request) => request.token === "static"));
});
