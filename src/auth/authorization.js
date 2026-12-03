import { getAuthenticatedContext } from "./context.js";

export function usesScopeAuthorization(mode = "auto", metadata = getAuthenticatedContext()?.metadata) {
  return mode === "oauth-scopes" || (mode === "auto" && ["oauth2", "schedule"].includes(metadata?.authMethod));
}

export function assertScope(requiredScope, metadata = getAuthenticatedContext()?.metadata) {
  const scopes = new Set(metadata?.scopes ?? []);
  if (!scopes.has(requiredScope) && !scopes.has("mcp:admin")) {
    throw Object.assign(new Error(`Forbidden: ${requiredScope} scope is required`), { status: 403 });
  }
}

export function assertTenantAccess(tenantId, metadata = getAuthenticatedContext()?.metadata) {
  const scopes = new Set(metadata?.scopes ?? []);
  if (scopes.has("mcp:admin")) return;
  const allowedTenantIds = metadata?.allowedTenantIds ?? metadata?.tenantIds ?? [];
  const allowed = Array.isArray(allowedTenantIds) ? allowedTenantIds : [];
  const actorTenantId = metadata?.tenantId;
  if ((actorTenantId && actorTenantId === tenantId) || allowed.includes(tenantId)) return;
  throw Object.assign(new Error("Forbidden: the requested tenant is outside the caller's delegated tenant scope"), {
    status: 403
  });
}

export function authorize({
  authorizationKey, adminAuthKey, mode = "auto", requiredScope = "mcp:write",
  requireConfiguredKey = false, operation = "Mutating operation"
}) {
  if (usesScopeAuthorization(mode)) {
    assertScope(requiredScope);
    return;
  }
  if (!adminAuthKey) {
    if (requireConfiguredKey) {
      throw Object.assign(new Error(`${operation} is disabled because MCP_ADMIN_AUTH_KEY is not configured`), { status: 503 });
    }
    return;
  }
  if (!authorizationKey || authorizationKey !== adminAuthKey) {
    throw Object.assign(new Error(`Unauthorized: valid authorizationKey is required for ${operation}`), { status: 401 });
  }
}

export function authorizeTenancy(options = {}) {
  authorize({ ...options, requiredScope: "mcp:tenancy:admin" });
}

export function authorizeAgentConfig(options = {}) {
  authorize({ ...options, requiredScope: "mcp:agent-config:admin" });
}
