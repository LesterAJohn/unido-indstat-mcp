import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("manifest deploys an HTTP container with required OAuth secret", async () => {
  const manifest = await readFile(new URL("../mcpize.yaml", import.meta.url), "utf8");

  assert.match(manifest, /runtime: container/);
  assert.match(manifest, /dockerfile: Dockerfile/);
  assert.match(manifest, /type: http/);
  assert.match(manifest, /name: UPSTREAM_MCP_URL/);
  assert.match(manifest, /name: UPSTREAM_OAUTH_TOKEN/);
  assert.match(manifest, /required: true/);
  assert.doesNotMatch(manifest, /^pricing:/m);
});

test("documentation keeps x402 payout details deployment-specific", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /real EIP-55 payout wallet address/);
  assert.match(readme, /Do not invent a recipient wallet/);
  assert.match(readme, /mcpize publish --pricing/);
});
