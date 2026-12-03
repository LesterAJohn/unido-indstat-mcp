import assert from "node:assert/strict";
import test from "node:test";
import { createProxyServer } from "../src/server.js";
import { createUpstreamClient } from "../src/upstream.js";

function createTestConfig(overrides = {}) {
  return {
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    maxRequestBytes: 1024,
    maxResponseBytes: 4096,
    toolBilling: new Map([
      ["service_read", "service-read"],
      ["*", "tool-request"]
    ]),
    requireApifyUserId: false,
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

test("readiness responds without upstream access", async () => {
  let upstreamCalls = 0;
  await withServer({
    config: createTestConfig(),
    upstream: {
      async request() {
        upstreamCalls += 1;
      }
    },
    biller: { async charge() {} }
  }, async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { "x-apify-container-server-readiness-probe": "1" }
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "Ready\n");
    assert.equal(upstreamCalls, 0);
  });
});

test("charges the event selected by the called tool before responding", async () => {
  const charges = [];
  await withServer({
    config: createTestConfig(),
    upstream: {
      async request({ headers }) {
        assert.equal(headers["mcp-session-id"], "session-1");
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
    },
    biller: {
      async charge(value) {
        charges.push(value);
      }
    }
  }, async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-session-id": "session-1",
        "x-actor-request-id": "actor-request-1"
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
    assert.deepEqual(charges, [{
      requestId: "actor-request-1",
      charges: [{
        eventName: "service-read",
        count: 1,
        toolName: "service_read"
      }]
    }]);
  });
});

test("rejects a tool without a billing event before forwarding", async () => {
  let upstreamCalls = 0;
  await withServer({
    config: createTestConfig({
      toolBilling: new Map([["service_read", "service-read"]])
    }),
    upstream: {
      async request() {
        upstreamCalls += 1;
        return { status: 200, headers: new Headers(), body: null };
      }
    },
    biller: { async charge() {} }
  }, async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-actor-request-id": "actor-request-1"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "unknown_tool", arguments: {} }
      })
    });
    assert.equal(response.status, 400);
    assert.equal(upstreamCalls, 0);
  });
});

test("forwards upstream OAuth but not caller Apify authorization", async () => {
  let captured;
  const upstream = createUpstreamClient({
    url: new URL("https://mcp.example.test/mcp"),
    token: "upstream-secret",
    timeoutMs: 1000,
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return new Response("{}", {
        status: 200,
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "upstream-session"
        }
      });
    }
  });

  const result = await upstream.request({
    method: "POST",
    headers: {
      authorization: "Bearer caller-apify-token",
      "content-type": "application/json",
      "mcp-session-id": "session-1",
      "x-actor-request-id": "actor-request-1",
      "x-apify-user-id": "apify-user-1"
    },
    body: Buffer.from("{}")
  });

  assert.equal(captured.options.headers.get("authorization"), "Bearer upstream-secret");
  assert.equal(captured.options.headers.get("mcp-session-id"), "session-1");
  assert.equal(captured.options.headers.get("x-actor-request-id"), "actor-request-1");
  assert.equal(captured.options.headers.has("x-apify-user-id"), false);
  assert.equal(result.headers.get("mcp-session-id"), "upstream-session");
});

test("forwards normalized trusted identity only with a bootstrap token", async () => {
  let captured;
  const upstream = createUpstreamClient({
    url: new URL("https://mcp.example.test/mcp"),
    token: "upstream-secret",
    proxyBootstrapToken: "proxy-secret",
    timeoutMs: 1000,
    fetchImpl: async (_url, options) => {
      captured = options;
      return new Response(null, { status: 204 });
    }
  });

  await upstream.request({
    method: "POST",
    headers: {
      "x-apify-user-id": "apify-user-1",
      "x-mcp-proxy-user-id": "spoofed"
    },
    body: Buffer.from("{}")
  });

  assert.equal(captured.headers.get("x-mcp-proxy-platform"), "apify");
  assert.equal(captured.headers.get("x-mcp-proxy-user-id"), "apify-user-1");
  assert.equal(captured.headers.get("x-mcp-proxy-token"), "proxy-secret");
  assert.equal(captured.headers.has("x-apify-user-id"), false);
});

test("rejects upstream redirects", async () => {
  const upstream = createUpstreamClient({
    url: new URL("https://mcp.example.test/mcp"),
    token: "upstream-secret",
    timeoutMs: 1000,
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: "https://evil.example.test/" }
    })
  });

  await assert.rejects(
    upstream.request({ method: "GET", headers: {} }),
    (error) => error.status === 502 && /redirects/.test(error.message)
  );
});
