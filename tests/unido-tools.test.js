import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import test from "node:test";

import { createMcpServer } from "../src/mcp/server.js";
import {
  UNIDO_INVENTORY,
  UNIDO_OPERATIONS,
  getUnidoOperationByToolName
} from "../src/services/unidoOperations.js";
import {
  buildExampleArguments,
  buildOperationInputSchema,
  UNIDO_TOOL_CATALOG
} from "../src/mcp/unidoTools.js";
import { UnidoServiceClient, fillPathTemplate } from "../src/services/unidoService.js";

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

async function invokeTool(server, name, args = {}) {
  const registeredTools = server._registeredTools;
  assert.ok(registeredTools[name], `Expected tool ${name} to be registered`);
  const result = await registeredTools[name].handler(args);
  const payload = JSON.parse(result.content[0].text);
  return { result, payload };
}

function stubClient() {
  const calls = [];
  return {
    calls,
    getConnectionInfo: () => ({ baseUrl: "https://stat.unido.org/portal", authMode: "none" }),
    listKnownEndpoints: () => [],
    async healthCheck() {
      return { ok: true, status: 200 };
    },
    async executeOperation(operation, args) {
      calls.push({ operation, args });
      return { status: 200, toolName: operation.toolName, ...args };
    },
    async request(payload) {
      calls.push({ payload });
      return { status: 200, ...payload };
    }
  };
}

test("inventory check passes against committed inventory outputs", () => {
  const output = execFileSync(process.execPath, ["scripts/inventory-check.js"], {
    encoding: "utf8"
  });
  assert.match(output, /Inventory check passed/);
});

test("every documented UNIDO operation has a dedicated registered MCP tool", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });
  try {
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: stubClient()
    });
    const registered = new Set(Object.keys(server._registeredTools));

    assert.equal(UNIDO_OPERATIONS.length, UNIDO_INVENTORY.counts.total);
    assert.ok(UNIDO_OPERATIONS.length >= 49, "expected at least 49 documented operations");
    for (const operation of UNIDO_OPERATIONS) {
      assert.ok(
        registered.has(operation.toolName),
        `Missing dedicated tool for ${operation.method} ${operation.path} (${operation.toolName})`
      );
    }

    // Catalog entries exist for every operation with matching classification flags.
    const catalogByName = new Map(UNIDO_TOOL_CATALOG.map((entry) => [entry.name, entry]));
    for (const operation of UNIDO_OPERATIONS) {
      const entry = catalogByName.get(operation.toolName);
      assert.ok(entry, `Missing catalog entry for ${operation.toolName}`);
      assert.equal(entry.requiresAuthorizationKey, operation.classification !== "read-only");
    }
  } finally {
    restoreEnv();
  }
});

test("operation examples from discovery tooling are schema-valid and never executed", async () => {
  for (const operation of UNIDO_OPERATIONS) {
    const schema = buildOperationInputSchema(operation);
    const example = buildExampleArguments(operation);
    const parsed = schema.safeParse(example);
    assert.equal(
      parsed.success,
      true,
      `Example for ${operation.toolName} is not schema-valid: ${JSON.stringify(parsed.error?.issues)}`
    );
  }

  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });
  try {
    const client = stubClient();
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });
    const { payload } = await invokeTool(server, "unido_operation_schema", {
      toolName: "unido_dataset_get_data"
    });
    assert.equal(payload.ok, true);
    assert.equal(payload.data.operation.method, "POST");
    assert.equal(payload.data.operation.path, "/dataset/getData");
    assert.equal(payload.data.exampleCall.tool, "unido_dataset_get_data");
    assert.equal(client.calls.length, 0, "schema discovery must not execute the operation");

    const byPath = await invokeTool(server, "unido_operation_schema", {
      method: "GET",
      path: "/sdg/{countryCode}"
    });
    assert.equal(byPath.payload.data.operation.toolName, "unido_sdg_by_country_code");

    const missing = await invokeTool(server, "unido_operation_schema", {
      toolName: "unido_not_a_real_tool"
    });
    assert.equal(missing.result.isError, true);
    assert.equal(missing.payload.status, 404);
  } finally {
    restoreEnv();
  }
});

test("read-only tools pass path/query/body to the service client without admin checks", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "configured-key" });
  try {
    const client = stubClient();
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });

    const sdmx = await invokeTool(server, "unido_sdmx_data_by_flow_id_by_version_by_key", {
      flowId: "INDSTAT2",
      version: "1.0",
      key: "A.AUT.01",
      startPeriod: "2015",
      endPeriod: "2020"
    });
    assert.equal(sdmx.payload.ok, true);
    const call = client.calls.at(-1);
    assert.deepEqual(call.args.pathParams, { flowId: "INDSTAT2", version: "1.0", key: "A.AUT.01" });
    assert.deepEqual(call.args.query, { startPeriod: "2015", endPeriod: "2020" });

    const postQuery = await invokeTool(server, "unido_dataset_get_data", {
      body: { datasetId: 1, countryCode: "AUT", variableCode: "04", periods: ["2020"] }
    });
    assert.equal(postQuery.payload.ok, true);
    assert.deepEqual(client.calls.at(-1).args.body, {
      datasetId: 1,
      countryCode: "AUT",
      variableCode: "04",
      periods: ["2020"]
    });
  } finally {
    restoreEnv();
  }
});

test("mutating export-prepare tools enforce admin authorization", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "configured-key" });
  try {
    const client = stubClient();
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });

    for (const toolName of ["unido_dataset_download_xls_prepare", "unido_dataset_download_csv_prepare"]) {
      const operation = getUnidoOperationByToolName(toolName);
      assert.equal(operation.classification, "mutating");

      const denied = await invokeTool(server, toolName, { body: { datasetId: 1 } });
      assert.equal(denied.result.isError, true);
      assert.equal(denied.payload.status, 401);

      const wrongKey = await invokeTool(server, toolName, {
        body: { datasetId: 1 },
        authorizationKey: "wrong"
      });
      assert.equal(wrongKey.result.isError, true);
      assert.equal(wrongKey.payload.status, 401);

      const allowed = await invokeTool(server, toolName, {
        body: { datasetId: 1 },
        authorizationKey: "configured-key"
      });
      assert.equal(allowed.payload.ok, true);
    }
  } finally {
    restoreEnv();
  }
});

test("UnidoServiceClient fills path templates with URL encoding and validates inputs", () => {
  assert.equal(
    fillPathTemplate("/sdmx/data/UNIDO/{flowId}/{version}/{key}", {
      flowId: "INDSTAT 2",
      version: "1.0",
      key: "A/B"
    }),
    "/sdmx/data/UNIDO/INDSTAT%202/1.0/A%2FB"
  );
  assert.throws(
    () => fillPathTemplate("/sdg/{countryCode}", {}),
    /Missing required path parameter: countryCode/
  );
});

test("UnidoServiceClient executes operations against a mocked upstream with retries and timeouts", async (t) => {
  let healthHits = 0;
  let flaky = 0;
  const upstream = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/portal/countryProfile/countries") {
      healthHits += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ countries: [{ code: "AUT" }] }));
      return;
    }
    if (url.pathname === "/portal/sdg/AUT") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ countryCode: "AUT", query: url.search }));
      return;
    }
    if (url.pathname === "/portal/flaky") {
      flaky += 1;
      if (flaky < 2) {
        response.statusCode = 503;
        response.end("unavailable");
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ recovered: true }));
      return;
    }
    if (url.pathname === "/portal/dataset/getData" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ echo: JSON.parse(body) }));
      });
      return;
    }
    if (url.pathname === "/portal/slow") {
      setTimeout(() => response.end("late"), 1000);
      return;
    }
    response.statusCode = 404;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ message: "not found" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/portal`;

  const client = new UnidoServiceClient({
    baseUrl,
    timeoutMs: 250,
    maxRetries: 2,
    retryDelayMs: 10,
    operations: UNIDO_OPERATIONS
  });

  const health = await client.healthCheck();
  assert.equal(health.ok, true);
  assert.equal(health.probePath, "/countryProfile/countries");
  assert.equal(healthHits, 1);

  const sdg = await client.executeOperation(
    getUnidoOperationByToolName("unido_sdg_by_country_code"),
    { pathParams: { countryCode: "AUT" } }
  );
  assert.equal(sdg.status, 200);
  assert.equal(sdg.data.countryCode, "AUT");

  const posted = await client.executeOperation(
    getUnidoOperationByToolName("unido_dataset_get_data"),
    { body: { datasetId: 1, countryCode: "AUT", variableCode: "04" } }
  );
  assert.deepEqual(posted.data.echo, { datasetId: 1, countryCode: "AUT", variableCode: "04" });

  const recovered = await client.request({ method: "GET", path: "/flaky" });
  assert.equal(recovered.data.recovered, true);
  assert.equal(recovered.attempts, 2);

  await assert.rejects(
    client.request({ method: "GET", path: "/missing" }),
    (error) => error.status === 404
  );

  const slowClient = new UnidoServiceClient({
    baseUrl,
    timeoutMs: 100,
    maxRetries: 0,
    retryDelayMs: 1,
    operations: []
  });
  await assert.rejects(
    slowClient.request({ method: "GET", path: "/slow" }),
    (error) => error.status === 504 && /timed out/.test(error.message)
  );

  assert.deepEqual(
    client.listKnownEndpoints().map((endpoint) => endpoint.toolName).slice(0, 1),
    [UNIDO_OPERATIONS[0].toolName]
  );
});

test("service_list_endpoints and connection info surface UNIDO coverage through the server", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });
  try {
    const client = new UnidoServiceClient({
      baseUrl: "https://stat.unido.org/portal",
      operations: UNIDO_OPERATIONS
    });
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: client
    });

    const endpoints = await invokeTool(server, "service_list_endpoints", {});
    assert.equal(endpoints.payload.ok, true);
    assert.equal(endpoints.payload.data.endpoints.length, UNIDO_OPERATIONS.length);

    const info = await invokeTool(server, "service_connection_info", {});
    assert.equal(info.payload.data.service.baseUrl, "https://stat.unido.org/portal");
    assert.equal(info.payload.data.service.authMode, "none");
  } finally {
    restoreEnv();
  }
});
