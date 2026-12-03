import assert from "node:assert/strict";
import test from "node:test";
import * as runtime from "@fortisai/mcp-runtime";
import * as agentRuntime from "@fortisai/mcp-agent-runtime";
import { assertReferencePackageContracts } from "@fortisai/mcp-conformance";
import { deriveNamespaceNames as compatibilityNamespace } from "../src/config/namespace.js";
import { redactText as compatibilityRedactText } from "../src/services/security.js";

test("workspace packages expose the reference contracts", () => {
  const contracts = assertReferencePackageContracts(runtime, agentRuntime);
  assert.equal(contracts.runtime.exports.length, 8);
  assert.equal(contracts.agentRuntime.exports.length, 3);
});

test("documented source paths remain compatible with earlier skeleton revisions", () => {
  assert.equal(compatibilityNamespace("example-mcp").postgres, "example_mcp");
  assert.equal(compatibilityRedactText("Bearer secret-value"), "Bearer [REDACTED]");
});
