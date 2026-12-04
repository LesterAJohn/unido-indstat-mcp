import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createA2AService } from "../src/agent/a2a.js";
import {
  assertSafeInferenceUrl,
  redactAgentConfig,
  validateAgentConfig,
  validateInferenceUrl
} from "../src/agent/config.js";
import { deriveNamespaceNames, normalizeVaultNamespace } from "../src/config/namespace.js";
import { ToolRegistry } from "../src/agent/toolRegistry.js";
import { createHttpMcpServer } from "../src/http/server.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ConfigStore } from "../src/services/configStore.js";
import { createVaultTokenVerifier } from "../src/http/vaultTokenAuth.js";
import { withAuthenticatedContext } from "../src/auth/context.js";
import { resolveTenantPrincipalScope } from "../src/config/scope.js";

const validConfig = {
  inference: {
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:8000/v1",
    model: "test-model"
  },
  credentialRef: "inference/provider",
  temperature: 0.1,
  maxTokens: 512,
  timeLimitMs: 30000,
  instructions: "Use only permitted registered tools.",
  executionLimits: { maxToolCalls: 2, maxSteps: 4 },
  permittedCapabilities: ["service_health_check"],
  memory: { semantic: true, episodic: true, procedural: true, maxItems: 4 }
};

test("MCP namespace derivation normalizes Postgres and prefixes Vault names", () => {
  const first = deriveNamespaceNames("service-name");
  const samePrefix = deriveNamespaceNames("service_name");

  assert.equal(first.configTable, "service_name_config");
  assert.equal(first.pgBossSchema, "service_name_pgboss");
  assert.equal(first.langGraphSchema, "service_name_langgraph");
  assert.equal(first.namespaceMetadataTable, samePrefix.namespaceMetadataTable);
  assert.equal(normalizeVaultNamespace("service-name"), "service-name");
  assert.throws(() => deriveNamespaceNames("x".repeat(60)), /63 characters/);
  assert.throws(() => deriveNamespaceNames("bad name"), /MCP_SERVER_NAME/);
});

test("Postgres namespace ownership check rejects normalized MCP name collisions", async () => {
  const fakePool = {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes("SELECT mcp_server_name, postgres_namespace")) {
            return { rows: [{ mcp_server_name: "service-name", postgres_namespace: "service_name" }] };
          }
          return { rows: [], rowCount: 1 };
        },
        release() {}
      };
    }
  };
  const store = new ConfigStore({}, { mcpServerName: "service_name", pool: fakePool });
  await assert.rejects(store.initialize(), /Postgres namespace collision/);
});

test("token rotation resolution supports principal overrides, default scope, and global fallback", async () => {
  const defaultScope = { tenantId: "tenant-a", principalType: "user", principalId: "default", userId: "default" };
  const scoped = { tenantId: "tenant-a", principalType: "user", principalId: "user-a", userId: "user-a" };
  const values = new Map([
    ["tenant-a:user-a:token.rotation.intervalMs", 30_000],
    ["tenant-a:default:token.rotation.intervalMs", 60_000]
  ]);
  const store = Object.create(ConfigStore.prototype);
  store.defaultScope = defaultScope;
  store.normalizeScope = (scope) => scope.userId === "user-a" ? scoped : defaultScope;
  store.getConfig = async (key, scope) => ({
    value: values.get(`${scope.tenantId}:${scope.principalId}:${key}`)
  });
  const userValue = await store.getTokenRotationIntervalMs({
    tenantId: "tenant-a",
    userId: "user-a",
    userIntervalConfigKey: "token.rotation.intervalMs",
    defaultIntervalMs: 90_000
  });
  assert.equal(userValue.intervalMs, 30_000);
  assert.equal(userValue.source, "scope");

  values.delete("tenant-a:user-a:token.rotation.intervalMs");
  const defaultValue = await store.getTokenRotationIntervalMs({
    tenantId: "tenant-a",
    userId: "user-a",
    userIntervalConfigKey: "token.rotation.intervalMs",
    defaultIntervalMs: 90_000
  });
  assert.equal(defaultValue.intervalMs, 60_000);
  assert.equal(defaultValue.source, "default-scope");

  values.clear();
  const envValue = await store.getTokenRotationIntervalMs({
    tenantId: "tenant-a",
    userId: "user-a",
    userIntervalConfigKey: "token.rotation.intervalMs",
    defaultIntervalMs: 90_000
  });
  assert.equal(envValue.intervalMs, 90_000);
  assert.equal(envValue.source, "env-default");
});

test("agent configuration validates supported protocol and rejects secret-bearing settings", () => {
  assert.deepEqual(validateAgentConfig(validConfig).inference, validConfig.inference);
  assert.equal(redactAgentConfig(validateAgentConfig(validConfig)).credentialRef, "[VAULT REFERENCE]");

  assert.throws(
    () => validateAgentConfig({ ...validConfig, inference: { ...validConfig.inference, protocol: "rest" } }),
    /openai-compatible/
  );
  assert.throws(
    () => validateAgentConfig({ ...validConfig, credentialRef: "../outside" }),
    /relative Vault KV path/
  );
  assert.throws(
    () => validateAgentConfig({ ...validConfig, apiKey: "do-not-store" }),
    /must not contain secret material/
  );
  assert.throws(
    () => validateAgentConfig({ ...validConfig, instructions: "Bearer abcdefghijklmnopqrstuvwxyz" }),
    /secret material/
  );
});

test("inference URL validation permits loopback HTTP and rejects unsafe endpoint forms", () => {
  assert.equal(validateInferenceUrl("http://localhost:8000/v1").hostname, "localhost");
  assert.throws(() => validateInferenceUrl("http://inference.example/v1"), /HTTPS/);
  assert.throws(() => validateInferenceUrl("https://user:pass@inference.example/v1"), /credentials/);
  assert.throws(() => validateInferenceUrl("https://inference.example/v1?token=x"), /query parameters/);
  assert.throws(() => validateInferenceUrl("https://metadata.google.internal"), /not permitted/);
});

test("inference endpoint safety rejects non-loopback private IP addresses", async () => {
  await assert.rejects(assertSafeInferenceUrl("https://192.168.1.10/v1"), /private IP address/);
  await assert.rejects(assertSafeInferenceUrl("https://100.64.0.1/v1"), /private IP address/);
  await assert.rejects(assertSafeInferenceUrl("https://[::ffff:7f00:1]/v1"), /private IP address/);
});

test("inference endpoint safety permits only explicitly trusted private inference hosts", async () => {
  const previous = process.env.MCP_AGENT_PRIVATE_INFERENCE_HOSTS;
  process.env.MCP_AGENT_PRIVATE_INFERENCE_HOSTS = "fortisai-llama-server-secondary.fortisai.local";
  try {
    const url = await assertSafeInferenceUrl("http://fortisai-llama-server-secondary.fortisai.local:8012/v1");
    assert.equal(url.hostname, "fortisai-llama-server-secondary.fortisai.local");
    assert.throws(() => validateInferenceUrl("http://untrusted.fortisai.local:8012/v1"), /not permitted|HTTPS/);
  } finally {
    if (previous === undefined) delete process.env.MCP_AGENT_PRIVATE_INFERENCE_HOSTS;
    else process.env.MCP_AGENT_PRIVATE_INFERENCE_HOSTS = previous;
  }
});

test("tool registry validates inputs and enforces capability authorization", async () => {
  let executions = 0;
  const registry = new ToolRegistry({ adminAuthKey: "admin" });
  registry.register(
    "unido_dataset_download_xls_prepare",
    { description: "Suspend", inputSchema: z.object({ carId: z.string() }) },
    async () => { executions += 1; return { ok: true }; },
    { requiresAuthorizationKey: true }
  );

  await assert.rejects(
    registry.invoke("unido_dataset_download_xls_prepare", { carId: "42" }, { identity: { scopes: [] } }),
    /not authorized/
  );
  await assert.rejects(
    registry.invoke("unido_dataset_download_xls_prepare", { carId: 42 }, { identity: { scopes: ["mcp:admin"] } }),
    /expected string/
  );
  await assert.rejects(
    registry.invoke("unido_dataset_download_xls_prepare", { carId: "42" }, { identity: { scopes: ["mcp:write"] } }),
    /requires mcp:admin/
  );
  assert.equal(executions, 0);

  registry.register(
    "service_read",
    { description: "Read", inputSchema: z.object({}) },
    async () => ({ apiKey: "never-expose", message: "Bearer abcdefghijklmnopqrstuvwxyz" })
  );
  const safeResult = await registry.invoke(
    "service_read",
    {},
    { identity: { scopes: ["mcp:invoke"] } }
  );
  assert.equal(safeResult.apiKey, "[REDACTED]");
  assert.notEqual(safeResult.message, "Bearer abcdefghijklmnopqrstuvwxyz");
  assert.ok(safeResult.message.length < "Bearer abcdefghijklmnopqrstuvwxyz".length);
});

test("agent configuration tools stay available without an enabled agent and mutations require the admin key", async () => {
  const previous = process.env.MCP_ADMIN_AUTH_KEY;
  process.env.MCP_ADMIN_AUTH_KEY = "admin-key";
  const calls = [];
  const agentService = {
    registry: new ToolRegistry(),
    scopeFromAuth: () => ({ tenantId: "tenant-a", principalType: "user", principalId: "user-a" }),
    async getConfig() { return { exists: false, enabled: false, revision: 0, config: null }; },
    async getConfigRow() { return null; },
    async writeConfig(_scope, input) { calls.push(input); return { revision: 1, enabled: input.enabled }; },
    async testConnection() { calls.push("testConnection"); return { ok: true }; },
    async submitGoal() { throw Object.assign(new Error("Agent execution is unavailable: configuration is missing or disabled"), { status: 503 }); }
  };
  const configStore = {
    defaultScope: { tenantId: "tenant-a", principalType: "user", principalId: "user-a" },
    normalizeScope: (scope) => resolveTenantPrincipalScope(scope, {
      defaultTenantId: "tenant-a",
      defaultPrincipalType: "user",
      defaultPrincipalId: "user-a"
    }),
    async listConfigs(_prefix, scope) { calls.push(scope); return []; }
  };
  const server = createMcpServer({
    name: "test-agent",
    version: "1.0.0",
    serviceClient: {},
    configStore,
    agentService
  });
  try {
    assert.ok(server._registeredTools.agent_config_get);
    assert.ok(server._registeredTools.agent_config_set);
    const denied = await server._registeredTools.agent_config_set.handler({
      config: validConfig,
      enabled: true,
      expectedRevision: 0
    });
    assert.equal(JSON.parse(denied.content[0].text).status, 401);
    const accepted = await server._registeredTools.agent_config_set.handler({
      config: validConfig,
      enabled: true,
      expectedRevision: 0,
      authorizationKey: "admin-key"
    });
    assert.equal(JSON.parse(accepted.content[0].text).ok, true);
    const wrongScope = await withAuthenticatedContext(
      { metadata: { tenantId: "tenant-a", userId: "user-a", scopes: ["mcp:invoke"] } },
      () => server._registeredTools.config_list.handler({ userId: "user-b" })
    );
    assert.equal(JSON.parse(wrongScope.content[0].text).status, 403);
    const unavailable = await server._registeredTools.agent_goal.handler({ goal: "run" });
    assert.equal(JSON.parse(unavailable.content[0].text).status, 503);
    assert.equal(calls.length, 1);
  } finally {
    if (previous === undefined) delete process.env.MCP_ADMIN_AUTH_KEY;
    else process.env.MCP_ADMIN_AUTH_KEY = previous;
  }
});

test("Vault token seed and lifecycle tools are admin-gated and redact tokens by default", async () => {
  const previous = process.env.MCP_ADMIN_AUTH_KEY;
  process.env.MCP_ADMIN_AUTH_KEY = "admin-key";
  let storedPath;
  let storedIndex;
  const vaultService = {
    async getSecret() { return null; },
    async setSecret(path, value) { storedPath = path; storedIndex = value; },
    async tokenLookupSelf() { return { auth: { client_token: "vault-secret-token", policies: ["default"] } }; },
    async tokenRenewSelf() { return { auth: { client_token: "renewed-secret-token", lease_duration: 60 } }; },
    async tokenCreate() { return { auth: { client_token: "created-secret-token", accessor: "accessor-1" } }; },
    async tokenRevoke(token) { assert.equal(token, "revoke-secret-token"); return { data: { revoked: true } }; },
    async tokenRevokeSelf() { return { data: { revoked: true } }; }
  };
  const server = createMcpServer({
    name: "unido-indstat-mcp",
    version: "1.0.0",
    serviceClient: {},
    configStore: { defaultScope: { tenantId: "tenant-a", principalType: "user", principalId: "user-a" } },
    agentService: {
      registry: new ToolRegistry(),
      scopeFromAuth: () => ({ tenantId: "tenant-a", principalType: "user", principalId: "user-a" }),
      async getConfig() { return { enabled: false }; }
    },
    vaultService
  });
  const call = async (name, args) => {
    const result = await server._registeredTools[name].handler(args);
    return JSON.parse(result.content[0].text);
  };
  try {
    assert.equal((await call("vault_seed_http_token", { tenantId: "tenant-a", authorizationKey: "wrong" })).status, 401);
    const bearer = await call("vault_seed_http_token", {
      tenantId: "tenant-a",
      userId: "user-a",
      authorizationKey: "admin-key"
    });
    assert.equal(bearer.ok, true);
    assert.ok(bearer.data.token);
    assert.equal(storedPath, "unido-indstat-mcp/http/auth/token-index");
    const bearerHash = Object.keys(storedIndex.tokens)[0];
    assert.equal(storedIndex.tokens[bearerHash].tokenId, bearer.data.tokenId);
    assert.equal(JSON.stringify(storedIndex).includes(bearer.data.token), false);
    const verifier = createVaultTokenVerifier({
      vaultService: { async getSecret() { return storedIndex; } },
      indexPath: storedPath,
      defaultUserId: "user-a",
      requiredScopes: ["mcp:invoke"],
      cacheTtlMs: 1,
      logger: { warn() {} }
    });
    const verified = await verifier.verify(bearer.data.token);
    assert.equal(verified.ok, true);
    assert.equal(verified.metadata.principalId, "user-a");

    const oauth = await call("vault_seed_oauth_token", {
      tenantId: "tenant-a",
      userId: "user-a",
      token: "oauth-secret-token",
      authorizationKey: "admin-key"
    });
    assert.equal(oauth.data.token, undefined);
    assert.equal(JSON.stringify(storedIndex).includes("oauth-secret-token"), false);

    const lookup = await call("token_lookup_self", { authorizationKey: "admin-key" });
    assert.equal(lookup.data.auth.client_token, "[REDACTED]");
    const renew = await call("token_renew_self", { authorizationKey: "admin-key" });
    assert.equal(renew.data.auth.client_token, "[REDACTED]");
    const explicit = await call("token_create", { authorizationKey: "admin-key", includeToken: true });
    assert.equal(explicit.data.clientToken, "created-secret-token");
    const revoked = await call("token_revoke", { authorizationKey: "admin-key", token: "revoke-secret-token" });
    assert.equal(revoked.data.data.revoked, true);
    assert.equal((await call("token_revoke_self", { authorizationKey: "admin-key" })).ok, true);
  } finally {
    if (previous === undefined) delete process.env.MCP_ADMIN_AUTH_KEY;
    else process.env.MCP_ADMIN_AUTH_KEY = previous;
  }
});

test("delegated tenancy and cross-user config scopes are separated and tenant-bounded", async () => {
  const previousMode = process.env.MCP_AUTHZ_MODE;
  process.env.MCP_AUTHZ_MODE = "oauth-scopes";
  const writes = [];
  const tenants = new Map();
  const users = new Map();
  const configStore = {
    defaultScope: { tenantId: "tenant-a", principalType: "user", principalId: "admin-a" },
    normalizeScope: (scope) => resolveTenantPrincipalScope(scope, {
      defaultTenantId: "tenant-a",
      defaultPrincipalType: "user",
      defaultPrincipalId: "default"
    }),
    async createTenant(tenantId, metadata, audit) {
      tenants.set(tenantId, { tenant_id: tenantId, active: true, metadata });
      return { tenant_id: tenantId, active: true, metadata, audit };
    },
    async getTenant(tenantId) { return tenants.get(tenantId) ?? null; },
    async listTenants() { return [...tenants.values()]; },
    async updateTenant(tenantId, update, audit) {
      const current = tenants.get(tenantId);
      if (!current) throw Object.assign(new Error("not found"), { status: 404 });
      const value = { ...current, ...update, audit };
      tenants.set(tenantId, value);
      return value;
    },
    async createPrincipal(scope, audit) {
      users.set(`${scope.tenantId}:${scope.principalId}`, { ...scope, active: true, audit });
      return users.get(`${scope.tenantId}:${scope.principalId}`);
    },
    async getPrincipal(scope) {
      return users.get(`${scope.tenantId}:${scope.principalId}`) ?? null;
    },
    async listPrincipals(tenantId) {
      return [...users.values()].filter((user) => user.tenantId === tenantId);
    },
    async updatePrincipal(scope, audit) {
      const value = { ...users.get(`${scope.tenantId}:${scope.principalId}`), ...scope, audit };
      users.set(`${scope.tenantId}:${scope.principalId}`, value);
      return value;
    },
    async assertActivePrincipal(scope) {
      if (!users.has(`${scope.tenantId}:${scope.principalId}`)) {
        throw Object.assign(new Error("Principal was not found"), { status: 404 });
      }
    }
  };
  const agentService = {
    registry: new ToolRegistry(),
    scopeFromAuth: () => ({ tenantId: "tenant-a", principalType: "user", principalId: "admin-a" }),
    async getConfig() { return { enabled: false, revision: 0 }; },
    async listUserConfigs(tenantId) { return [{ tenantId, userId: "user-a", revision: 1 }]; },
    async getConfigRow() { return { revision: 1, enabled: true, config: validConfig }; },
    async writeConfig(scope, input) {
      writes.push({ scope, input });
      return { revision: input.expectedRevision + 1, enabled: input.enabled };
    }
  };
  const server = createMcpServer({
    name: "delegated-admin-test",
    version: "1.0.0",
    serviceClient: {},
    configStore,
    agentService,
    vaultService: {}
  });
  const identity = (scopes, allowedTenantIds = ["tenant-a"]) => ({
    authMethod: "oauth2",
    tenantId: "tenant-a",
    principalType: "user",
    principalId: "admin-a",
    userId: "admin-a",
    allowedTenantIds,
    scopes
  });
  const call = async (name, args, scopes, allowedTenantIds) => {
    const result = await withAuthenticatedContext(
      { metadata: identity(scopes, allowedTenantIds), requestId: "request-admin" },
      () => server._registeredTools[name].handler(args)
    );
    return JSON.parse(result.content[0].text);
  };

  try {
    tenants.set("tenant-a", { tenant_id: "tenant-a", active: true, metadata: {} });
    users.set("tenant-a:user-a", { tenantId: "tenant-a", principalType: "user", principalId: "user-a", active: true });

    assert.equal(
      (await call("tenancy_user_get", { tenantId: "tenant-a", userId: "user-a" }, ["mcp:agent-config:admin"])).status,
      403
    );
    assert.equal(
      (await call("agent_config_user_get", { tenantId: "tenant-a", userId: "user-a" }, ["mcp:tenancy:admin"])).status,
      403
    );
    assert.equal(
      (await call("tenancy_user_get", { tenantId: "tenant-a", userId: "user-a" }, ["mcp:tenancy:admin"])).ok,
      true
    );
    assert.equal(
      (await call("agent_config_user_get", { tenantId: "tenant-a", userId: "user-a" }, ["mcp:agent-config:admin"])).ok,
      true
    );
    assert.equal(
      (await call("agent_config_user_get", { tenantId: "tenant-b", userId: "user-a" }, ["mcp:agent-config:admin"])).status,
      403
    );
    const delegated = await call("agent_config_user_set", {
      tenantId: "tenant-a",
      userId: "user-a",
      config: validConfig,
      enabled: true,
      expectedRevision: 0
    }, ["mcp:agent-config:admin"]);
    assert.equal(delegated.ok, true);
    assert.equal(writes[0].scope.principalId, "user-a");
    assert.equal(writes[0].input.audit.operation, "agent_config_user_set");
    assert.equal(writes[0].input.audit.requestId, "request-admin");

    assert.equal(
      (await call("tenancy_user_get", { tenantId: "tenant-b", userId: "user-a" }, ["mcp:tenancy:admin"])).status,
      403
    );
    assert.equal(
      (await call("tenancy_user_get", { tenantId: "tenant-b", userId: "user-a" }, ["mcp:admin"])).status,
      404
    );
  } finally {
    if (previousMode === undefined) delete process.env.MCP_AUTHZ_MODE;
    else process.env.MCP_AUTHZ_MODE = previousMode;
  }
});

function createA2AMock() {
  const tasks = new Map();
  const submissions = [];
  const scope = { tenantId: "tenant-a", principalType: "user", principalId: "user-a" };
  const agentService = {
    configStore: { normalizeScope: (value) => value },
    scopeFromAuth: () => scope,
    submitGoal: async (targetScope, goal, options) => {
      submissions.push({ targetScope, goal, options });
      const task = {
        id: options.taskId,
        contextId: options.contextId,
        status: { state: 1, timestamp: new Date().toISOString() },
        artifacts: [],
        history: [],
        metadata: undefined
      };
      tasks.set(task.id, task);
      return task;
    },
    getTask: async (_scope, taskId) => ({ task: tasks.get(taskId) }),
    cancelTask: async (_scope, taskId) => {
      const task = tasks.get(taskId);
      task.status.state = 5;
      return task;
    },
    createTaskStore: () => ({
      async save() {},
      async load(taskId) { return tasks.get(taskId); },
      async list() { return { tasks: [...tasks.values()], nextPageToken: "" }; }
    })
  };
  return { agentService, submissions };
}

test("A2A SDK card serialization and JSON-RPC goal submission use protocol structures", async () => {
  const { agentService, submissions } = createA2AMock();
  const a2a = createA2AService({
    agentService,
    mcpServerName: "test-agent",
    version: "1.0.0",
    publicUrl: "https://agent.example/a2a"
  });

  assert.equal(a2a.card.supportedInterfaces[0].protocolBinding, "JSONRPC");
  assert.ok(a2a.card.securitySchemes.bearerAuth.httpAuthSecurityScheme);
  const response = await a2a.handle({
    jsonrpc: "2.0",
    id: "request-1",
    method: "SendMessage",
    params: {
      message: {
        messageId: "message-1",
        contextId: "context-1",
        role: 1,
        parts: [{ text: "check service health" }],
        extensions: [],
        referenceTaskIds: []
      },
      configuration: { returnImmediately: true },
      metadata: { idempotencyKey: "dedupe-key" }
    }
  }, {
    identity: { tenantId: "tenant-a", userId: "user-a", scopes: ["mcp:invoke"] }
  });

  assert.equal(response.jsonrpc, "2.0");
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].goal, "check service health");
  assert.equal(submissions[0].options.idempotencyKey, "dedupe-key");
  const taskId = submissions[0].options.taskId;
  const status = await a2a.handle({
    jsonrpc: "2.0",
    id: "request-status",
    method: "GetTask",
    params: { id: taskId }
  }, {
    identity: { tenantId: "tenant-a", userId: "user-a", scopes: ["mcp:invoke"] }
  });
  assert.equal(status.result.id, taskId);
  const canceled = await a2a.handle({
    jsonrpc: "2.0",
    id: "request-cancel",
    method: "CancelTask",
    params: { id: taskId }
  }, {
    identity: { tenantId: "tenant-a", userId: "user-a", scopes: ["mcp:invoke"] }
  });
  assert.equal(canceled.result.status.state, "TASK_STATE_CANCELED");
});

test("A2A HTTP card is public while JSON-RPC tasks share HTTP bearer authentication", async () => {
  const { agentService } = createA2AMock();
  const a2aService = createA2AService({
    agentService,
    mcpServerName: "test-agent",
    version: "1.0.0",
    publicUrl: "http://127.0.0.1/a2a"
  });
  const http = createHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    healthPath: "/healthz",
    authMode: "token",
    authTokens: ["test-token"],
    trustedProxy: false,
    allowedOrigins: [],
    allowedIps: [],
    maxBodyBytes: 1024 * 1024,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 60,
    a2aService,
    a2aPath: "/a2a",
    a2aCardPath: "/.well-known/agent-card.json",
    createMcpServer: () => ({}),
    logger: { info() {}, warn() {}, error() {} }
  });
  await http.start();
  try {
    const address = http.address();
    const base = `http://127.0.0.1:${address.port}`;
    const card = await fetch(`${base}/.well-known/agent-card.json`);
    assert.equal(card.status, 200);
    assert.equal((await card.json()).name, "test-agent");

    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: "request-2",
      method: "SendMessage",
      params: {
        message: { messageId: "message-2", role: 1, parts: [{ text: "hello" }] },
        configuration: { returnImmediately: true }
      }
    });
    const unauthorized = await fetch(`${base}/a2a`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body
    });
    assert.equal(unauthorized.status, 401);
    const authorized = await fetch(`${base}/a2a`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-token"
      },
      body
    });
    assert.equal(authorized.status, 200);
    assert.equal((await authorized.json()).jsonrpc, "2.0");
  } finally {
    await http.close();
  }
});
