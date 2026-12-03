import assert from "node:assert/strict";
import test from "node:test";
import { createProxyServer } from "../src/server.js";

function testConfig(overrides = {}) {
  return {
    host: "127.0.0.1",
    port: 0,
    healthPath: "/health",
    mcpPath: "/mcp",
    maxRequestBytes: 1024,
    maxResponseBytes: 4096,
    ...overrides
  };
}

async function withServer(options, operation) {
  const server = createProxyServer({
    ...options,
    logger: { error() {} }
  });
  await server.start();
  try {
    await operation(server.address().port);
  } finally {
    await server.close();
  }
}

test("serves MCPize health without calling upstream", async () => {
  let upstreamCalls = 0;
  await withServer({
    config: testConfig(),
    upstream: {
      async request() {
        upstreamCalls += 1;
      }
    }
  }, async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "healthy",
      upstreamConfigured: true
    });
    assert.equal(upstreamCalls, 0);
  });
});

test("proxies MCP requests and session headers", async () => {
  await withServer({
    config: testConfig(),
    upstream: {
      async request({ method, headers, body }) {
        assert.equal(method, "POST");
        assert.equal(headers["mcp-session-id"], "session-1");
        assert.match(body.toString("utf8"), /tools\/call/);
        return {
          status: 200,
          headers: new Headers({
            "content-type": "application/json",
            "mcp-session-id": "session-1"
          }),
          body: ReadableStream.from([
            Buffer.from(JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { content: [] }
            }))
          ])
        };
      }
    }
  }, async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-session-id": "session-1"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "service_read", arguments: {} }
      })
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), "session-1");
  });
});

test("rejects oversized requests before forwarding", async () => {
  let upstreamCalls = 0;
  await withServer({
    config: testConfig({ maxRequestBytes: 16 }),
    upstream: {
      async request() {
        upstreamCalls += 1;
      }
    }
  }, async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(17)
    });
    assert.equal(response.status, 413);
    assert.equal(upstreamCalls, 0);
  });
});
