import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";

function validEnv(overrides = {}) {
  return {
    UPSTREAM_MCP_URL: "https://mcp.example.com/mcp",
    UPSTREAM_OAUTH_TOKEN: "oauth-secret",
    ACTOR_RUN_ID: "run-1",
    APIFY_TOKEN: "apify-secret",
    ...overrides
  };
}

test("loads a valid Apify proxy configuration", () => {
  const config = loadConfig(validEnv({
    MCP_PROXY_TOOL_BILLING: JSON.stringify({
      "service_read": "service-read",
      "*": "tool-request"
    })
  }));

  assert.equal(config.upstreamUrl.href, "https://mcp.example.com/mcp");
  assert.equal(config.toolBilling.get("service_read"), "service-read");
  assert.equal(config.toolBilling.get("*"), "tool-request");
  assert.equal(config.billingEnabled, true);
  assert.equal(config.requireApifyUserId, true);
  assert.equal(config.proxyBootstrapToken, "");
});

test("rejects unsafe upstream URLs", () => {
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
});

test("rejects invalid tool billing maps", () => {
  assert.throws(
    () => loadConfig(validEnv({ MCP_PROXY_TOOL_BILLING: "[]" })),
    /must be an object/
  );
  assert.throws(
    () => loadConfig(validEnv({ MCP_PROXY_TOOL_BILLING: "{}" })),
    /at least one/
  );
  assert.throws(
    () => loadConfig(validEnv({
      MCP_PROXY_TOOL_BILLING: JSON.stringify({ "unsafe/tool": "not a valid event" })
    })),
    /event names/
  );
});

test("local unbilled mode must be explicit", () => {
  assert.throws(
    () => loadConfig(validEnv({ ACTOR_RUN_ID: "", APIFY_TOKEN: "" })),
    /ALLOW_UNBILLED_LOCAL/
  );

  const config = loadConfig(validEnv({
    ACTOR_RUN_ID: "",
    APIFY_TOKEN: "",
    APIFY_PROXY_ALLOW_UNBILLED_LOCAL: "true"
  }));
  assert.equal(config.billingEnabled, false);
  assert.equal(config.requireApifyUserId, false);
  assert.equal(config.proxyBootstrapToken, "");
});

test("supports opt-in proxy bootstrap credentials", () => {
  const config = loadConfig(validEnv({
    UPSTREAM_PROXY_BOOTSTRAP_TOKEN: "proxy-secret"
  }));
  assert.equal(config.proxyBootstrapToken, "proxy-secret");
});
