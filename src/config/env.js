import dotenv from "dotenv";
import { deriveNamespaceNames, normalizeMcpServerName } from "./namespace.js";
import { loadOAuth2Providers } from "./oauth2.js";

dotenv.config();

const TRANSPORT_MODES = new Set(["stdio", "http", "both"]);
const HTTP_AUTH_MODES = new Set(["token", "oauth2", "both"]);

function enumValue(name, fallback, allowedValues) {
  const value = String(process.env[name] ?? fallback).toLowerCase();
  if (!allowedValues.has(value)) {
    throw new Error(
      `Environment variable ${name} must be one of: ${Array.from(allowedValues).join(", ")}`
    );
  }
  return value;
}

function required(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function positiveNumber(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative number`);
  }
  return value;
}

function positiveInteger(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

function portNumber(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Environment variable ${name} must be an integer between 1 and 65535`);
  }
  return value;
}

function parseCsv(name, fallback = "") {
  return String(process.env[name] ?? fallback)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function booleanValue(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }

  const value = String(raw).toLowerCase();
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }

  throw new Error(`Environment variable ${name} must be either true or false`);
}

function optionalPositiveInteger(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return undefined;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

const transportMode = enumValue("MCP_TRANSPORT_MODE", "stdio", TRANSPORT_MODES);
const oauth2Providers = loadOAuth2Providers();
const httpAuthMode = enumValue("MCP_HTTP_AUTH_MODE", process.env.MCP_HTTP_OAUTH2_PROVIDERS ? "oauth2" : "token", HTTP_AUTH_MODES);
const authzMode = enumValue("MCP_AUTHZ_MODE", "auto", new Set(["auto", "admin-key", "oauth-scopes"]));
if (["oauth2", "both"].includes(httpAuthMode) && !oauth2Providers.every((provider) => provider.introspectionUrl)) {
  throw new Error("OAuth2 introspection URL is required when OAuth2 auth mode is enabled");
}
if (authzMode === "oauth-scopes" && !["oauth2", "both"].includes(httpAuthMode)) {
  throw new Error("MCP_AUTHZ_MODE=oauth-scopes requires MCP_HTTP_AUTH_MODE=oauth2 or both");
}
const httpMaxBodyBytes = positiveNumber("MCP_HTTP_MAX_BODY_BYTES", "1048576");
if (httpMaxBodyBytes === 0) {
  throw new Error("Environment variable MCP_HTTP_MAX_BODY_BYTES must be greater than zero");
}

const mcpServerName = normalizeMcpServerName(process.env.MCP_SERVER_NAME ?? "unido-indstat-mcp");
const namespace = deriveNamespaceNames(mcpServerName);
const postgres = {
  host: process.env.POSTGRES_HOST ?? "127.0.0.1",
  port: portNumber("POSTGRES_PORT", "5432"),
  database: process.env.POSTGRES_DB ?? "mcp_config",
  user: process.env.POSTGRES_USER ?? "mcp_user",
  password: process.env.POSTGRES_PASSWORD ?? "mcp_password",
  connectionString: process.env.POSTGRES_CONNECTION_STRING ?? ""
};

export const env = {
  // APP_NAME remains only as the source prefix for the explicit legacy data migration.
  legacyAppName: String(process.env.APP_NAME ?? "skeleton").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
  mcpServerName,
  namespace,
  mcpServerVersion: process.env.MCP_SERVER_VERSION ?? "0.1.0",
  adminAuthKey: process.env.MCP_ADMIN_AUTH_KEY ?? "",
  authzMode,
  config: {
    defaultTenantId: required("MCP_CONFIG_DEFAULT_TENANT_ID", "default"),
    defaultPrincipalType: enumValue(
      "MCP_CONFIG_DEFAULT_PRINCIPAL_TYPE",
      "user",
      new Set(["user", "account"])
    ),
    defaultUserId: required("MCP_CONFIG_DEFAULT_USER_ID", "default"),
    defaultAccountId: process.env.MCP_CONFIG_DEFAULT_ACCOUNT_ID ?? "",
    vaultAgent: {
      authModeConfigKey: required("MCP_VAULT_AGENT_AUTH_MODE_CONFIG_KEY", "vault.agent.auth.mode"),
      tokenFilePathConfigKey: required("MCP_VAULT_AGENT_TOKEN_FILE_PATH_CONFIG_KEY", "vault.agent.tokenFilePath"),
      listenerAddrConfigKey: required("MCP_VAULT_AGENT_LISTENER_ADDR_CONFIG_KEY", "vault.agent.listener.addr")
    }
  },
  tokenRotation: {
    defaultIntervalMs: positiveInteger("MCP_TOKEN_ROTATION_DEFAULT_INTERVAL_MS", "86400000"),
    userIntervalConfigKey: required("MCP_TOKEN_ROTATION_USER_INTERVAL_CONFIG_KEY", "token.rotation.intervalMs")
  },
  postgres,
  pgBoss: {
    enabled: booleanValue("PGBOSS_ENABLED", true),
    // Dedicated pg-boss connection string wins; otherwise fall back to the
    // shared app Postgres settings used by the compose stacks.
    ...postgres,
    connectionString: process.env.PGBOSS_CONNECTION_STRING ?? postgres.connectionString,
    schema: namespace.pgBossSchema,
    // Dev-safe defaults: install/migrate the pgboss schema on first start, but
    // do not run background maintenance/cron supervision inside the MCP server
    // unless explicitly enabled.
    supervise: booleanValue("PGBOSS_SUPERVISE", false),
    migrate: booleanValue("PGBOSS_MIGRATE", true),
    createSchema: booleanValue("PGBOSS_CREATE_SCHEMA", true),
    maxPoolSize: optionalPositiveInteger("PGBOSS_MAX_POOL_SIZE")
  },
  agent: {
    queueName: `${namespace.postgres}.agent.tasks`,
    triggerQueueName: `${namespace.postgres}.agent.schedule-triggers`,
    scheduleReconcileMs: positiveInteger("MCP_AGENT_SCHEDULE_RECONCILE_MS", "30000"),
    scheduleRetentionDays: positiveInteger("MCP_AGENT_SCHEDULE_RETENTION_DAYS", "90"),
    checkpointSchema: namespace.langGraphSchema,
    workerEnabled: booleanValue("MCP_AGENT_WORKER_ENABLED", false),
    maxGoalBytes: positiveInteger("MCP_AGENT_MAX_GOAL_BYTES", "16000"),
    maxTaskRunTimeMs: positiveInteger("MCP_AGENT_MAX_TASK_RUN_TIME_MS", "120000"),
    a2aPath: required("MCP_A2A_PATH", "/a2a"),
    a2aCardPath: required("MCP_A2A_CARD_PATH", "/.well-known/agent-card.json"),
    a2aPublicUrl: process.env.MCP_A2A_PUBLIC_URL ?? ""
  },
  vault: {
    endpoint: process.env.VAULT_ADDR ?? "http://127.0.0.1:8200",
    token: process.env.VAULT_TOKEN ?? "",
    kvMount: process.env.VAULT_KV_MOUNT ?? "secret",
    agentEnabled: booleanValue("VAULT_AGENT_ENABLED", false),
    agentAuthMode: enumValue("VAULT_AGENT_AUTH_MODE", "file", new Set(["none", "file", "listener", "both"])),
    agentTokenFilePath: process.env.VAULT_AGENT_TOKEN_FILE_PATH ?? "",
    agentListenerEnabled: booleanValue("VAULT_AGENT_LISTENER_ENABLED", false),
    agentListenerAddr: process.env.VAULT_AGENT_LISTENER_ADDR ?? ""
  },
  unido: {
    baseUrl: required("UNIDO_API_BASE_URL", "https://stat.unido.org/portal"),
    timeoutMs: positiveNumber("UNIDO_API_TIMEOUT_MS", "30000"),
    maxRetries: positiveNumber("UNIDO_API_MAX_RETRIES", "2"),
    retryDelayMs: positiveNumber("UNIDO_API_RETRY_DELAY_MS", "500"),
    healthPath: required("UNIDO_API_HEALTH_PATH", "/countryProfile/countries")
  },
  transport: {
    mode: transportMode,
    http: {
      host: required("MCP_HTTP_HOST", "127.0.0.1"),
      port: portNumber("MCP_HTTP_PORT", "3000"),
      mcpPath: required("MCP_HTTP_PATH", "/mcp"),
      healthPath: required("MCP_HTTP_HEALTH_PATH", "/healthz"),
      authMode: httpAuthMode,
      authTokens: parseCsv("MCP_HTTP_AUTH_TOKENS", "replace-me-token"),
      tokenSource: String(process.env.MCP_HTTP_TOKEN_SOURCE ?? "static").toLowerCase(),
      tokenIndexPath: process.env.MCP_HTTP_VAULT_TOKEN_INDEX_PATH ?? `${namespace.mcpName}/http/auth/token-index`,
      tokenIndexCacheTtlMs: positiveNumber("MCP_HTTP_VAULT_TOKEN_CACHE_TTL_MS", "30000"),
      defaultUserId: process.env.MCP_HTTP_VAULT_TOKEN_DEFAULT_USER_ID ?? "default",
      requiredScopes: parseCsv("MCP_HTTP_VAULT_TOKEN_REQUIRED_SCOPES", "mcp:invoke"),
      requiredAudience: process.env.MCP_HTTP_VAULT_TOKEN_REQUIRED_AUDIENCE ?? "",
      oauth2: {
        providers: oauth2Providers,
        introspectionUrl: process.env.MCP_HTTP_OAUTH2_INTROSPECTION_URL ?? "",
        clientId: process.env.MCP_HTTP_OAUTH2_CLIENT_ID ?? "",
        clientSecret: process.env.MCP_HTTP_OAUTH2_CLIENT_SECRET ?? "",
        requiredScopes: parseCsv("MCP_HTTP_OAUTH2_REQUIRED_SCOPES", ""),
        requiredAudience: process.env.MCP_HTTP_OAUTH2_REQUIRED_AUDIENCE ?? "",
        timeoutMs: positiveNumber("MCP_HTTP_OAUTH2_TIMEOUT_MS", "5000"),
        cacheTtlMs: positiveNumber("MCP_HTTP_OAUTH2_CACHE_TTL_MS", "30000")
      },
      trustedProxyIdentitySecrets: {
        apify: process.env.MCP_HTTP_APIFY_PROXY_TOKEN ?? "",
        mcpize: process.env.MCP_HTTP_MCPIZE_PROXY_TOKEN ?? ""
      },
      trustedProxy: booleanValue("MCP_HTTP_TRUST_PROXY", false),
      allowedOrigins: parseCsv("MCP_HTTP_ALLOWED_ORIGINS", ""),
      allowedIps: parseCsv("MCP_HTTP_ALLOWED_IPS", ""),
      maxBodyBytes: httpMaxBodyBytes,
      rateLimitWindowMs: positiveNumber("MCP_HTTP_RATE_LIMIT_WINDOW_MS", "60000"),
      rateLimitMaxRequests: positiveNumber("MCP_HTTP_RATE_LIMIT_MAX_REQUESTS", "60"),
      tls: {
        enabled: booleanValue("MCP_HTTP_TLS_ENABLED", false),
        certPath: process.env.MCP_HTTP_TLS_CERT_PATH ?? "",
        keyPath: process.env.MCP_HTTP_TLS_KEY_PATH ?? "",
        keyPassphrase: process.env.MCP_HTTP_TLS_KEY_PASSPHRASE ?? "",
        minVersion: process.env.MCP_HTTP_TLS_MIN_VERSION ?? "TLSv1.2"
      }
    }
  }
};
