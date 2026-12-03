const IDENTIFIER = /^[a-z][a-z0-9_]*$/;
const MAX_IDENTIFIER_LENGTH = 63;

function assertIdentifier(name) {
  if (!IDENTIFIER.test(name) || name.length > MAX_IDENTIFIER_LENGTH) {
    throw new Error(
      `MCP_SERVER_NAME derives an invalid Postgres identifier (${name}); use a name whose normalized identifiers are at most ${MAX_IDENTIFIER_LENGTH} characters`
    );
  }
  return name;
}

export function normalizeMcpServerName(value = "skeleton-mcp") {
  const name = String(value).trim().toLowerCase();
  if (!name || name.length > 200 || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new Error("MCP_SERVER_NAME must start with a letter or digit and contain only letters, digits, '.', '_' or '-'");
  }
  return name;
}

export function deriveNamespaceNames(mcpServerName = "skeleton-mcp") {
  const mcpName = normalizeMcpServerName(mcpServerName);
  let postgres = mcpName.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(postgres)) postgres = `mcp_${postgres}`;

  const names = {
    mcpName,
    postgres,
    configTable: assertIdentifier(`${postgres}_config`),
    namespaceMetadataTable: assertIdentifier(`${postgres}_namespace_metadata`),
    agentConfigTable: assertIdentifier(`${postgres}_agent_config`),
    agentConfigRevisionsTable: assertIdentifier(`${postgres}_agent_config_revisions`),
    toolsRegistrationTable: assertIdentifier(`${postgres}_tools_registration`),
    semanticMemoriesTable: assertIdentifier(`${postgres}_semantic_memories`),
    episodicMemoriesTable: assertIdentifier(`${postgres}_episodic_memories`),
    proceduralMemoriesTable: assertIdentifier(`${postgres}_procedural_memories`),
    toolMemoriesTable: assertIdentifier(`${postgres}_tool_memories`),
    toolExecutionEventsTable: assertIdentifier(`${postgres}_tool_execution_events`),
    agentTasksTable: assertIdentifier(`${postgres}_agent_tasks`),
    agentSchedulesTable: assertIdentifier(`${postgres}_agent_schedules`),
    agentScheduleRunsTable: assertIdentifier(`${postgres}_agent_schedule_runs`),
    agentScheduleGrantsTable: assertIdentifier(`${postgres}_agent_schedule_grants`),
    tenantsTable: assertIdentifier(`${postgres}_tenants`),
    tenantPrincipalsTable: assertIdentifier(`${postgres}_tenant_principals`),
    adminAuditTable: assertIdentifier(`${postgres}_admin_audit`),
    migrationsTable: assertIdentifier(`${postgres}_schema_migrations`),
    semanticMemoriesIndex: assertIdentifier(`${postgres}_semantic_memories_scope_idx`),
    episodicMemoriesIndex: assertIdentifier(`${postgres}_episodic_memories_scope_idx`),
    tasksScopeIndex: assertIdentifier(`${postgres}_tasks_scope_idx`),
    langGraphSchema: assertIdentifier(`${postgres}_langgraph`),
    pgBossSchema: assertIdentifier(`${postgres}_pgboss`)
  };

  const identifiers = Object.entries(names)
    .filter(([key]) => key.endsWith("Table") || key.endsWith("Schema") || key.endsWith("Index"))
    .map(([, value]) => value);
  if (new Set(identifiers).size !== identifiers.length) {
    throw new Error("MCP_SERVER_NAME produces colliding Postgres object identifiers");
  }

  return names;
}

export function normalizeVaultNamespace(mcpServerName = "skeleton-mcp") {
  return normalizeMcpServerName(mcpServerName).replace(/[^a-z0-9._-]/g, "-");
}

export { MAX_IDENTIFIER_LENGTH };
