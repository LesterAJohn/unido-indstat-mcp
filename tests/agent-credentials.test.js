import assert from "node:assert/strict";
import test from "node:test";

import { createMcpServer } from "../src/mcp/server.js";
import { ToolRegistry } from "../src/agent/toolRegistry.js";
import { resolveTenantPrincipalScope } from "../src/config/scope.js";

function inMemoryVault() {
  const secrets = new Map();
  return {
    secrets,
    async getSecret(path) {
      if (!secrets.has(path)) {
        throw Object.assign(new Error("not found"), { statusCode: 404 });
      }
      return structuredClone(secrets.get(path));
    },
    async setSecret(path, value) {
      secrets.set(path, structuredClone(value));
    },
    async deleteSecret(path) {
      secrets.delete(path);
    }
  };
}

function buildServer(vaultService) {
  const configStore = {
    defaultScope: { tenantId: "tenant-a", principalType: "user", principalId: "user-a" },
    normalizeScope: (scope) => resolveTenantPrincipalScope(scope, {
      defaultTenantId: "tenant-a",
      defaultPrincipalType: "user",
      defaultPrincipalId: "user-a"
    }),
    async assertActivePrincipal() {}
  };
  const agentService = {
    registry: new ToolRegistry(),
    scopeFromAuth: () => ({ tenantId: "tenant-a", principalType: "user", principalId: "user-a" }),
    async getConfig() { return { exists: false, enabled: false, revision: 0, config: null }; },
    async getConfigRow() { return null; }
  };
  return createMcpServer({
    name: "unido-indstat-mcp",
    version: "0.1.0",
    serviceClient: { getConnectionInfo: () => ({}), listKnownEndpoints: () => [] },
    configStore,
    vaultService,
    agentService
  });
}

async function invoke(server, name, args = {}) {
  const result = await server._registeredTools[name].handler(args);
  return { result, payload: JSON.parse(result.content[0].text) };
}

test("inference credential lifecycle tools are admin-gated, scoped, and never return secrets", async () => {
  const previous = process.env.MCP_ADMIN_AUTH_KEY;
  process.env.MCP_ADMIN_AUTH_KEY = "admin-key";
  try {
    const vault = inMemoryVault();
    const server = buildServer(vault);

    for (const toolName of [
      "agent_credential_set",
      "agent_credential_rotate",
      "agent_credential_delete",
      "agent_credential_inspect"
    ]) {
      assert.ok(server._registeredTools[toolName], `missing ${toolName}`);
    }

    // Unauthorized mutation fails closed.
    const denied = await invoke(server, "agent_credential_set", {
      name: "openai",
      apiKey: "super-secret-value"
    });
    assert.equal(denied.result.isError, true);
    assert.equal(denied.payload.status, 401);
    assert.equal(vault.secrets.size, 0);

    // Create.
    const created = await invoke(server, "agent_credential_set", {
      name: "openai",
      apiKey: "super-secret-value",
      authorizationKey: "admin-key"
    });
    assert.equal(created.payload.status, 201);
    assert.equal(created.payload.data.created, true);
    assert.equal(created.payload.data.credentialRef, "inference/tenant-a/user/user-a/openai");
    assert.equal(created.payload.data.version, 1);
    assert.ok(!JSON.stringify(created.payload).includes("super-secret-value"));

    const storedPath = [...vault.secrets.keys()][0];
    assert.match(storedPath, /^unido-indstat-mcp\/inference\/tenant-a\/user\/user-a\/openai$/);

    // Inspect returns metadata only.
    const inspected = await invoke(server, "agent_credential_inspect", {
      name: "openai",
      authorizationKey: "admin-key"
    });
    assert.equal(inspected.payload.data.secretConfigured, true);
    assert.ok(!JSON.stringify(inspected.payload).includes("super-secret-value"));

    // Rotate replaces the secret and bumps the version.
    const rotated = await invoke(server, "agent_credential_rotate", {
      name: "openai",
      apiKey: "rotated-secret-value",
      authorizationKey: "admin-key"
    });
    assert.equal(rotated.payload.data.version, 2);
    assert.equal(vault.secrets.get(storedPath).apiKey, "rotated-secret-value");
    assert.ok(!JSON.stringify(rotated.payload).includes("rotated-secret-value"));

    // Rotating a missing credential fails with 404.
    const missingRotate = await invoke(server, "agent_credential_rotate", {
      name: "absent",
      apiKey: "value",
      authorizationKey: "admin-key"
    });
    assert.equal(missingRotate.payload.status, 404);

    // Delete removes the Vault entry; inspect then returns 404.
    const deleted = await invoke(server, "agent_credential_delete", {
      name: "openai",
      authorizationKey: "admin-key"
    });
    assert.equal(deleted.payload.data.deleted, true);
    assert.equal(vault.secrets.size, 0);

    const gone = await invoke(server, "agent_credential_inspect", {
      name: "openai",
      authorizationKey: "admin-key"
    });
    assert.equal(gone.payload.status, 404);
  } finally {
    if (previous === undefined) delete process.env.MCP_ADMIN_AUTH_KEY;
    else process.env.MCP_ADMIN_AUTH_KEY = previous;
  }
});
