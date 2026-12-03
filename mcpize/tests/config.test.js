import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";

function validEnv(overrides = {}) {
  return {
    PORT: "8080",
    UPSTREAM_MCP_URL: "https://mcp.example.com/mcp",
    UPSTREAM_OAUTH_TOKEN: "oauth-secret",
    ...overrides
  };
}

test("loads the MCPize deployment configuration", () => {
  const config = loadConfig(validEnv());
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.port, 8080);
  assert.equal(config.healthPath, "/health");
  assert.equal(config.mcpPath, "/mcp");
  assert.equal(config.forwardMcpizeIdentity, false);
  assert.equal(config.proxyBootstrapToken, "");
  assert.equal(config.requireMcpizeUserId, false);
});

test("supports explicit trusted identity forwarding", () => {
  const config = loadConfig(validEnv({
    FORWARD_MCPIZE_IDENTITY: "true",
    UPSTREAM_PROXY_BOOTSTRAP_TOKEN: "proxy-secret"
  }));
  assert.equal(config.forwardMcpizeIdentity, true);
  assert.equal(config.proxyBootstrapToken, "proxy-secret");
  assert.equal(config.requireMcpizeUserId, true);
});

test("rejects unsafe upstream URLs and malformed booleans", () => {
  assert.throws(
    () => loadConfig(validEnv({ UPSTREAM_MCP_URL: "http://mcp.example.com/mcp" })),
    /HTTPS/
  );
  assert.throws(
    () => loadConfig(validEnv({ UPSTREAM_MCP_URL: "https://user:pass@mcp.example.com/mcp" })),
    /embedded credentials/
  );
  assert.throws(
    () => loadConfig(validEnv({ UPSTREAM_MCP_URL: "https://mcp.example.com/mcp#token" })),
    /fragment/
  );
  assert.throws(
    () => loadConfig(validEnv({ FORWARD_MCPIZE_IDENTITY: "yes" })),
    /true or false/
  );
});

test("requires upstream OAuth configuration", () => {
  assert.throws(
    () => loadConfig(validEnv({ UPSTREAM_OAUTH_TOKEN: "" })),
    /UPSTREAM_OAUTH_TOKEN is required/
  );
});
