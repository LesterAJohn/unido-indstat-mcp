import { env } from "../config/env.js";
import { createHttpMcpServer } from "./server.js";
import { createMcpServer } from "../mcp/server.js";
import { createRuntimeServices } from "../services/runtime.js";
import { createVaultTokenVerifier } from "./vaultTokenAuth.js";
import { createMultiProviderOAuth2Verifier } from "./oauth2.js";
import { getVaultTenantPrincipalTokenIndexPath } from "../config/vaultAuthTokenIndex.js";
import { createA2AService } from "../agent/a2a.js";
import { createTrustedProxyIdentityResolver } from "./proxyIdentity.js";

async function main() {
  const runtime = createRuntimeServices();
  const dependencies = {
    name: env.mcpServerName,
    version: env.mcpServerVersion,
    serviceClient: runtime.targetServiceClient,
    pgBossService: runtime.pgBossService,
    configStore: runtime.configStore,
    vaultService: runtime.vaultService
  };
  const discoveryServer = createMcpServer(dependencies);
  const legacyIndexPath = getVaultTenantPrincipalTokenIndexPath(env.legacyAppName, {
    tenantId: process.env.MCP_CONFIG_DEFAULT_TENANT_ID ?? "default",
    userId: process.env.MCP_CONFIG_DEFAULT_USER_ID ?? "default"
  });
  const tokenVerifier = env.transport.http.tokenSource === "vault"
    ? createVaultTokenVerifier({
        vaultService: runtime.vaultService,
        indexPath: env.transport.http.tokenIndexPath,
        fallbackIndexPaths: [
          `${env.legacyAppName}/http/auth/token-index`,
          legacyIndexPath
        ],
        defaultUserId: env.transport.http.defaultUserId,
        requiredScopes: env.transport.http.requiredScopes,
        requiredAudience: env.transport.http.requiredAudience,
        cacheTtlMs: env.transport.http.tokenIndexCacheTtlMs
      })
    : undefined;
  const oauth2Verifier = ["oauth2", "both"].includes(env.transport.http.authMode)
    ? createMultiProviderOAuth2Verifier(env.transport.http.oauth2)
    : undefined;
  const enforceTenancyStatus = (verifier) => verifier && ({
    async verify(token) {
      const result = await verifier.verify(token);
      if (!result.ok || !result.metadata) return result;
      const scope = runtime.configStore.normalizeScope({
        tenantId: result.metadata.tenantId,
        userId: result.metadata.principalType === "account" ? undefined : result.metadata.userId ?? result.metadata.principalId,
        accountId: result.metadata.principalType === "account" ? result.metadata.accountId ?? result.metadata.principalId : undefined,
        principalType: result.metadata.principalType,
        principalId: result.metadata.principalId
      });
      const tenant = await runtime.configStore.getTenant(scope.tenantId);
      if (tenant && !tenant.active) return { ok: false, reason: "tenant_inactive" };
      const principal = await runtime.configStore.getPrincipal(scope);
      if (principal && !principal.active) return { ok: false, reason: "principal_inactive" };
      return result;
    }
  });
  const activeTokenVerifier = enforceTenancyStatus(tokenVerifier);
  const activeOAuth2Verifier = enforceTenancyStatus(oauth2Verifier);
  const proxyIdentityResolver = createTrustedProxyIdentityResolver({
    secrets: env.transport.http.trustedProxyIdentitySecrets
  });
  const identityResolver = {
    async resolve(headers, metadata) {
      const resolved = await proxyIdentityResolver.resolve(headers, metadata);
      if (!resolved?.proxy) return resolved;
      const scope = runtime.configStore.normalizeScope({
        tenantId: resolved.tenantId,
        userId: resolved.userId
      });
      const tenant = await runtime.configStore.getTenant(scope.tenantId);
      if (tenant && !tenant.active) {
        throw Object.assign(new Error("Tenant is disabled"), { status: 403 });
      }
      const principal = await runtime.configStore.getPrincipal(scope);
      if (principal && !principal.active) {
        throw Object.assign(new Error("Principal is disabled"), { status: 403 });
      }
      return resolved;
    }
  };
  const httpScheme = env.transport.http.tls.enabled ? "https" : "http";
  const publicA2aUrl = env.agent.a2aPublicUrl ||
    `${httpScheme}://${env.transport.http.host}:${env.transport.http.port}${env.agent.a2aPath}`;
  const a2aService = createA2AService({
    agentService: discoveryServer._agentService,
    mcpServerName: env.mcpServerName,
    version: env.mcpServerVersion,
    publicUrl: publicA2aUrl
  });

  const httpServer = createHttpMcpServer({
    host: env.transport.http.host,
    port: env.transport.http.port,
    mcpPath: env.transport.http.mcpPath,
    healthPath: env.transport.http.healthPath,
    authMode: env.transport.http.authMode,
    authTokens: env.transport.http.authTokens,
    tokenVerifier: activeTokenVerifier,
    oauth2Verifier: activeOAuth2Verifier,
    identityResolver,
    tokenSource: env.transport.http.tokenSource,
    a2aService,
    a2aPath: env.agent.a2aPath,
    a2aCardPath: env.agent.a2aCardPath,
    trustedProxy: env.transport.http.trustedProxy,
    allowedOrigins: env.transport.http.allowedOrigins,
    allowedIps: env.transport.http.allowedIps,
    maxBodyBytes: env.transport.http.maxBodyBytes,
    rateLimitWindowMs: env.transport.http.rateLimitWindowMs,
    rateLimitMaxRequests: env.transport.http.rateLimitMaxRequests,
    tls: env.transport.http.tls,
    createMcpServer: () => createMcpServer(dependencies)
  });

  await httpServer.start();

  console.log(
    `HTTP MCP server listening on ${httpServer.protocol}://${httpServer.host}:${httpServer.port}${httpServer.mcpPath}`
  );

  const shutdown = async () => {
    await httpServer.close();
    await runtime.close().catch((error) => console.error("Runtime shutdown failed", error));
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error("HTTP MCP server failed to start", error);
  process.exit(1);
});
