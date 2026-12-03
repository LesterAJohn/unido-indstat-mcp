import assert from "node:assert/strict";
import test from "node:test";

import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";
import { createHttpMcpServer } from "../src/http/server.js";
import { createMcpServer } from "../src/mcp/server.js";

function createServiceClientMock() {
  return {
    getConnectionInfo() {
      return { baseUrl: "http://127.0.0.1:4000", authMode: "none" };
    },
    listKnownEndpoints() {
      return [];
    },
    async healthCheck() {
      return { status: 200, data: null };
    },
    async request(payload) {
      return {
        status: 200,
        ...payload
      };
    }
  };
}

function createTestServer({ maxBodyBytes = 1024 * 1024 } = {}) {
  const serviceClient = createServiceClientMock();
  return createHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    healthPath: "/healthz",
    authTokens: ["test-token"],
    trustedProxy: false,
    allowedOrigins: [],
    allowedIps: [],
    maxBodyBytes,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 60,
    createMcpServer: () =>
      createMcpServer({
        name: "unido-indstat-mcp",
        version: "0.1.0",
        serviceClient
      })
  });
}

function initializeRequestPayload() {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: {
        name: "test-client",
        version: "1.0.0"
      }
    }
  };
}

test("unauthorized HTTP request is rejected", async () => {
  const server = createTestServer();
  await server.start();

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify(initializeRequestPayload())
    });

    assert.equal(response.status, 401);
  } finally {
    await server.close();
  }
});

test("authorized HTTP MCP initialize call succeeds", async () => {
  const server = createTestServer();
  await server.start();

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer test-token"
      },
      body: JSON.stringify(initializeRequestPayload())
    });

    assert.equal(response.status, 200);
  } finally {
    await server.close();
  }
});

test("HTTP MCP endpoint serves the modern protocol and tools", async () => {
  const server = createTestServer();
  await server.start();

  const address = server.address();
  assert.ok(address && typeof address === "object");

  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } }
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${address.port}/mcp`),
    {
      authProvider: { token: async () => "test-token" }
    }
  );

  try {
    await client.connect(transport);

    assert.equal(client.getProtocolEra(), "modern");

    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "service_health_check"));

    const result = await client.callTool({
      name: "service_connection_info",
      arguments: {}
    });
    const payload = JSON.parse(result.content[0].text);

    assert.equal(payload.ok, true);
    assert.equal(payload.data.server.name, "unido-indstat-mcp");
  } finally {
    await client.close();
    await server.close();
  }
});

test("HTTP MCP endpoint serves legacy clients and tools", async () => {
  const server = createTestServer();
  await server.start();

  const address = server.address();
  assert.ok(address && typeof address === "object");

  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${address.port}/mcp`),
    { authProvider: { token: async () => "test-token" } }
  );

  try {
    await client.connect(transport);

    assert.equal(client.getProtocolEra(), "legacy");
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "service_health_check"));
  } finally {
    await client.close();
    await server.close();
  }
});

test("HTTP MCP endpoint rejects request bodies above the configured limit", async () => {
  const server = createTestServer({ maxBodyBytes: 16 });
  await server.start();

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-token"
      },
      body: "x".repeat(17)
    });

    assert.equal(response.status, 413);
  } finally {
    await server.close();
  }
});

test("health endpoint reports HTTP MCP status", async () => {
  const server = createTestServer();
  await server.start();

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    assert.equal(response.status, 200);

    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.status, 200);
    assert.equal(payload.transport, "http");
    assert.equal(payload.path, "/mcp");
  } finally {
    await server.close();
  }
});
