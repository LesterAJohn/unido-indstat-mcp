import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveNamespaceNames, redactObject, resolveTenantPrincipalScope,
  getAuthenticatedContext, withAuthenticatedContext
} from "../src/index.js";

test("runtime derives isolated service namespaces", () => {
  const names = deriveNamespaceNames("Example.Service-mcp");
  assert.equal(names.postgres, "example_service_mcp");
  assert.equal(names.pgBossSchema, "example_service_mcp_pgboss");
});

test("runtime normalizes account scope and propagates authenticated context", async () => {
  const scope = resolveTenantPrincipalScope({ tenantId: "Tenant A", accountId: "Account A" });
  assert.equal(scope.principalType, "account");
  await withAuthenticatedContext({ metadata: scope }, async () => {
    assert.equal(getAuthenticatedContext().metadata.accountId, "Account A");
  });
});

test("runtime redacts nested secrets", () => {
  assert.deepEqual(redactObject({ nested: { apiKey: "secret", value: "safe" } }), {
    nested: { apiKey: "[REDACTED]", value: "safe" }
  });
});
