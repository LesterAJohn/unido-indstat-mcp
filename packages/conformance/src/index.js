export const CORE_RUNTIME_EXPORTS = Object.freeze([
  "deriveNamespaceNames",
  "normalizeMcpServerName",
  "normalizeVaultNamespace",
  "resolveTenantPrincipalScope",
  "withAuthenticatedContext",
  "getAuthenticatedContext",
  "redactObject",
  "redactText"
]);

export const AGENT_RUNTIME_EXPORTS = Object.freeze([
  "AGENT_RUNTIME_CAPABILITIES",
  "resolveAgentRuntimeProfile",
  "assertAgentWorkerReady"
]);

export function assertModuleExports(module, requiredExports, label = "module") {
  const missing = requiredExports.filter((name) => typeof module?.[name] === "undefined");
  if (missing.length) throw new Error(`${label} is missing required exports: ${missing.join(", ")}`);
  return { label, exports: [...requiredExports] };
}

export function assertReferencePackageContracts(runtime, agentRuntime) {
  return {
    runtime: assertModuleExports(runtime, CORE_RUNTIME_EXPORTS, "@fortisai/mcp-runtime"),
    agentRuntime: assertModuleExports(agentRuntime, AGENT_RUNTIME_EXPORTS, "@fortisai/mcp-agent-runtime")
  };
}
