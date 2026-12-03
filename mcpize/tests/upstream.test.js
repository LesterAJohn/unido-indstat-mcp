import assert from "node:assert/strict";
import test from "node:test";
import { createUpstreamClient } from "../src/upstream.js";

test("uses upstream OAuth and preserves only MCP protocol headers", async () => {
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
      authorization: "Bearer mcpize-gateway-token",
      "content-type": "application/json",
      "mcp-session-id": "session-1",
      "x-mcpize-user-id": "user-1",
      "x-client-secret": "do-not-forward"
    },
    body: Buffer.from("{}")
  });

  assert.equal(captured.options.headers.get("authorization"), "Bearer upstream-secret");
  assert.equal(captured.options.headers.get("mcp-session-id"), "session-1");
  assert.equal(captured.options.headers.has("x-mcpize-user-id"), false);
  assert.equal(captured.options.headers.has("x-client-secret"), false);
  assert.equal(result.headers.get("mcp-session-id"), "upstream-session");
});

test("forwards MCPize identity only when explicitly enabled", async () => {
  let captured;
  const upstream = createUpstreamClient({
    url: new URL("https://mcp.example.test/mcp"),
    token: "upstream-secret",
    timeoutMs: 1000,
    forwardMcpizeIdentity: true,
    fetchImpl: async (_url, options) => {
      captured = options;
      return new Response(null, { status: 204 });
    }
  });

  await upstream.request({
    method: "GET",
    headers: {
      "x-mcpize-user-id": "user-1",
      "x-mcpize-server-id": "server-1",
      "x-mcpize-subscription-id": "subscription-1"
    }
  });

  assert.equal(captured.headers.get("x-mcpize-user-id"), "user-1");
  assert.equal(captured.headers.get("x-mcpize-server-id"), "server-1");
  assert.equal(captured.headers.get("x-mcpize-subscription-id"), "subscription-1");
});

test("forwards normalized trusted proxy identity with bootstrap configuration", async () => {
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
    method: "GET",
    headers: {
      "x-mcpize-user-id": "user-1",
      "x-mcp-proxy-user-id": "spoofed"
    }
  });

  assert.equal(captured.headers.get("x-mcp-proxy-platform"), "mcpize");
  assert.equal(captured.headers.get("x-mcp-proxy-user-id"), "user-1");
  assert.equal(captured.headers.get("x-mcp-proxy-token"), "proxy-secret");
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
