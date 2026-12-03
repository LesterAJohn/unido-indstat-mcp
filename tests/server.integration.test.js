import assert from "node:assert/strict";
import test from "node:test";

import { createMcpServer } from "../src/mcp/server.js";

function setEnv(updates) {
  const previous = {};
  for (const [key, value] of Object.entries(updates)) {
    previous[key] = process.env[key];
    if (value === undefined || value === null) {
      delete process.env[key];
    } else {
      process.env[key] = String(value);
    }
  }

  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

function createServiceClientMock() {
  const calls = {
    request: 0
  };

  const client = {
    getConnectionInfo() {
      return {
        baseUrl: "https://stat.unido.org/portal",
        authMode: "none"
      };
    },
    listKnownEndpoints() {
      return [{ method: "GET", path: "/countryProfile/countries" }];
    },
    async healthCheck() {
      return { status: 200, data: null };
    },
    async request(payload) {
      calls.request += 1;
      return {
        status: 200,
        ...payload
      };
    }
  };

  return { client, calls };
}

async function invokeTool(server, name, args = {}) {
  const registeredTools = server._registeredTools;
  assert.ok(registeredTools[name], `Expected tool ${name} to be registered`);
  const result = await registeredTools[name].handler(args);
  const payload = JSON.parse(result.content[0].text);
  return { result, payload };
}

test("service_health_check returns ok", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { client } = createServiceClientMock();
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });

    const { payload } = await invokeTool(server, "service_health_check");

    assert.equal(payload.ok, true);
    assert.equal(payload.status, 200);
    assert.equal(payload.data.status, 200);
  } finally {
    restoreEnv();
  }
});

test("mutating service tools require authorizationKey when admin key is configured", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "super-secret" });

  try {
    const { client, calls } = createServiceClientMock();
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });

    const unauthorized = await invokeTool(server, "unido_dataset_download_xls_prepare", {
      body: { datasetId: 1 }
    });
    assert.equal(unauthorized.result.isError, true);
    assert.equal(unauthorized.payload.status, 401);

    const authorized = await invokeTool(server, "unido_dataset_download_xls_prepare", {
      body: { datasetId: 1 },
      authorizationKey: "super-secret"
    });
    assert.equal(authorized.payload.ok, true);
    assert.equal(calls.request, 1);

    const readWithoutKey = await invokeTool(server, "unido_country_profile_countries", {});
    assert.equal(readWithoutKey.payload.ok, true);

    const genericUnauthorized = await invokeTool(server, "service_api_request", {
      method: "POST",
      path: "/dataset/download/xls/prepare"
    });
    assert.equal(genericUnauthorized.result.isError, true);
    assert.equal(genericUnauthorized.payload.status, 401);

    const genericAuthorized = await invokeTool(server, "service_api_request", {
      method: "POST",
      path: "/dataset/download/xls/prepare",
      authorizationKey: "super-secret"
    });
    assert.equal(genericAuthorized.payload.ok, true);
    assert.equal(calls.request, 3);
  } finally {
    restoreEnv();
  }
});

test("service_query_suggestion returns tool schemas and recommended flow", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { client } = createServiceClientMock();
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });

    const { payload } = await invokeTool(server, "service_query_suggestion", {
      intent: "discover available endpoints and then read a country profile",
      method: "get",
      path: "countryProfile/{countryCode}"
    });

    assert.equal(payload.ok, true);
    assert.equal(payload.status, 200);
    assert.equal(Array.isArray(payload.data.recommendedOrder), true);
    assert.equal(Array.isArray(payload.data.toolSchemas), true);
    assert.equal(payload.data.summary.operationIsMutating, false);

    const recommendedTools = payload.data.recommendedOrder.map((item) => item.tool);
    assert.ok(recommendedTools.includes("service_connection_info"));
    assert.ok(recommendedTools.includes("service_health_check"));
    assert.ok(recommendedTools.includes("service_list_endpoints"));
    assert.ok(recommendedTools.includes("unido_operation_schema"));
    assert.ok(recommendedTools.includes("unido_country_profile_by_country_code"));

    const schemaTools = payload.data.toolSchemas.map((item) => item.name);
    assert.ok(schemaTools.includes("service_connection_info"));
    assert.ok(schemaTools.includes("service_scope_info"));
    assert.ok(schemaTools.includes("service_list_endpoints"));
    assert.ok(schemaTools.includes("service_health_check"));
    assert.ok(schemaTools.includes("unido_operation_schema"));
    assert.ok(schemaTools.includes("unido_dataset_get_data"));
    assert.ok(schemaTools.includes("unido_dataset_download_xls_prepare"));
    assert.ok(schemaTools.includes("unido_sdmx_data_by_flow_id_by_version_by_key"));
    assert.ok(schemaTools.includes("service_api_request"));
    assert.ok(schemaTools.includes("agent_credential_set"));
  } finally {
    restoreEnv();
  }
});

test("service_query_suggestion flags mutating operations when admin auth is enabled", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "super-secret" });

  try {
    const { client } = createServiceClientMock();
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });

    const { payload } = await invokeTool(server, "service_query_suggestion", {
      operationType: "mutate",
      method: "post",
      path: "/dataset/download/csv/prepare"
    });

    assert.equal(payload.ok, true);
    assert.equal(payload.data.summary.operationIsMutating, true);
    assert.equal(payload.data.summary.adminAuthorizationKeyRequired, true);
  } finally {
    restoreEnv();
  }
});
