import pg from "pg";
import { resolveTenantPrincipalScope } from "../config/scope.js";
import { deriveNamespaceNames, normalizeMcpServerName } from "../config/namespace.js";
import { migrateSchedules } from "../agent/scheduleMigration.js";
import { redactObject } from "./security.js";

const { Pool } = pg;
const SCHEMA_VERSION = 3;

function normalizeIdentifier(value, fallback) {
  const candidate = String(value ?? fallback).trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (!candidate || !/^[a-z][a-z0-9_]*$/.test(candidate)) {
    throw new Error(`Invalid Postgres table name: ${value}`);
  }

  return candidate;
}

export class ConfigStore {
  constructor(postgresConfig, options = {}) {
    this.pool = options.pool ?? new Pool(postgresConfig);
    this.mcpServerName = normalizeMcpServerName(options.mcpServerName ?? process.env.MCP_SERVER_NAME ?? "unido-indstat-mcp");
    this.namespace = deriveNamespaceNames(this.mcpServerName);
    this.legacyAppName = String(options.legacyAppName ?? process.env.APP_NAME ?? "skeleton")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_");
    this.defaultTenantId = String(options.defaultTenantId ?? process.env.MCP_CONFIG_DEFAULT_TENANT_ID ?? "default").trim() || "default";
    this.defaultPrincipalType = String(
      options.defaultPrincipalType ?? process.env.MCP_CONFIG_DEFAULT_PRINCIPAL_TYPE ?? "user"
    )
      .trim()
      .toLowerCase() === "account"
      ? "account"
      : "user";
    this.defaultPrincipalId = String(
      options.defaultPrincipalId ??
        process.env.MCP_CONFIG_DEFAULT_ACCOUNT_ID ??
        process.env.MCP_CONFIG_DEFAULT_USER_ID ??
        "default"
    ).trim() || "default";
    this.defaultUserId = this.defaultPrincipalType === "user" ? this.defaultPrincipalId : "default";
    this.defaultAccountId = this.defaultPrincipalType === "account" ? this.defaultPrincipalId : "";
    this.tableName = this.namespace.configTable;
    this.initialized = null;
    this.defaultScope = resolveTenantPrincipalScope(
      {
        tenantId: this.defaultTenantId,
        userId: this.defaultUserId,
        accountId: this.defaultAccountId
      },
      {
        defaultTenantId: this.defaultTenantId,
        defaultPrincipalType: this.defaultPrincipalType,
        defaultPrincipalId: this.defaultPrincipalId
      }
    );
  }

  normalizeScope(scope = {}) {
    return resolveTenantPrincipalScope(scope, {
      defaultTenantId: this.defaultTenantId,
      defaultPrincipalType: this.defaultPrincipalType,
      defaultPrincipalId: this.defaultPrincipalId
    });
  }

  async healthcheck() {
    await this.initialize();
    await this.pool.query("SELECT 1");
    return { ok: true };
  }

  async initialize() {
    if (!this.initialized) {
      this.initialized = this.migrate().catch((error) => {
        this.initialized = null;
        throw error;
      });
    }
    return this.initialized;
  }

  async migrate() {
    const n = this.namespace;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${n.postgres}:migrations`]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${n.namespaceMetadataTable} (
          singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
          mcp_server_name TEXT NOT NULL,
          postgres_namespace TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      const owner = await client.query(
        `SELECT mcp_server_name, postgres_namespace FROM ${n.namespaceMetadataTable} WHERE singleton = TRUE`
      );
      if (owner.rows[0] && owner.rows[0].mcp_server_name !== this.mcpServerName) {
        throw new Error(
          `Postgres namespace collision: ${this.mcpServerName} normalizes to the namespace already claimed by ${owner.rows[0].mcp_server_name}`
        );
      }
      await client.query(
        `INSERT INTO ${n.namespaceMetadataTable} (singleton, mcp_server_name, postgres_namespace)
         VALUES (TRUE, $1, $2) ON CONFLICT (singleton) DO NOTHING`,
        [this.mcpServerName, n.postgres]
      );
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${n.migrationsTable} (
          version INTEGER PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${n.configTable} (
          user_id TEXT,
          tenant_id TEXT NOT NULL DEFAULT 'default',
          principal_type TEXT NOT NULL DEFAULT 'user',
          principal_id TEXT NOT NULL DEFAULT 'default',
          key TEXT NOT NULL,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tenant_id, principal_type, principal_id, key)
        )
      `);
      await client.query(`CREATE INDEX IF NOT EXISTS ${n.postgres}_config_key_idx ON ${n.configTable} (key)`);

      const legacyName = `${this.legacyAppName}_config`;
      if (legacyName !== n.configTable && /^[a-z][a-z0-9_]{0,62}$/.test(legacyName)) {
        const exists = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [legacyName]);
        if (exists.rows[0]?.present) {
          const columns = await client.query(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
            [legacyName]
          );
          const available = new Set(columns.rows.map((row) => row.column_name));
          if (!["key", "value"].every((column) => available.has(column))) {
            throw new Error(`Legacy config table ${legacyName} is missing required key/value columns`);
          }
          const tenant = available.has("tenant_id")
            ? `COALESCE(NULLIF(trim(tenant_id), ''), 'default')`
            : `'default'`;
          const principalType = available.has("principal_type")
            ? `COALESCE(NULLIF(trim(principal_type), ''), 'user')`
            : `'user'`;
          const principalId = available.has("principal_id")
            ? `COALESCE(NULLIF(trim(principal_id), ''), ${available.has("user_id") ? "NULLIF(trim(user_id), ''), " : ""}'default')`
            : available.has("user_id")
              ? `COALESCE(NULLIF(trim(user_id), ''), 'default')`
              : `'default'`;
          const updatedAt = available.has("updated_at") ? "COALESCE(updated_at, NOW())" : "NOW()";
          await client.query(`
            INSERT INTO ${n.configTable} (tenant_id, principal_type, principal_id, user_id, key, value, updated_at)
            SELECT ${tenant}, ${principalType}, ${principalId}, ${principalId}, key, value, ${updatedAt}
            FROM ${legacyName}
            ON CONFLICT (tenant_id, principal_type, principal_id, key) DO NOTHING
          `);
        }
      }

      await client.query(`
        CREATE TABLE IF NOT EXISTS ${n.agentConfigTable} (
          tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          revision BIGINT NOT NULL, enabled BOOLEAN NOT NULL, deleted BOOLEAN NOT NULL DEFAULT FALSE, config JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tenant_id, principal_type, principal_id)
        );
        CREATE TABLE IF NOT EXISTS ${n.agentConfigRevisionsTable} (
          tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          revision BIGINT NOT NULL, enabled BOOLEAN NOT NULL, deleted BOOLEAN NOT NULL DEFAULT FALSE,
          config JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tenant_id, principal_type, principal_id, revision)
        );
        CREATE TABLE IF NOT EXISTS ${n.toolsRegistrationTable} (
          tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          tool_name TEXT NOT NULL, version INTEGER NOT NULL, definition JSONB NOT NULL,
          provenance JSONB NOT NULL DEFAULT '{}'::jsonb, outcome_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
          active BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tenant_id, principal_type, principal_id, tool_name)
        );
        CREATE TABLE IF NOT EXISTS ${n.semanticMemoriesTable} (
          id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          content TEXT NOT NULL, metadata JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS ${n.episodicMemoriesTable} (
          id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          content TEXT NOT NULL, metadata JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS ${n.proceduralMemoriesTable} (
          id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          tool_name TEXT NOT NULL, version INTEGER NOT NULL, composition JSONB NOT NULL,
          provenance JSONB NOT NULL DEFAULT '{}'::jsonb, outcome_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (tenant_id, principal_type, principal_id, tool_name, version)
        );
        CREATE TABLE IF NOT EXISTS ${n.toolMemoriesTable} (
          id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          tool_name TEXT NOT NULL, input_summary TEXT NOT NULL, outcome_summary TEXT NOT NULL,
          successful BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS ${n.toolExecutionEventsTable} (
          id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          task_id TEXT, tool_name TEXT NOT NULL, input JSONB NOT NULL, output JSONB,
          status TEXT NOT NULL, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS ${n.agentTasksTable} (
          tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
          task_id TEXT NOT NULL, context_id TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL,
          config_revision BIGINT NOT NULL, idempotency_key TEXT, job_id TEXT, resume_count INTEGER NOT NULL DEFAULT 0,
          auth_scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
          task JSONB NOT NULL,
          result JSONB, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tenant_id, principal_type, principal_id, task_id),
          UNIQUE (tenant_id, principal_type, principal_id, idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS ${n.tenantsTable} (
          tenant_id TEXT PRIMARY KEY,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS ${n.tenantPrincipalsTable} (
          tenant_id TEXT NOT NULL REFERENCES ${n.tenantsTable} (tenant_id),
          principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'account')),
          principal_id TEXT NOT NULL,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tenant_id, principal_type, principal_id)
        );
        CREATE TABLE IF NOT EXISTS ${n.adminAuditTable} (
          id BIGSERIAL PRIMARY KEY,
          actor_tenant_id TEXT,
          actor_principal_type TEXT,
          actor_principal_id TEXT,
          actor_auth_method TEXT,
          actor_scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
          operation TEXT NOT NULL,
          target_tenant_id TEXT,
          target_principal_type TEXT,
          target_principal_id TEXT,
          target_revision BIGINT,
          request_id TEXT,
          details JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS ${n.postgres}_tenant_principals_tenant_idx
          ON ${n.tenantPrincipalsTable} (tenant_id, active);
        CREATE INDEX IF NOT EXISTS ${n.postgres}_admin_audit_target_idx
          ON ${n.adminAuditTable} (target_tenant_id, target_principal_type, target_principal_id, created_at DESC);
        ALTER TABLE ${n.agentTasksTable}
          ADD COLUMN IF NOT EXISTS auth_scopes JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE ${n.agentTasksTable}
          ADD COLUMN IF NOT EXISTS auth_method TEXT;
        ALTER TABLE ${n.agentTasksTable}
          ADD COLUMN IF NOT EXISTS resume_count INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS ${n.semanticMemoriesIndex}
          ON ${n.semanticMemoriesTable} (tenant_id, principal_type, principal_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS ${n.episodicMemoriesIndex}
          ON ${n.episodicMemoriesTable} (tenant_id, principal_type, principal_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS ${n.tasksScopeIndex}
          ON ${n.agentTasksTable} (tenant_id, principal_type, principal_id, updated_at DESC);
        INSERT INTO ${n.migrationsTable} (version) VALUES (1), (${SCHEMA_VERSION}) ON CONFLICT DO NOTHING
      `);
      await migrateSchedules(client, n);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listConfigs(prefix, scope) {
    await this.initialize();
    const effectiveScope = this.normalizeScope(scope);
    const hasPrefix = Boolean(prefix && prefix.trim());
    const result = hasPrefix
      ? await this.pool.query(
          `SELECT tenant_id, principal_type, principal_id, key, value, updated_at FROM ${this.tableName} WHERE tenant_id = $1 AND principal_type = $2 AND principal_id = $3 AND key ILIKE $4 ORDER BY key ASC`,
          [effectiveScope.tenantId, effectiveScope.principalType, effectiveScope.principalId, `${prefix}%`]
        )
      : await this.pool.query(
          `SELECT tenant_id, principal_type, principal_id, key, value, updated_at FROM ${this.tableName} WHERE tenant_id = $1 AND principal_type = $2 AND principal_id = $3 ORDER BY key ASC`,
          [effectiveScope.tenantId, effectiveScope.principalType, effectiveScope.principalId]
        );

    return result.rows;
  }

  async getConfig(key, scope) {
    await this.initialize();
    const effectiveScope = this.normalizeScope(scope);
    const result = await this.pool.query(
      `SELECT tenant_id, principal_type, principal_id, key, value, updated_at FROM ${this.tableName} WHERE tenant_id = $1 AND principal_type = $2 AND principal_id = $3 AND key = $4`,
      [effectiveScope.tenantId, effectiveScope.principalType, effectiveScope.principalId, key]
    );

    return result.rows[0] ?? null;
  }

  async setConfig(key, value, scope) {
    await this.initialize();
    const effectiveScope = this.normalizeScope(scope);
    const result = await this.pool.query(
      `
      INSERT INTO ${this.tableName} (tenant_id, principal_type, principal_id, key, value, updated_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
      ON CONFLICT (tenant_id, principal_type, principal_id, key)
      DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      RETURNING tenant_id, principal_type, principal_id, key, value, updated_at
      `,
      [effectiveScope.tenantId, effectiveScope.principalType, effectiveScope.principalId, key, JSON.stringify(value)]
    );

    return result.rows[0];
  }

  async deleteConfig(key, scope) {
    await this.initialize();
    const effectiveScope = this.normalizeScope(scope);
    const result = await this.pool.query(
      `DELETE FROM ${this.tableName} WHERE tenant_id = $1 AND principal_type = $2 AND principal_id = $3 AND key = $4`,
      [effectiveScope.tenantId, effectiveScope.principalType, effectiveScope.principalId, key]
    );
    return result.rowCount > 0;
  }

  async getTokenRotationIntervalMs({ tenantId, userId, accountId, userIntervalConfigKey, defaultIntervalMs }) {
    const effectiveScope = this.normalizeScope({ tenantId, userId, accountId });
    const scopedConfig = await this.getConfig(userIntervalConfigKey, effectiveScope);
    const scopedValue = Number(scopedConfig?.value);
    if (Number.isFinite(scopedValue) && scopedValue > 0) {
      return {
        intervalMs: scopedValue,
        source: "scope",
        tenantId: effectiveScope.tenantId,
        principalType: effectiveScope.principalType,
        principalId: effectiveScope.principalId,
        userId: effectiveScope.userId,
        accountId: effectiveScope.accountId,
        key: userIntervalConfigKey
      };
    }

    const defaultScopedConfig = await this.getConfig(userIntervalConfigKey, this.defaultScope);
    const defaultScopedValue = Number(defaultScopedConfig?.value);
    if (Number.isFinite(defaultScopedValue) && defaultScopedValue > 0) {
      return {
        intervalMs: defaultScopedValue,
        source: "default-scope",
        tenantId: this.defaultScope.tenantId,
        principalType: this.defaultScope.principalType,
        principalId: this.defaultScope.principalId,
        userId: this.defaultScope.userId,
        accountId: this.defaultScope.accountId,
        key: userIntervalConfigKey
      };
    }

    return {
      intervalMs: defaultIntervalMs,
      source: "env-default",
      tenantId: this.defaultScope.tenantId,
      principalType: this.defaultScope.principalType,
      principalId: this.defaultScope.principalId,
      userId: this.defaultScope.userId,
      accountId: this.defaultScope.accountId,
      key: userIntervalConfigKey
    };
  }

  async close() {
    await this.pool.end();
  }

  async createTenant(tenantId, metadata = {}, audit = null) {
    await this.initialize();
    return this.transactionWithAudit(async (client) => {
      const tenant = String(tenantId).trim();
      if (!tenant) throw Object.assign(new Error("tenantId is required"), { status: 400 });
      const result = await client.query(
        `INSERT INTO ${this.namespace.tenantsTable} (tenant_id, metadata)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (tenant_id) DO NOTHING
         RETURNING *`,
        [tenant, JSON.stringify(redactObject(metadata, false))]
      );
      if (!result.rows[0]) throw Object.assign(new Error("Tenant already exists"), { status: 409 });
      return result.rows[0];
    }, audit);
  }

  async getTenant(tenantId) {
    await this.initialize();
    const result = await this.pool.query(
      `SELECT * FROM ${this.namespace.tenantsTable} WHERE tenant_id=$1`,
      [tenantId]
    );
    return result.rows[0] ?? null;
  }

  async listTenants({ limit = 50 } = {}) {
    await this.initialize();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const result = await this.pool.query(
      `SELECT * FROM ${this.namespace.tenantsTable} ORDER BY tenant_id LIMIT $1`,
      [safeLimit]
    );
    return result.rows;
  }

  async updateTenant(tenantId, { active, metadata }, audit = null) {
    await this.initialize();
    return this.transactionWithAudit(async (client) => {
      const result = await client.query(
        `UPDATE ${this.namespace.tenantsTable}
         SET active=COALESCE($2, active),
             metadata=CASE WHEN $3::jsonb IS NULL THEN metadata ELSE $3::jsonb END,
             updated_at=NOW()
         WHERE tenant_id=$1 RETURNING *`,
        [tenantId, active ?? null, metadata === undefined ? null : JSON.stringify(redactObject(metadata, false))]
      );
      if (!result.rows[0]) throw Object.assign(new Error("Tenant was not found"), { status: 404 });
      return result.rows[0];
    }, audit);
  }

  async createPrincipal({ tenantId, principalType, principalId, metadata = {} }, audit = null) {
    await this.initialize();
    return this.transactionWithAudit(async (client) => {
      const result = await client.query(
        `INSERT INTO ${this.namespace.tenantPrincipalsTable}
           (tenant_id, principal_type, principal_id, metadata)
         SELECT tenant_id, $2, $3, $4::jsonb
         FROM ${this.namespace.tenantsTable}
         WHERE tenant_id=$1 AND active
         ON CONFLICT (tenant_id, principal_type, principal_id) DO NOTHING
         RETURNING *`,
        [tenantId, principalType, principalId, JSON.stringify(redactObject(metadata, false))]
      );
      if (!result.rows[0]) {
        const tenantResult = await client.query(
          `SELECT * FROM ${this.namespace.tenantsTable} WHERE tenant_id=$1`,
          [tenantId]
        );
        const tenant = tenantResult.rows[0];
        if (!tenant) throw Object.assign(new Error("Tenant was not found"), { status: 404 });
        if (!tenant.active) throw Object.assign(new Error("Tenant is disabled"), { status: 409 });
        throw Object.assign(new Error("Principal already exists"), { status: 409 });
      }
      return result.rows[0];
    }, audit);
  }

  async initializeProxyUser({
    tenantId,
    userId,
    metadata = {},
    configuration = {}
  }, audit = null) {
    await this.initialize();
    const normalizedTenantId = String(tenantId ?? "").trim();
    const normalizedUserId = String(userId ?? "").trim();
    if (!normalizedTenantId || !normalizedUserId) {
      throw Object.assign(new Error("tenantId and userId are required"), { status: 400 });
    }

    return this.transactionWithAudit(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
        this.namespace.postgres,
        `${normalizedTenantId}:user:${normalizedUserId}`
      ]);
      const tenantResult = await client.query(
        `INSERT INTO ${this.namespace.tenantsTable} (tenant_id, metadata)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (tenant_id) DO NOTHING
         RETURNING tenant_id`,
        [normalizedTenantId, JSON.stringify({ source: metadata.source ?? "trusted-proxy" })]
      );
      const tenantCreated = tenantResult.rowCount > 0;
      const tenant = await client.query(
        `SELECT * FROM ${this.namespace.tenantsTable} WHERE tenant_id=$1 FOR UPDATE`,
        [normalizedTenantId]
      );
      if (!tenant.rows[0]?.active) {
        throw Object.assign(new Error("Tenant is disabled"), { status: 403 });
      }

      const principalResult = await client.query(
        `INSERT INTO ${this.namespace.tenantPrincipalsTable}
           (tenant_id, principal_type, principal_id, metadata)
         VALUES ($1, 'user', $2, $3::jsonb)
         ON CONFLICT (tenant_id, principal_type, principal_id) DO NOTHING
         RETURNING principal_id`,
        [normalizedTenantId, normalizedUserId, JSON.stringify(redactObject(metadata, false))]
      );
      const principalCreated = principalResult.rowCount > 0;
      const principal = await client.query(
        `SELECT * FROM ${this.namespace.tenantPrincipalsTable}
         WHERE tenant_id=$1 AND principal_type='user' AND principal_id=$2
         FOR UPDATE`,
        [normalizedTenantId, normalizedUserId]
      );
      if (!principal.rows[0]?.active) {
        throw Object.assign(new Error("Principal is disabled"), { status: 403 });
      }

      const rows = [];
      for (const [key, value] of Object.entries(configuration)) {
        const result = await client.query(
          `INSERT INTO ${this.tableName} (tenant_id, principal_type, principal_id, key, value, updated_at)
           VALUES ($1, 'user', $2, $3, $4::jsonb, NOW())
           ON CONFLICT (tenant_id, principal_type, principal_id, key)
           DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()
           RETURNING key, value, updated_at`,
          [normalizedTenantId, normalizedUserId, key, JSON.stringify(value)]
        );
        rows.push(result.rows[0]);
      }

      return {
        tenantCreated,
        principalCreated,
        scope: {
          tenantId: normalizedTenantId,
          principalType: "user",
          principalId: normalizedUserId,
          userId: normalizedUserId,
          accountId: null
        },
        configuration: rows
      };
    }, audit);
  }

  async getPrincipal({ tenantId, principalType, principalId }) {
    await this.initialize();
    const result = await this.pool.query(
      `SELECT * FROM ${this.namespace.tenantPrincipalsTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3`,
      [tenantId, principalType, principalId]
    );
    return result.rows[0] ?? null;
  }

  async listPrincipals(tenantId, principalType, { limit = 50 } = {}) {
    await this.initialize();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const result = await this.pool.query(
      `SELECT * FROM ${this.namespace.tenantPrincipalsTable}
       WHERE tenant_id=$1 AND principal_type=$2
       ORDER BY principal_id LIMIT $3`,
      [tenantId, principalType, safeLimit]
    );
    return result.rows;
  }

  async updatePrincipal({ tenantId, principalType, principalId, active, metadata }, audit = null) {
    await this.initialize();
    return this.transactionWithAudit(async (client) => {
      const result = await client.query(
        `UPDATE ${this.namespace.tenantPrincipalsTable}
         SET active=COALESCE($4, active),
             metadata=CASE WHEN $5::jsonb IS NULL THEN metadata ELSE $5::jsonb END,
             updated_at=NOW()
         WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3
         RETURNING *`,
        [tenantId, principalType, principalId, active ?? null,
          metadata === undefined ? null : JSON.stringify(redactObject(metadata, false))]
      );
      if (!result.rows[0]) throw Object.assign(new Error("Principal was not found"), { status: 404 });
      return result.rows[0];
    }, audit);
  }

  async assertActivePrincipal({ tenantId, principalType, principalId }) {
    const tenant = await this.getTenant(tenantId);
    if (!tenant) throw Object.assign(new Error("Tenant was not found"), { status: 404 });
    if (!tenant.active) throw Object.assign(new Error("Tenant is disabled"), { status: 403 });
    const principal = await this.getPrincipal({ tenantId, principalType, principalId });
    if (!principal) throw Object.assign(new Error("Principal was not found"), { status: 404 });
    if (!principal.active) throw Object.assign(new Error("Principal is disabled"), { status: 403 });
    return principal;
  }

  async transactionWithAudit(operation, audit = null, suppliedClient = null) {
    const client = suppliedClient ?? await this.pool.connect();
    const ownsClient = !suppliedClient;
    try {
      if (ownsClient) await client.query("BEGIN");
      const result = await operation(client);
      if (audit) await this.insertAudit(client, audit);
      if (ownsClient) await client.query("COMMIT");
      return result;
    } catch (error) {
      if (ownsClient) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (ownsClient) client.release();
    }
  }

  async insertAudit(client, audit) {
    const actor = audit.actor ?? {};
    const target = audit.target ?? {};
    await client.query(
      `INSERT INTO ${this.namespace.adminAuditTable}
        (actor_tenant_id, actor_principal_type, actor_principal_id, actor_auth_method, actor_scopes,
         operation, target_tenant_id, target_principal_type, target_principal_id, target_revision,
         request_id, details)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
      [
        actor.tenantId ?? null,
        actor.principalType ?? null,
        actor.principalId ?? null,
        actor.authMethod ?? null,
        JSON.stringify(actor.scopes ?? []),
        audit.operation,
        target.tenantId ?? null,
        target.principalType ?? null,
        target.principalId ?? null,
        target.revision ?? null,
        audit.requestId ?? null,
        JSON.stringify(redactObject(audit.details ?? {}, false))
      ]
    );
  }
}
