import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { env } from "../config/env.js";
import { deriveNamespaceNames } from "../config/namespace.js";
import { getAuthenticatedContext } from "../auth/context.js";
import {
  assertScope,
  assertTenantAccess,
  authorize,
  authorizeAgentConfig,
  authorizeTenancy,
  usesScopeAuthorization
} from "../auth/authorization.js";
import { validateAgentConfig } from "../agent/config.js";
import { assertSafeInferenceUrl } from "../agent/config.js";
import { AgentService } from "../agent/service.js";
import { ToolRegistry } from "../agent/toolRegistry.js";
import { ScheduleService } from "../agent/schedules.js";
import { registerScheduleTools, SCHEDULE_TOOL_CATALOG } from "../agent/scheduleTools.js";
import { ConfigStore } from "../services/configStore.js";
import { VaultService } from "../services/vault.js";
import { redactObject } from "../services/security.js";
import {
  UNIDO_TOOL_CATALOG,
  buildExampleArguments,
  registerUnidoTools
} from "./unidoTools.js";
import {
  UNIDO_OPERATIONS,
  getUnidoOperationByMethodPath,
  getUnidoOperationByToolName
} from "../services/unidoOperations.js";
import { normalizeVaultNamespace } from "../config/namespace.js";
import {
  createBearerToken,
  createVaultTokenEntry,
  mergeVaultTokenIndex,
  resolveTenantPrincipalScope,
  getVaultTenantPrincipalTokenIndexPath,
  getVaultTokenIndexPath,
  normalizePrincipalIdForPath,
  normalizeTenantIdForPath
} from "../config/vaultAuthTokenIndex.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const AGENT_TOOL_CATALOG = [
  "agent_config_get", "agent_config_set", "agent_config_update", "agent_config_delete",
  "agent_config_validate", "agent_config_test_connection", "agent_goal", "agent_task_status",
  "agent_task_resume", "agent_task_cancel", "agent_compositions_list", "agent_composition_run",
  "agent_memory_search", "agent_memory_add",
  "agent_config_user_get", "agent_config_user_list", "agent_config_user_set",
  "agent_config_user_update", "agent_config_user_delete"
].map((name) => ({
  name,
  category: name.includes("_set") || name.includes("_update") || name.includes("_delete") ||
    name.includes("_test_") || name.endsWith("_cancel") || name.endsWith("_resume") ||
    name.endsWith("_add") ? "mutating" : "read-only-or-execution",
  risk: "medium",
  description: `Namespaced, authenticated agent capability: ${name}`,
  requiresAuthorizationKey: name.includes("_set") || name.includes("_update") ||
    name.includes("_delete") || name.includes("_test_") || name.endsWith("_add"),
  parameters: []
}));

const TOOL_CATALOG = [
  ...[
    ["proxy_user_initialize", "mutating", false, "Initialize the trusted proxy caller under its platform tenant."],
    ["config_list", "read-only", false, "List Postgres configuration rows for the authenticated/default principal."],
    ["config_get", "read-only", false, "Read one Postgres configuration value for the authenticated/default principal."],
    ["config_set", "mutating", true, "Set a non-secret Postgres configuration value for the authenticated/default principal."],
    ["config_delete", "mutating", true, "Delete one Postgres configuration value for the authenticated/default principal."],
    ["token_rotation_config", "read-only", false, "Resolve global and principal-scoped token rotation interval settings."],
    ["vault_agent_token_read", "read-only", true, "Read Vault Agent token sink metadata; raw token requires explicit admin authorization."]
  ].map(([name, category, requiresAuthorizationKey, description]) => ({
    name,
    category,
    risk: category === "mutating" ? "medium" : "low",
    description,
    requiresAuthorizationKey,
    parameters: []
  })),
  {
    name: "vault_seed_http_token",
    category: "mutating",
    risk: "high",
    description: "Generate and seed a scoped bearer token in the MCP Vault token index.",
    requiresAuthorizationKey: true,
    parameters: []
  },
  {
    name: "vault_seed_oauth_token",
    category: "mutating",
    risk: "high",
    description: "Seed a provided OAuth access token in the MCP Vault token index.",
    requiresAuthorizationKey: true,
    parameters: []
  },
  ...["token_lookup_self", "token_renew_self", "token_create", "token_revoke", "token_revoke_self"].map((name) => ({
    name,
    category: name === "token_lookup_self" ? "read-only" : "mutating",
    risk: "high",
    description: `Admin-authorized Vault token lifecycle operation: ${name}`,
    requiresAuthorizationKey: true,
    parameters: []
  })),
  {
    name: "service_connection_info",
    category: "read-only",
    risk: "low",
    description: "Return MCP server and UNIDO Statistics Portal API connection details.",
    requiresAuthorizationKey: false,
    parameters: []
  },
  {
    name: "service_scope_info",
    category: "read-only",
    risk: "low",
    description:
      "Return app/tenant/principal scoping metadata used by Postgres config and Vault token index paths.",
    requiresAuthorizationKey: false,
    parameters: [
      {
        name: "tenantId",
        type: "string",
        required: true,
        notes: "Tenant identifier to scope config and Vault paths"
      },
      {
        name: "userId",
        type: "string",
        required: false,
        notes: "Provide either userId or accountId"
      },
      {
        name: "accountId",
        type: "string",
        required: false,
        notes: "Provide either accountId or userId"
      }
    ]
  },
  {
    name: "service_list_endpoints",
    category: "read-only",
    risk: "low",
    description:
      "List every documented UNIDO API operation with its dedicated MCP tool, classification, and source document.",
    requiresAuthorizationKey: false,
    parameters: []
  },
  {
    name: "service_health_check",
    category: "read-only",
    risk: "low",
    description: "Probe UNIDO Statistics Portal API reachability via a documented lightweight endpoint (performs a live HTTP request).",
    requiresAuthorizationKey: false,
    parameters: []
  },
  ...UNIDO_TOOL_CATALOG,
  {
    name: "unido_operation_schema",
    category: "read-only",
    risk: "low",
    description:
      "Discover one documented UNIDO API operation: parameters, schemas, enums, classification, and a schema-valid example call (never executed).",
    requiresAuthorizationKey: false,
    parameters: [
      { name: "toolName", type: "string", required: false, notes: "Provide toolName or method+path" },
      { name: "method", type: "string", required: false },
      { name: "path", type: "string", required: false, notes: "Documented path template, e.g. /sdg/{countryCode}" }
    ]
  },
  ...[
    ["agent_credential_set", "mutating", "Create or update a scoped inference credential in Vault; the secret value is never returned."],
    ["agent_credential_rotate", "mutating", "Rotate a scoped inference credential in Vault, replacing the stored secret value."],
    ["agent_credential_delete", "mutating", "Delete a scoped inference credential from Vault."],
    ["agent_credential_inspect", "read-only", "Inspect redacted metadata for a scoped inference credential without returning secret values."]
  ].map(([name, category, description]) => ({
    name,
    category,
    risk: category === "mutating" ? "high" : "low",
    description,
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true, notes: "Credential name within the authenticated scope" },
      ...(name === "agent_credential_set" || name === "agent_credential_rotate"
        ? [{ name: "apiKey", type: "string", required: true, notes: "Secret value stored in Vault; never echoed back" }]
        : []),
      { name: "authorizationKey", type: "string", required: false }
    ]
  })),
  {
    name: "service_api_request",
    category: "read-only-or-mutating",
    risk: "variable",
    description:
      "Generic UNIDO API HTTP call with host/auth safeguards; prefer dedicated unido_* tools.",
    requiresAuthorizationKey: true,
    parameters: [
      {
        name: "method",
        type: "string",
        required: true
      },
      {
        name: "path",
        type: "string",
        required: true
      },
      {
        name: "query",
        type: "object<string, string|number|boolean>",
        required: false
      },
      {
        name: "body",
        type: "json",
        required: false
      },
      {
        name: "headers",
        type: "object<string, string>",
        required: false
      },
      {
        name: "authorizationKey",
        type: "string",
        required: false,
        notes:
          "Required for mutating methods using key-based authorization when MCP_ADMIN_AUTH_KEY is configured; OAuth scope authorization does not use this key"
      }
    ]
  },
  ...[
    ["tenancy_tenant_get", "read-only", "Get an administered tenant."],
    ["tenancy_tenant_list", "read-only", "List administered tenants."],
    ["tenancy_tenant_create", "mutating", "Create an administered tenant."],
    ["tenancy_tenant_update", "mutating", "Update tenant status or metadata."],
    ["tenancy_tenant_disable", "mutating", "Disable an administered tenant."],
    ["tenancy_user_get", "read-only", "Get an administered tenant user."],
    ["tenancy_user_list", "read-only", "List users in an administered tenant."],
    ["tenancy_user_create", "mutating", "Create an administered tenant user."],
    ["tenancy_user_update", "mutating", "Update tenant-user status or metadata."],
    ["tenancy_user_disable", "mutating", "Disable an administered tenant user."],
    ["tenancy_account_get", "read-only", "Get an administered tenant account."],
    ["tenancy_account_list", "read-only", "List accounts in an administered tenant."],
    ["tenancy_account_create", "mutating", "Create an administered tenant account."],
    ["tenancy_account_update", "mutating", "Update tenant-account status or metadata."],
    ["tenancy_account_disable", "mutating", "Disable an administered tenant account."]
  ].map(([name, category, description]) => ({
    name,
    category,
    risk: category === "mutating" ? "high" : "low",
    description,
    requiresAuthorizationKey: category === "mutating",
    parameters: []
  }))
];

const PGBOSS_QUEUE_POLICIES = [
  "standard",
  "short",
  "singleton",
  "stately",
  "exclusive",
  "key_strict_fifo"
];

const PGBOSS_TOOL_CATALOG = [
  {
    name: "pgboss_health",
    category: "read-only",
    risk: "low",
    description: "pg-boss healthcheck: start state, schema installation, and schema version.",
    requiresAuthorizationKey: false,
    parameters: []
  },
  {
    name: "pgboss_status",
    category: "read-only",
    risk: "low",
    description:
      "pg-boss operational status: redacted connection info, schema version, maintenance/timekeeping state.",
    requiresAuthorizationKey: false,
    parameters: []
  },
  {
    name: "pgboss_get_queues",
    category: "read-only",
    risk: "low",
    description: "List pg-boss queues with configuration and job counts.",
    requiresAuthorizationKey: false,
    parameters: [{ name: "names", type: "string[]", required: false }]
  },
  {
    name: "pgboss_get_queue",
    category: "read-only",
    risk: "low",
    description: "Get a single pg-boss queue with configuration and job counts (queue size).",
    requiresAuthorizationKey: false,
    parameters: [{ name: "name", type: "string", required: true }]
  },
  {
    name: "pgboss_get_queue_stats",
    category: "read-only",
    risk: "low",
    description: "Historical queue stats snapshots (requires persistQueueStats on a monitor instance).",
    requiresAuthorizationKey: false,
    parameters: [{ name: "name", type: "string", required: true }]
  },
  {
    name: "pgboss_get_job",
    category: "read-only",
    risk: "low",
    description: "Fetch a single pg-boss job by queue name and job id, including metadata.",
    requiresAuthorizationKey: false,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "id", type: "string", required: true }
    ]
  },
  {
    name: "pgboss_find_jobs",
    category: "read-only",
    risk: "low",
    description: "Find pg-boss jobs in a queue by id, singleton key, data match, or queued state.",
    requiresAuthorizationKey: false,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "id", type: "string", required: false },
      { name: "key", type: "string", required: false },
      { name: "data", type: "object", required: false },
      { name: "queued", type: "boolean", required: false },
      { name: "limit", type: "positive-integer", required: false },
      { name: "after", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_get_schedules",
    category: "read-only",
    risk: "low",
    description: "List pg-boss schedules (cron/rrule recurring jobs), optionally filtered by queue and key.",
    requiresAuthorizationKey: false,
    parameters: [
      { name: "name", type: "string", required: false },
      { name: "key", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_preview_schedule",
    category: "read-only",
    risk: "low",
    description: "Preview the next occurrences of a cron expression or RFC 5545 rrule in a timezone.",
    requiresAuthorizationKey: false,
    parameters: [
      { name: "cron", type: "string", required: true },
      { name: "tz", type: "string", required: false, notes: "IANA timezone, default UTC" },
      { name: "count", type: "positive-integer", required: false, notes: "1-1000, default 5" }
    ]
  },
  {
    name: "pgboss_create_queue",
    category: "mutating",
    risk: "medium",
    description: "Create a pg-boss queue with policy, retry, expiration, retention, and dead-letter options.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "options", type: "object", required: false, notes: "policy/partition/deadLetter/retry/expire/retention" },
      { name: "authorizationKey", type: "string", required: false, notes: "Required for key-based authorization when MCP_ADMIN_AUTH_KEY is configured; OAuth scope authorization does not use this key" }
    ]
  },
  {
    name: "pgboss_update_queue",
    category: "mutating",
    risk: "medium",
    description: "Update pg-boss queue options (retry, expiration, retention, dead letter).",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "options", type: "object", required: true },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_delete_queue",
    category: "mutating",
    risk: "high",
    description: "Delete a pg-boss queue and its jobs.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_purge_queue",
    category: "mutating",
    risk: "high",
    description: "Delete jobs from a pg-boss queue by scope: queued (pending), stored (completed/failed), or all.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "scope", type: "enum: queued|stored|all", required: false, notes: "default queued" },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_send",
    category: "mutating",
    risk: "medium",
    description:
      "Send a job to a pg-boss queue with full options (priority, startAfter, singleton, retries, expiration, retention, dead letter).",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "data", type: "object", required: false },
      { name: "options", type: "object", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_send_after",
    category: "mutating",
    risk: "medium",
    description: "Send a delayed job: after an ISO 8601 timestamp or a number of seconds.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "after", type: "string|number", required: true, notes: "ISO timestamp or seconds" },
      { name: "data", type: "object", required: false },
      { name: "options", type: "object", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_send_throttled",
    category: "mutating",
    risk: "medium",
    description: "Send a job throttled to at most one per interval (seconds), optionally per key.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "seconds", type: "positive-integer", required: true },
      { name: "key", type: "string", required: false },
      { name: "data", type: "object", required: false },
      { name: "options", type: "object", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_send_debounced",
    category: "mutating",
    risk: "medium",
    description: "Send a job debounced to the last submission within an interval (seconds), optionally per key.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "seconds", type: "positive-integer", required: true },
      { name: "key", type: "string", required: false },
      { name: "data", type: "object", required: false },
      { name: "options", type: "object", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_insert_jobs",
    category: "mutating",
    risk: "medium",
    description: "Bulk-insert jobs into a pg-boss queue.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "jobs", type: "object[]", required: true },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_schedule",
    category: "mutating",
    risk: "medium",
    description:
      "Create/update a recurring schedule for a queue using a cron expression or RFC 5545 rrule, with timezone, key, and job options.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "cron", type: "string", required: true, notes: "5-field cron or RFC 5545 rrule" },
      { name: "data", type: "object", required: false },
      { name: "options", type: "object", required: false, notes: "tz/key/missed + send options" },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_unschedule",
    category: "mutating",
    risk: "medium",
    description: "Remove a schedule by queue name and optional key.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "key", type: "string", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_fetch_jobs",
    category: "mutating",
    risk: "medium",
    description:
      "Manually fetch (claim) jobs from a queue, marking them active. Pull-based alternative to worker handlers.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "batchSize", type: "positive-integer", required: false, notes: "default 1" },
      { name: "includeMetadata", type: "boolean", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_cancel_jobs",
    category: "mutating",
    risk: "medium",
    description: "Cancel one or more jobs by id.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "ids", type: "string|string[]", required: true },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_resume_jobs",
    category: "mutating",
    risk: "medium",
    description: "Resume one or more cancelled jobs by id.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "ids", type: "string|string[]", required: true },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_retry_jobs",
    category: "mutating",
    risk: "medium",
    description: "Queue one or more failed jobs for retry by id.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "ids", type: "string|string[]", required: true },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_delete_jobs",
    category: "mutating",
    risk: "high",
    description: "Delete one or more jobs by id.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "ids", type: "string|string[]", required: true },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_complete_jobs",
    category: "mutating",
    risk: "medium",
    description: "Mark one or more active jobs completed, with optional output data.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "ids", type: "string|string[]", required: true },
      { name: "data", type: "object", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_fail_jobs",
    category: "mutating",
    risk: "medium",
    description: "Mark one or more active jobs failed (triggers retry/dead-letter policy), with optional error data.",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: true },
      { name: "ids", type: "string|string[]", required: true },
      { name: "data", type: "object", required: false },
      { name: "authorizationKey", type: "string", required: false }
    ]
  },
  {
    name: "pgboss_supervise",
    category: "mutating",
    risk: "medium",
    description: "Run one on-demand pg-boss maintenance pass (expiration, retention, monitoring).",
    requiresAuthorizationKey: true,
    parameters: [
      { name: "name", type: "string", required: false, notes: "Limit the pass to one queue" },
      { name: "authorizationKey", type: "string", required: false }
    ]
  }
];

function isMutatingOperation(method) {
  return MUTATING_METHODS.has(normalizeMethod(method));
}

function inferIntentSignals({
  intent = "",
  method = "",
  path = "",
  operationType = ""
}) {
  const normalizedIntent = String(intent).toLowerCase();
  const normalizedPath = String(path).toLowerCase();
  const normalizedOperation = String(operationType).toLowerCase();
  const matches = (operation, keywords, pathPrefix) =>
    normalizedOperation === operation ||
    keywords.some((keyword) => normalizedIntent.includes(keyword)) ||
    (pathPrefix ? normalizedPath.startsWith(pathPrefix) : false);

  return {
    wantsDatasetQuery: matches("dataset_query", ["dataset", "indstat", "mva", "variable", "activity data"], "/dataset/get"),
    wantsDownloadExport: matches("download_export", ["download", "export", "xls", "csv", "file"], "/dataset/download"),
    wantsCountryProfile: matches("country_profile", ["country profile", "profile"], "/countryprofile"),
    wantsCip: matches("cip", ["cip", "competitive industrial performance"], "/cip"),
    wantsSdg: matches("sdg", ["sdg", "9.2", "sustainable development"], "/sdg"),
    wantsLatestTrends: matches("latest_trends", ["latest trends", "trend"], "/latesttrends"),
    wantsSdmx: matches("sdmx", ["sdmx", "dataflow", "datastructure", "data structure"], "/sdmx"),
    wantsScopedInfo:
      normalizedOperation === "scoped" ||
      normalizedIntent.includes("scope") ||
      normalizedIntent.includes("tenant") ||
      normalizedIntent.includes("vault") ||
      normalizedIntent.includes("postgres"),
    wantsDiscovery:
      normalizedOperation === "discover" ||
      normalizedIntent.includes("discover") ||
      normalizedIntent.includes("schema") ||
      normalizedIntent.includes("endpoint")
  };
}

function suggestToolSequence({ intent, method, path, operationType }) {
  const sequence = [
    {
      tool: "service_connection_info",
      reason: "Establish runtime connection/auth/scope context before any call."
    },
    {
      tool: "service_health_check",
      reason: "Verify UNIDO Statistics Portal API reachability."
    }
  ];

  const signals = inferIntentSignals({ intent, method, path, operationType });

  if (signals.wantsDiscovery || !method) {
    sequence.push({
      tool: "service_list_endpoints",
      reason: "Discover the documented UNIDO operations and their dedicated tools."
    });
    sequence.push({
      tool: "unido_operation_schema",
      reason: "Fetch the exact parameter schema and a schema-valid example for one operation."
    });
  }

  if (signals.wantsScopedInfo) {
    sequence.push({
      tool: "service_scope_info",
      reason: "Resolve tenant/principal scope details before scoped workflows."
    });
  }

  const matchedOperation =
    method && path ? getUnidoOperationByMethodPath(method, path) : undefined;
  if (matchedOperation) {
    sequence.push({
      tool: matchedOperation.toolName,
      reason: `Dedicated tool for ${matchedOperation.method} ${matchedOperation.path}.`
    });
  } else if (signals.wantsDownloadExport) {
    sequence.push(
      {
        tool: "unido_dataset_download_xls_prepare",
        reason: "Prepare a server-side XLS export (mutating; admin authorization required). Use unido_dataset_download_csv_prepare for CSV."
      },
      {
        tool: "unido_dataset_download_check_by_file_name",
        reason: "Poll export readiness before downloading."
      },
      {
        tool: "unido_dataset_download_by_file_name",
        reason: "Download the prepared export file."
      }
    );
  } else if (signals.wantsDatasetQuery) {
    sequence.push(
      {
        tool: "unido_dataset_get_dataset_by_type",
        reason: "Resolve dataset metadata (countries, variables, activities, periods) before querying."
      },
      {
        tool: "unido_dataset_get_data",
        reason: "Query dataset observations with a validated criteria body."
      }
    );
  } else if (signals.wantsSdmx) {
    sequence.push(
      {
        tool: "unido_sdmx_dataflow_by_flow_id_by_version",
        reason: "Resolve the SDMX dataflow before requesting data."
      },
      {
        tool: "unido_sdmx_data_by_flow_id_by_version_by_key",
        reason: "Retrieve SDMX observations for a series key."
      }
    );
  } else if (signals.wantsCip) {
    sequence.push({
      tool: "unido_cip_data_by_country_code",
      reason: "Dedicated CIP tools cover hierarchy, scores, and country data."
    });
  } else if (signals.wantsSdg) {
    sequence.push({
      tool: "unido_sdg_by_country_code",
      reason: "Dedicated SDG 9 tools cover profiles, scores, and groups."
    });
  } else if (signals.wantsLatestTrends) {
    sequence.push({
      tool: "unido_latest_trends_country_profile_by_country_code",
      reason: "Dedicated latest-trends tools cover profiles and group lists."
    });
  } else if (signals.wantsCountryProfile) {
    sequence.push({
      tool: "unido_country_profile_by_country_code",
      reason: "Dedicated country-profile tools cover profiles, groups, and comparisons."
    });
  } else if (method || path) {
    sequence.push({
      tool: "service_api_request",
      reason: "Use generic request mode only for endpoints without a dedicated unido_* tool."
    });
  }

  return sequence;
}

function normalizeMethod(method) {
  return String(method ?? "GET")
    .trim()
    .toUpperCase();
}

function normalizePath(path) {
  const raw = String(path ?? "").trim();
  if (!raw) {
    return "/";
  }

  return raw.startsWith("/") ? raw : `/${raw}`;
}

export function createMcpServer({
  name,
  version,
  serviceClient,
  pgBossService,
  configStore: suppliedConfigStore,
  vaultService: suppliedVaultService,
  agentService: suppliedAgentService,
  scheduleService: suppliedScheduleService
}) {
  const server = new McpServer({
    name,
    version
  });

  const adminAuthKey = process.env.MCP_ADMIN_AUTH_KEY;
  const authzMode = String(process.env.MCP_AUTHZ_MODE ?? env.authzMode).toLowerCase();
  const mcpServerName = String(name ?? env.mcpServerName);
  const namespace = deriveNamespaceNames(mcpServerName);
  const postgresConfig = process.env.POSTGRES_CONNECTION_STRING
    ? { connectionString: process.env.POSTGRES_CONNECTION_STRING }
    : {
        host: process.env.POSTGRES_HOST ?? env.postgres.host,
        port: Number(process.env.POSTGRES_PORT ?? env.postgres.port),
        database: process.env.POSTGRES_DB ?? env.postgres.database,
        user: process.env.POSTGRES_USER ?? env.postgres.user,
        password: process.env.POSTGRES_PASSWORD ?? env.postgres.password
      };
  const configStore = suppliedConfigStore ?? new ConfigStore(postgresConfig, {
    mcpServerName,
    legacyAppName: process.env.APP_NAME ?? env.legacyAppName
  });
  const vaultService = suppliedVaultService ?? new VaultService({
    ...env.vault,
    endpoint: process.env.VAULT_ADDR ?? env.vault.endpoint,
    token: process.env.VAULT_TOKEN ?? env.vault.token,
    kvMount: process.env.VAULT_KV_MOUNT ?? env.vault.kvMount,
    configStore,
    runtimeEnv: env
  });
  const registry = new ToolRegistry({ adminAuthKey, authzMode });
  const originalRegisterTool = server.registerTool.bind(server);
  server.registerTool = (toolName, config, handler) => {
    const guardedHandler = async (args) => {
      const metadata = getAuthenticatedContext()?.metadata;
      if (
        metadata?.proxy &&
        toolName !== "proxy_user_initialize" &&
        typeof configStore.assertActivePrincipal === "function"
      ) {
        try {
          await configStore.assertActivePrincipal({
            tenantId: metadata.tenantId,
            principalType: "user",
            principalId: metadata.userId
          });
        } catch (error) {
          return {
            ...asText(classifyToolError(error)),
            isError: true
          };
        }
      }
      return handler(args);
    };
    const registered = originalRegisterTool(toolName, config, guardedHandler);
    if (config.enabled === false) registered.enabled = false;
    const catalogEntry = [...TOOL_CATALOG, ...PGBOSS_TOOL_CATALOG, ...AGENT_TOOL_CATALOG, ...SCHEDULE_TOOL_CATALOG]
      .find((entry) => entry.name === toolName);
    registry.register(toolName, config, guardedHandler, {
      requiresAuthorizationKey: Boolean(catalogEntry?.requiresAuthorizationKey)
    });
    return registered;
  };
  const agentService = suppliedAgentService ?? new AgentService({
    configStore,
    vaultService,
    pgBossService,
    queueName: `${namespace.postgres}.agent.tasks`,
    registry,
    serverName: mcpServerName,
    workerEnabled: env.agent.workerEnabled,
    maxGoalBytes: env.agent.maxGoalBytes,
    maxTaskRunTimeMs: env.agent.maxTaskRunTimeMs
  });
  const scheduleService = suppliedScheduleService ?? new ScheduleService({
    agentService, pgBossService, triggerQueueName: `${namespace.postgres}.agent.schedule-triggers`
  });
  agentService.scheduleService = scheduleService;
  const defaultTenantId =
    String(process.env.MCP_CONFIG_DEFAULT_TENANT_ID ?? "default").trim() ||
    "default";
  const defaultUserId =
    String(process.env.MCP_CONFIG_DEFAULT_USER_ID ?? "default").trim() ||
    "default";
  const defaultAccountId =
    String(process.env.MCP_CONFIG_DEFAULT_ACCOUNT_ID ?? defaultUserId).trim() ||
    defaultUserId;
  const defaultPrincipalType =
    String(process.env.MCP_CONFIG_DEFAULT_PRINCIPAL_TYPE ?? "user")
      .trim()
      .toLowerCase() === "account"
      ? "account"
      : "user";

  function getScopeModel(scope = {}) {
    const resolvedScope = resolveTenantPrincipalScope(scope, {
      defaultTenantId,
      defaultPrincipalType,
      defaultPrincipalId:
        defaultPrincipalType === "account" ? defaultAccountId : defaultUserId
    });

    return {
      appName: mcpServerName,
      mcpServerName,
      tenantId: resolvedScope.tenantId,
      tenantIdPathSegment: normalizeTenantIdForPath(resolvedScope.tenantId),
      principalType: resolvedScope.principalType,
      principalId: resolvedScope.principalId,
      principalIdPathSegment: normalizePrincipalIdForPath(
        resolvedScope.principalId
      ),
      userId: resolvedScope.userId,
      accountId: resolvedScope.accountId,
      postgres: {
        tableName: namespace.configTable,
        primaryKey: ["tenant_id", "principal_type", "principal_id", "key"],
        scope: "tenant_and_principal"
      },
      vault: {
        tokenIndexPath: getVaultTenantPrincipalTokenIndexPath(
          mcpServerName,
          resolvedScope
        ),
        scope: "tenant_and_principal"
      }
    };
  }

  function asText(value) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(value, null, 2)
        }
      ]
    };
  }

  function classifyToolError(error) {
    const status = Number(error?.status ?? error?.statusCode ?? 500);
    const message = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      status: Number.isFinite(status) ? status : 500,
      error: message
    };
  }

  function withErrorHandling(handler) {
    return async (args) => {
      try {
        return asText(await handler(args));
      } catch (error) {
        return {
          ...asText(classifyToolError(error)),
          isError: true
        };
      }
    };
  }

  function assertAuthorized(authorizationKey) {
    authorize({ authorizationKey, adminAuthKey, mode: authzMode });
  }

  function assertAgentAdmin(authorizationKey) {
    assertVaultAdmin(authorizationKey, "Agent administration");
  }

  function assertTenancyAdmin(authorizationKey) {
    authorizeTenancy({
      authorizationKey,
      adminAuthKey,
      mode: authzMode,
      requireConfiguredKey: true,
      operation: "Tenancy administration"
    });
  }

  function assertAgentConfigAdmin(authorizationKey, tenantId) {
    authorizeAgentConfig({
      authorizationKey,
      adminAuthKey,
      mode: authzMode,
      requireConfiguredKey: true,
      operation: "Cross-user agent configuration administration"
    });
    if (usesScopeAuthorization(authzMode)) assertTenantAccess(tenantId);
  }

  function adminAudit(operation, target = {}, details = {}) {
    const context = getAuthenticatedContext();
    const identity = context?.metadata ?? {};
    const actor = identity.actor ?? identity;
    return {
      operation,
      actor: {
        tenantId: actor.tenantId,
        principalType: actor.principalType,
        principalId: actor.principalId ?? actor.accountId ?? actor.userId,
        authMethod: actor.authMethod,
        scopes: identity.scopes ?? []
      },
      target,
      requestId: context?.requestId,
      details
    };
  }

  function assertVaultAdmin(authorizationKey, operation = "Vault token administration") {
    authorize({ authorizationKey, adminAuthKey, mode: authzMode, requiredScope: "mcp:admin", requireConfiguredKey: true, operation });
  }

  function parseTokenExpiry(value) {
    if (value === undefined || value === null || value === "") return undefined;
    const raw = String(value).trim();
    const timestamp = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
    if (!Number.isFinite(timestamp)) {
      throw Object.assign(new Error("expiresAt must be an ISO timestamp or unix seconds"), { status: 400 });
    }
    return new Date(timestamp).toISOString();
  }

  async function seedVaultHttpToken({
    token, tokenType, tenantId, userId, accountId, tokenId, scopes, audience, allowedTenantIds, expiresAt
  }) {
    const scope = resolveTenantPrincipalScope(
      { tenantId, userId, accountId },
      {
        defaultTenantId: configStore.defaultScope?.tenantId ?? "default",
        defaultPrincipalType: configStore.defaultScope?.principalType ?? "user",
        defaultPrincipalId: configStore.defaultScope?.principalId ?? "default"
      }
    );
    if (typeof configStore.assertActivePrincipal === "function") {
      await configStore.assertActivePrincipal(scope);
    }
    const indexPath = env.transport.http.tokenIndexPath || getVaultTokenIndexPath(mcpServerName);
    const existing = await vaultService.getSecret(indexPath).catch((error) => {
      if (Number(error?.statusCode ?? error?.response?.statusCode) === 404) return null;
      throw error;
    });
    const { tokenHash, entry } = createVaultTokenEntry({
      tenantId: scope.tenantId,
      userId: scope.userId ?? undefined,
      accountId: scope.accountId ?? undefined,
      tokenId,
      token,
      scopes,
      audience,
      allowedTenantIds,
      expiresAt: parseTokenExpiry(expiresAt),
      tokenType
    });
    const payload = mergeVaultTokenIndex(existing, {
      userId: scope.userId ?? undefined,
      accountId: scope.accountId ?? undefined,
      tokenHash,
      entry
    });
    await vaultService.setSecret(indexPath, payload);
    return {
      tokenHash,
      indexPath,
      tenantId: scope.tenantId,
      principalType: scope.principalType,
      principalId: scope.principalId,
      tokenId: entry.tokenId,
      tokenType: entry.tokenType,
      scopes: entry.scopes,
      audience: entry.audience,
      allowedTenantIds: entry.allowedTenantIds ?? [],
      expiresAt: entry.expiresAt ?? null
    };
  }

  function safeVaultTokenResponse(value, includeToken = false) {
    const safe = redactObject(value, false);
    const token = value?.auth?.client_token ?? value?.client_token;
    if (includeToken && token) safe.clientToken = token;
    return safe;
  }

  function assertAgentInvocationAllowed() {
    const metadata = getAuthenticatedContext()?.metadata;
    if (metadata && !metadata.scopes?.includes("mcp:invoke") && !metadata.scopes?.includes("mcp:agent")) {
      throw Object.assign(new Error("Agent execution requires mcp:invoke or mcp:agent scope"), { status: 403 });
    }
  }

  function setAgentExecutionToolsEnabled(enabled) {
    let changed = false;
    for (const toolName of ["agent_goal", "agent_task_status", "agent_task_resume", "agent_task_cancel"]) {
      const registered = server._registeredTools?.[toolName];
      if (registered && registered.enabled !== Boolean(enabled)) {
        registered.enabled = Boolean(enabled);
        changed = true;
      }
    }
    if (changed) server.sendToolListChanged();
  }

  server.registerTool(
    "service_query_suggestion",
    {
      description:
        "Discover MCP tool schemas and get query/tool recommendations for a workflow intent.",
      inputSchema: z.object({
        intent: z.string().min(1).optional(),
        operationType: z
          .enum([
            "discover",
            "read",
            "mutate",
            "dataset_query",
            "download_export",
            "country_profile",
            "cip",
            "sdg",
            "latest_trends",
            "sdmx",
            "scoped"
          ])
          .optional(),
        method: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        includeExamples: z.boolean().optional(),
        includeToolSchemas: z.boolean().optional()
      })
    },
    withErrorHandling(
      async ({
        intent,
        operationType,
        method,
        path,
        includeExamples,
        includeToolSchemas
      }) => {
        const normalizedMethod = method ? normalizeMethod(method) : "";
        const normalizedPath = path ? normalizePath(path) : "";
        const operationIsMutating =
          isMutatingOperation(normalizedMethod) ||
          String(operationType ?? "").toLowerCase() === "mutate";

        const recommendedOrder = suggestToolSequence({
          intent,
          method: normalizedMethod,
          path: normalizedPath,
          operationType
        });

        const response = {
          ok: true,
          status: 200,
          data: {
            summary: {
              intent: intent ?? null,
              operationType: operationType ?? null,
              method: normalizedMethod || null,
              path: normalizedPath || null,
              operationIsMutating,
              adminAuthorizationKeyRequired:
                !usesScopeAuthorization(authzMode) && Boolean(adminAuthKey) && operationIsMutating,
              authorizationMode: usesScopeAuthorization(authzMode) ? "oauth-scopes" : "admin-key"
            },
            recommendedOrder,
            safetyChecks: [
              "Start with service_connection_info and service_health_check before operational calls.",
              "Prefer specialized tools over service_api_request when available.",
              usesScopeAuthorization(authzMode)
                ? "For mutating calls, verify path/method/body and ensure the token grants mcp:write or mcp:admin."
                : "For mutating calls, verify path/method/body and provide authorizationKey if MCP_ADMIN_AUTH_KEY is configured.",
              "For tenant-aware workflows, always supply tenantId and exactly one of userId or accountId to service_scope_info.",
              "Use service_list_endpoints to reduce path/schema mistakes."
            ]
          }
        };

        if (includeExamples !== false) {
          response.data.examples = {
            read: {
              tool: "unido_country_profile_by_country_code",
              arguments: {
                countryCode: "<countryCode>"
              }
            },
            datasetQuery: {
              tool: "unido_dataset_get_data",
              arguments: buildExampleArguments(
                getUnidoOperationByToolName("unido_dataset_get_data")
              )
            },
            mutate: {
              tool: "unido_dataset_download_xls_prepare",
              arguments: buildExampleArguments(
                getUnidoOperationByToolName("unido_dataset_download_xls_prepare")
              )
            }
          };
        }

        if (includeToolSchemas !== false) {
          response.data.toolSchemas = pgBossService
            ? [...TOOL_CATALOG, ...PGBOSS_TOOL_CATALOG, ...AGENT_TOOL_CATALOG, ...SCHEDULE_TOOL_CATALOG]
            : [...TOOL_CATALOG, ...AGENT_TOOL_CATALOG, ...SCHEDULE_TOOL_CATALOG];
        }

        return response;
      }
    )
  );

  server.registerTool(
    "service_connection_info",
    {
      description: "Return MCP server and UNIDO Statistics Portal API connection details.",
      inputSchema: z.object({})
    },
    withErrorHandling(async () => ({
      ok: true,
      status: 200,
      data: {
        server: {
          name,
          version,
          adminAuthConfigured: Boolean(adminAuthKey),
          authorizationMode: usesScopeAuthorization(authzMode) ? "oauth-scopes" : "admin-key",
          authzMode,
          scopeModel: getScopeModel()
        },
        service: serviceClient.getConnectionInfo()
      }
    }))
  );

  server.registerTool(
    "service_scope_info",
    {
      description:
        "Return app/tenant/principal scoping metadata used by Postgres config and Vault token index paths.",
      inputSchema: z.object({
        tenantId: z.string().min(1),
        userId: z.string().min(1).optional(),
        accountId: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ tenantId, userId, accountId }) => {
      if (Boolean(userId) === Boolean(accountId)) {
        throw Object.assign(
          new Error("Provide exactly one of userId or accountId"),
          { status: 400 }
        );
      }

      return {
        ok: true,
        status: 200,
        data: getScopeModel({ tenantId, userId, accountId })
      };
    })
  );

  server.registerTool(
    "service_list_endpoints",
    {
      description:
        "List every documented UNIDO API operation with its dedicated MCP tool, classification, and source document.",
      inputSchema: z.object({})
    },
    withErrorHandling(async () => ({
      ok: true,
      status: 200,
      data: {
        endpoints: serviceClient.listKnownEndpoints()
      }
    }))
  );

  server.registerTool(
    "service_health_check",
    {
      description: "Probe UNIDO Statistics Portal API reachability via a documented lightweight endpoint (performs a live HTTP request).",
      inputSchema: z.object({})
    },
    withErrorHandling(async () => ({
      ok: true,
      status: 200,
      data: await serviceClient.healthCheck()
    }))
  );

  server.registerTool(
    "unido_operation_schema",
    {
      description:
        "Read-only discovery for one documented UNIDO API operation: parameters, request/response schemas, enums, classification, and a schema-valid example call. Never executes the operation.",
      inputSchema: z.object({
        toolName: z.string().min(1).optional(),
        method: z.string().min(1).optional(),
        path: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ toolName, method, path }) => {
      let operation;
      if (toolName) {
        operation = getUnidoOperationByToolName(toolName);
      } else if (method && path) {
        operation = getUnidoOperationByMethodPath(method, normalizePath(path));
      } else {
        throw Object.assign(
          new Error("Provide toolName or both method and path"),
          { status: 400 }
        );
      }
      if (!operation) {
        throw Object.assign(
          new Error("No documented UNIDO operation matches the request; use service_list_endpoints to discover operations"),
          { status: 404 }
        );
      }
      return {
        ok: true,
        status: 200,
        data: {
          operation,
          exampleCall: {
            tool: operation.toolName,
            arguments: buildExampleArguments(operation)
          }
        }
      };
    })
  );

  registerUnidoTools({ server, serviceClient, assertAuthorized, withErrorHandling });

  server.registerTool(
    "service_api_request",
    {
      description:
        "Generic UNIDO API HTTP call restricted to the configured base URL. Prefer the dedicated unido_* tools; mutating methods require admin authorization.",
      inputSchema: z.object({
        method: z.string().min(1),
        path: z.string().min(1),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional(),
        body: z.unknown().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        authorizationKey: z.string().min(1).optional()
      })
    },
    withErrorHandling(
      async ({ method, path, query, body, headers, authorizationKey }) => {
        const normalizedMethod = normalizeMethod(method);
        const normalizedPath = normalizePath(path);

        if (MUTATING_METHODS.has(normalizedMethod)) {
          assertAuthorized(authorizationKey);
        }

        return {
          ok: true,
          status: 200,
          data: await serviceClient.request({
            method: normalizedMethod,
            path: normalizedPath,
            query,
            body,
            headers
          })
        };
      }
    )
  );

  if (pgBossService) {
    const pgBossJobDataSchema = z.record(z.string(), z.unknown());
    const pgBossJobIdsSchema = z.union([
      z.string().min(1),
      z.array(z.string().min(1)).min(1)
    ]);

    const pgBossSendOptionsSchema = z.object({
      id: z.string().min(1).optional(),
      priority: z.number().int().optional(),
      startAfter: z.union([z.string().min(1), z.number().nonnegative()]).optional(),
      singletonKey: z.string().min(1).optional(),
      singletonSeconds: z.number().int().positive().optional(),
      singletonNextSlot: z.boolean().optional(),
      deadLetter: z.string().min(1).optional(),
      retryLimit: z.number().int().nonnegative().optional(),
      retryDelay: z.number().int().nonnegative().optional(),
      retryBackoff: z.boolean().optional(),
      retryDelayMax: z.number().int().positive().optional(),
      expireInSeconds: z.number().int().positive().optional(),
      retentionSeconds: z.number().int().positive().optional(),
      deleteAfterSeconds: z.number().int().nonnegative().optional()
    });

    const pgBossScheduleOptionsSchema = pgBossSendOptionsSchema.extend({
      tz: z.string().min(1).optional(),
      key: z.string().min(1).optional(),
      missed: z.enum(["skip", "once"]).optional()
    });

    const pgBossQueueTuningSchema = {
      expireInSeconds: z.number().int().positive().optional(),
      retentionSeconds: z.number().int().positive().optional(),
      deleteAfterSeconds: z.number().int().nonnegative().optional(),
      retryLimit: z.number().int().nonnegative().optional(),
      retryDelay: z.number().int().nonnegative().optional(),
      retryBackoff: z.boolean().optional(),
      warningQueueSize: z.number().int().positive().optional()
    };

    const pgBossCreateQueueOptionsSchema = z.object({
      policy: z
        .enum([
          "standard",
          "short",
          "singleton",
          "stately",
          "exclusive",
          "key_strict_fifo"
        ])
        .optional(),
      partition: z.boolean().optional(),
      deadLetter: z.string().min(1).optional(),
      retryDelayMax: z.number().int().positive().optional(),
      ...pgBossQueueTuningSchema
    });

    const pgBossUpdateQueueOptionsSchema = z.object({
      deadLetter: z.string().min(1).nullable().optional(),
      ...pgBossQueueTuningSchema
    });

    const pgBossInsertJobSchema = z.object({
      id: z.string().min(1).optional(),
      data: pgBossJobDataSchema.optional(),
      priority: z.number().int().optional(),
      startAfter: z.union([z.string().min(1), z.number().nonnegative()]).optional(),
      singletonKey: z.string().min(1).optional(),
      singletonSeconds: z.number().int().positive().optional(),
      deadLetter: z.string().min(1).optional(),
      retryLimit: z.number().int().nonnegative().optional(),
      retryDelay: z.number().int().nonnegative().optional(),
      retryBackoff: z.boolean().optional(),
      retryDelayMax: z.number().int().positive().optional(),
      expireInSeconds: z.number().int().positive().optional(),
      retentionSeconds: z.number().int().positive().optional(),
      deleteAfterSeconds: z.number().int().nonnegative().optional()
    });

    server.registerTool(
      "pgboss_health",
      {
        description:
          "pg-boss healthcheck: start state, schema installation, and schema version.",
        inputSchema: z.object({})
      },
      withErrorHandling(async () => ({
        ok: true,
        status: 200,
        data: await pgBossService.healthcheck()
      }))
    );

    server.registerTool(
      "pgboss_status",
      {
        description:
          "pg-boss operational status: redacted connection info, schema version, and maintenance/timekeeping state.",
        inputSchema: z.object({})
      },
      withErrorHandling(async () => ({
        ok: true,
        status: 200,
        data: await pgBossService.getStatus()
      }))
    );

    server.registerTool(
      "pgboss_get_queues",
      {
        description:
          "List pg-boss queues with configuration and job counts. Optionally filter by names.",
        inputSchema: z.object({
          names: z.array(z.string().min(1)).min(1).optional()
        })
      },
      withErrorHandling(async ({ names }) => ({
        ok: true,
        status: 200,
        data: { queues: await pgBossService.getQueues(names) }
      }))
    );

    server.registerTool(
      "pgboss_get_queue",
      {
        description:
          "Get one pg-boss queue with configuration and job counts (queued/ready/active/failed/total).",
        inputSchema: z.object({
          name: z.string().min(1)
        })
      },
      withErrorHandling(async ({ name: queueName }) => {
        const queue = await pgBossService.getQueue(queueName);
        if (!queue) {
          throw Object.assign(new Error(`Queue not found: ${queueName}`), {
            status: 404
          });
        }
        return { ok: true, status: 200, data: queue };
      })
    );

    server.registerTool(
      "pgboss_get_queue_stats",
      {
        description:
          "Historical pg-boss queue stats snapshots (requires persistQueueStats on a monitoring instance).",
        inputSchema: z.object({
          name: z.string().min(1)
        })
      },
      withErrorHandling(async ({ name: queueName }) => ({
        ok: true,
        status: 200,
        data: { stats: await pgBossService.getQueueStats(queueName) }
      }))
    );

    server.registerTool(
      "pgboss_get_job",
      {
        description: "Fetch one pg-boss job by queue name and job id, including metadata.",
        inputSchema: z.object({
          name: z.string().min(1),
          id: z.string().min(1)
        })
      },
      withErrorHandling(async ({ name: queueName, id }) => {
        const job = await pgBossService.getJobById(queueName, id);
        if (!job) {
          throw Object.assign(new Error(`Job not found: ${queueName}/${id}`), {
            status: 404
          });
        }
        return { ok: true, status: 200, data: job };
      })
    );

    server.registerTool(
      "pgboss_find_jobs",
      {
        description:
          "Find pg-boss jobs in a queue by id, singleton key, data containment match, or queued state.",
        inputSchema: z.object({
          name: z.string().min(1),
          id: z.string().min(1).optional(),
          key: z.string().min(1).optional(),
          data: pgBossJobDataSchema.optional(),
          queued: z.boolean().optional(),
          limit: z.number().int().positive().max(100000).optional(),
          after: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, id, key, data, queued, limit, after }) => {
        const jobs = await pgBossService.findJobs(queueName, {
          id,
          key,
          data,
          queued,
          limit,
          after
        });
        return { ok: true, status: 200, data: { count: jobs.length, jobs } };
      })
    );

    server.registerTool(
      "pgboss_get_schedules",
      {
        description:
          "List pg-boss schedules (recurring cron/rrule jobs), optionally filtered by queue name and key.",
        inputSchema: z.object({
          name: z.string().min(1).optional(),
          key: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, key }) => ({
        ok: true,
        status: 200,
        data: { schedules: await pgBossService.getSchedules(queueName, key) }
      }))
    );

    server.registerTool(
      "pgboss_preview_schedule",
      {
        description:
          "Preview upcoming occurrences of a cron expression (5-field: minute hour day-of-month month day-of-week) or RFC 5545 rrule, evaluated in an IANA timezone (default UTC).",
        inputSchema: z.object({
          cron: z.string().min(1),
          tz: z.string().min(1).optional(),
          count: z.number().int().positive().max(1000).optional()
        })
      },
      withErrorHandling(async ({ cron, tz, count }) => ({
        ok: true,
        status: 200,
        data: await pgBossService.previewScheduleOccurrences(cron, { tz, count })
      }))
    );

    server.registerTool(
      "pgboss_create_queue",
      {
        description: `Create a pg-boss queue. Policies: ${PGBOSS_QUEUE_POLICIES.join(", ")}.`,
        inputSchema: z.object({
          name: z.string().min(1),
          options: pgBossCreateQueueOptionsSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, options, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.createQueue(queueName, options ?? {})
        };
      })
    );

    server.registerTool(
      "pgboss_update_queue",
      {
        description:
          "Update pg-boss queue options (retry, expiration, retention, dead letter). Policy and partition are immutable.",
        inputSchema: z.object({
          name: z.string().min(1),
          options: pgBossUpdateQueueOptionsSchema,
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, options, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.updateQueue(queueName, options)
        };
      })
    );

    server.registerTool(
      "pgboss_delete_queue",
      {
        description: "Delete a pg-boss queue and all of its jobs.",
        inputSchema: z.object({
          name: z.string().min(1),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.deleteQueue(queueName)
        };
      })
    );

    server.registerTool(
      "pgboss_purge_queue",
      {
        description:
          "Delete jobs from a pg-boss queue by scope: queued (pending only), stored (completed/failed), or all.",
        inputSchema: z.object({
          name: z.string().min(1),
          scope: z.enum(["queued", "stored", "all"]).optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, scope, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.purgeQueue(queueName, scope ?? "queued")
        };
      })
    );

    server.registerTool(
      "pgboss_send",
      {
        description:
          "Send a job to a pg-boss queue. Options support priority, startAfter, singletonKey/singletonSeconds, retryLimit/retryDelay/retryBackoff, expireInSeconds, retentionSeconds, and deadLetter.",
        inputSchema: z.object({
          name: z.string().min(1),
          data: pgBossJobDataSchema.optional(),
          options: pgBossSendOptionsSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, data, options, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.send(queueName, data, options ?? {})
        };
      })
    );

    server.registerTool(
      "pgboss_send_after",
      {
        description:
          "Send a delayed job to a pg-boss queue. `after` is an ISO 8601 timestamp string or a number of seconds from now.",
        inputSchema: z.object({
          name: z.string().min(1),
          after: z.union([z.string().min(1), z.number().nonnegative()]),
          data: pgBossJobDataSchema.optional(),
          options: pgBossSendOptionsSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, after, data, options, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.sendAfter(queueName, data, options ?? null, after)
        };
      })
    );

    server.registerTool(
      "pgboss_send_throttled",
      {
        description:
          "Send a job throttled to at most one per `seconds` interval, optionally scoped by a throttle key. Returns jobId=null when deduplicated.",
        inputSchema: z.object({
          name: z.string().min(1),
          seconds: z.number().int().positive(),
          key: z.string().min(1).optional(),
          data: pgBossJobDataSchema.optional(),
          options: pgBossSendOptionsSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(
        async ({ name: queueName, seconds, key, data, options, authorizationKey }) => {
          assertAuthorized(authorizationKey);
          return {
            ok: true,
            status: 200,
            data: await pgBossService.sendThrottled(queueName, data, options ?? null, seconds, key)
          };
        }
      )
    );

    server.registerTool(
      "pgboss_send_debounced",
      {
        description:
          "Send a job debounced to the last submission within a `seconds` interval, optionally scoped by a debounce key. Returns jobId=null when deduplicated.",
        inputSchema: z.object({
          name: z.string().min(1),
          seconds: z.number().int().positive(),
          key: z.string().min(1).optional(),
          data: pgBossJobDataSchema.optional(),
          options: pgBossSendOptionsSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(
        async ({ name: queueName, seconds, key, data, options, authorizationKey }) => {
          assertAuthorized(authorizationKey);
          return {
            ok: true,
            status: 200,
            data: await pgBossService.sendDebounced(queueName, data, options ?? null, seconds, key)
          };
        }
      )
    );

    server.registerTool(
      "pgboss_insert_jobs",
      {
        description: "Bulk-insert jobs into a pg-boss queue in a single statement.",
        inputSchema: z.object({
          name: z.string().min(1),
          jobs: z.array(pgBossInsertJobSchema).min(1),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, jobs, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.insertJobs(queueName, jobs)
        };
      })
    );

    server.registerTool(
      "pgboss_schedule",
      {
        description:
          "Create or update a recurring schedule for a queue. `cron` accepts a 5-field cron expression (minute hour day-of-month month day-of-week) or an RFC 5545 rrule (e.g. FREQ=MONTHLY;BYDAY=-1FR;BYHOUR=17). Options: tz (IANA timezone, default UTC), key (multiple schedules per queue), missed (skip|once), plus job send options.",
        inputSchema: z.object({
          name: z.string().min(1),
          cron: z.string().min(1),
          data: pgBossJobDataSchema.optional(),
          options: pgBossScheduleOptionsSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, cron, data, options, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.schedule(queueName, cron, data, options ?? {})
        };
      })
    );

    server.registerTool(
      "pgboss_unschedule",
      {
        description: "Remove a pg-boss schedule by queue name and optional schedule key.",
        inputSchema: z.object({
          name: z.string().min(1),
          key: z.string().min(1).optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, key, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.unschedule(queueName, key)
        };
      })
    );

    server.registerTool(
      "pgboss_fetch_jobs",
      {
        description:
          "Manually fetch (claim) up to batchSize jobs from a queue, marking them active. Complete or fail them afterwards with pgboss_complete_jobs / pgboss_fail_jobs.",
        inputSchema: z.object({
          name: z.string().min(1),
          batchSize: z.number().int().positive().optional(),
          includeMetadata: z.boolean().optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(
        async ({ name: queueName, batchSize, includeMetadata, authorizationKey }) => {
          assertAuthorized(authorizationKey);
          return {
            ok: true,
            status: 200,
            data: await pgBossService.fetchJobs(queueName, { batchSize, includeMetadata })
          };
        }
      )
    );

    server.registerTool(
      "pgboss_cancel_jobs",
      {
        description: "Cancel one or more pg-boss jobs by id.",
        inputSchema: z.object({
          name: z.string().min(1),
          ids: pgBossJobIdsSchema,
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, ids, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.cancelJobs(queueName, ids)
        };
      })
    );

    server.registerTool(
      "pgboss_resume_jobs",
      {
        description: "Resume one or more cancelled pg-boss jobs by id.",
        inputSchema: z.object({
          name: z.string().min(1),
          ids: pgBossJobIdsSchema,
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, ids, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.resumeJobs(queueName, ids)
        };
      })
    );

    server.registerTool(
      "pgboss_retry_jobs",
      {
        description: "Queue one or more failed pg-boss jobs for retry by id.",
        inputSchema: z.object({
          name: z.string().min(1),
          ids: pgBossJobIdsSchema,
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, ids, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.retryJobs(queueName, ids)
        };
      })
    );

    server.registerTool(
      "pgboss_delete_jobs",
      {
        description: "Delete one or more pg-boss jobs by id.",
        inputSchema: z.object({
          name: z.string().min(1),
          ids: pgBossJobIdsSchema,
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, ids, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.deleteJobs(queueName, ids)
        };
      })
    );

    server.registerTool(
      "pgboss_complete_jobs",
      {
        description:
          "Mark one or more active pg-boss jobs as completed, optionally storing output data.",
        inputSchema: z.object({
          name: z.string().min(1),
          ids: pgBossJobIdsSchema,
          data: pgBossJobDataSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, ids, data, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.completeJobs(queueName, ids, data)
        };
      })
    );

    server.registerTool(
      "pgboss_fail_jobs",
      {
        description:
          "Mark one or more active pg-boss jobs as failed (triggers retry/dead-letter policy), optionally storing error data.",
        inputSchema: z.object({
          name: z.string().min(1),
          ids: pgBossJobIdsSchema,
          data: pgBossJobDataSchema.optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, ids, data, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.failJobs(queueName, ids, data)
        };
      })
    );

    server.registerTool(
      "pgboss_supervise",
      {
        description:
          "Run one on-demand pg-boss maintenance pass (expiration, retention, monitoring), optionally limited to one queue.",
        inputSchema: z.object({
          name: z.string().min(1).optional(),
          authorizationKey: z.string().min(1).optional()
        })
      },
      withErrorHandling(async ({ name: queueName, authorizationKey }) => {
        assertAuthorized(authorizationKey);
        return {
          ok: true,
          status: 200,
          data: await pgBossService.superviseOnce(queueName)
        };
      })
    );
  }

  const tokenSeedInput = {
    tenantId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    accountId: z.string().min(1).optional(),
    tokenId: z.string().min(1).max(256).optional(),
    scopes: z.array(z.string().min(1)).optional(),
    audience: z.array(z.string().min(1)).optional(),
    allowedTenantIds: z.array(z.string().min(1).max(256)).optional(),
    expiresAt: z.union([z.string(), z.number().int().positive()]).optional(),
    authorizationKey: z.string().min(1).optional()
  };
  server.registerTool(
    "vault_seed_http_token",
    {
      description: "Admin-authorized generation of a scoped HTTP bearer token. The raw token is returned once and is not stored in Vault.",
      inputSchema: z.object(tokenSeedInput)
    },
    withErrorHandling(async (args) => {
      assertTenancyAdmin(args.authorizationKey);
      if (usesScopeAuthorization(authzMode)) {
        const target = resolveTenantPrincipalScope(args, {
          defaultTenantId: configStore.defaultScope?.tenantId ?? "default",
          defaultPrincipalType: configStore.defaultScope?.principalType ?? "user",
          defaultPrincipalId: configStore.defaultScope?.principalId ?? "default"
        });
        assertTenantAccess(target.tenantId);
      }
      const token = createBearerToken();
      const data = await seedVaultHttpToken({ ...args, token, tokenType: "bearer" });
      return { ok: true, status: 201, data: { ...data, token } };
    })
  );

  server.registerTool(
    "vault_seed_oauth_token",
    {
      description: "Admin-authorized storage of an OAuth access token in the scoped Vault HTTP token index; the token is never echoed.",
      inputSchema: z.object({ ...tokenSeedInput, token: z.string().min(1).max(10000) })
    },
    withErrorHandling(async ({ authorizationKey, token, ...args }) => {
      assertTenancyAdmin(authorizationKey);
      if (usesScopeAuthorization(authzMode)) {
        const target = resolveTenantPrincipalScope(args, {
          defaultTenantId: configStore.defaultScope?.tenantId ?? "default",
          defaultPrincipalType: configStore.defaultScope?.principalType ?? "user",
          defaultPrincipalId: configStore.defaultScope?.principalId ?? "default"
        });
        assertTenantAccess(target.tenantId);
      }
      const data = await seedVaultHttpToken({ ...args, token, tokenType: "oauth2" });
      return { ok: true, status: 201, data };
    })
  );

  server.registerTool(
    "token_lookup_self",
    {
      description: "Admin-authorized Vault tokenLookupSelf operation; output is redacted.",
      inputSchema: z.object({ authorizationKey: z.string().min(1).optional() })
    },
    withErrorHandling(async ({ authorizationKey }) => {
      assertVaultAdmin(authorizationKey, "Vault token lifecycle operation");
      return { ok: true, status: 200, data: safeVaultTokenResponse(await vaultService.tokenLookupSelf()) };
    })
  );

  server.registerTool(
    "token_renew_self",
    {
      description: "Admin-authorized Vault tokenRenewSelf operation; raw client token is returned only when explicitly requested.",
      inputSchema: z.object({
        increment: z.number().int().positive().optional(),
        includeToken: z.boolean().optional(),
        authorizationKey: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ authorizationKey, increment, includeToken }) => {
      assertVaultAdmin(authorizationKey, "Vault token lifecycle operation");
      return {
        ok: true,
        status: 200,
        data: safeVaultTokenResponse(await vaultService.tokenRenewSelf(increment), includeToken)
      };
    })
  );

  server.registerTool(
    "token_create",
    {
      description: "Admin-authorized Vault tokenCreate operation; raw client token is returned only when explicitly requested.",
      inputSchema: z.object({
        options: z.object({
          ttl: z.string().optional(),
          period: z.string().optional(),
          num_uses: z.number().int().nonnegative().optional(),
          renewable: z.boolean().optional(),
          no_parent: z.boolean().optional(),
          display_name: z.string().max(256).optional(),
          policies: z.array(z.string().min(1)).optional(),
          meta: z.record(z.string(), z.string()).optional()
        }).default({}),
        includeToken: z.boolean().optional(),
        authorizationKey: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ authorizationKey, options, includeToken }) => {
      assertVaultAdmin(authorizationKey, "Vault token lifecycle operation");
      return {
        ok: true,
        status: 201,
        data: safeVaultTokenResponse(await vaultService.tokenCreate(options), includeToken)
      };
    })
  );

  server.registerTool(
    "token_revoke",
    {
      description: "Admin-authorized Vault tokenRevoke operation; supplied token is not returned or logged.",
      inputSchema: z.object({
        token: z.string().min(1),
        authorizationKey: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ authorizationKey, token }) => {
      assertVaultAdmin(authorizationKey, "Vault token lifecycle operation");
      return { ok: true, status: 200, data: safeVaultTokenResponse(await vaultService.tokenRevoke(token)) };
    })
  );

  server.registerTool(
    "token_revoke_self",
    {
      description: "Admin-authorized Vault tokenRevokeSelf operation.",
      inputSchema: z.object({ authorizationKey: z.string().min(1).optional() })
    },
    withErrorHandling(async ({ authorizationKey }) => {
      assertVaultAdmin(authorizationKey, "Vault token lifecycle operation");
      return { ok: true, status: 200, data: safeVaultTokenResponse(await vaultService.tokenRevokeSelf()) };
    })
  );

  const tenantFields = {
    tenantId: z.string().min(1).max(256),
    metadata: z.record(z.string(), z.unknown()).optional()
  };
  const userFields = {
    tenantId: z.string().min(1).max(256),
    userId: z.string().min(1).max(256),
    metadata: z.record(z.string(), z.unknown()).optional()
  };
  const tenancyAuth = { authorizationKey: z.string().min(1).optional() };
  const assertTenantAdminTarget = (authorizationKey, tenantId) => {
    assertTenancyAdmin(authorizationKey);
    if (usesScopeAuthorization(authzMode)) assertTenantAccess(tenantId);
  };

  server.registerTool(
    "proxy_user_initialize",
    {
      description:
        "Idempotently initialize the trusted Apify or MCPize caller and optional non-secret configuration. Tenant and user come only from validated proxy headers.",
      enabled: Boolean(
        process.env.MCP_HTTP_APIFY_PROXY_TOKEN ||
          process.env.MCP_HTTP_MCPIZE_PROXY_TOKEN ||
          env.transport.http.trustedProxyIdentitySecrets.apify ||
          env.transport.http.trustedProxyIdentitySecrets.mcpize
      ),
      inputSchema: z.object({
        configuration: z.record(z.string(), z.unknown()).optional()
      })
    },
    withErrorHandling(async ({ configuration = {} }) => {
      const metadata = getAuthenticatedContext()?.metadata;
      if (!metadata?.proxy?.platform || !metadata?.proxy?.userId) {
        throw Object.assign(
          new Error("Trusted proxy identity is required"),
          { status: 403 }
        );
      }
      if (
        metadata.tenantId !== metadata.proxy.platform ||
        metadata.principalType !== "user" ||
        metadata.principalId !== metadata.proxy.userId
      ) {
        throw Object.assign(
          new Error("Trusted proxy identity does not match the effective user scope"),
          { status: 403 }
        );
      }
      assertScope("mcp:proxy:initialize");
      for (const key of Object.keys(configuration)) {
        if (!key || key.length > 512) {
          throw Object.assign(new Error("Configuration keys must contain 1 to 512 characters"), { status: 400 });
        }
      }
      assertConfigContainsNoSecrets(configuration);
      if (typeof configStore.initializeProxyUser !== "function") {
        throw Object.assign(new Error("Proxy user initialization is unavailable"), { status: 501 });
      }
      return {
        ok: true,
        status: 200,
        data: await configStore.initializeProxyUser(
          {
            tenantId: metadata.proxy.platform,
            userId: metadata.proxy.userId,
            metadata: {
              source: metadata.proxy.platform
            },
            configuration
          },
          adminAudit(
            "proxy_user_initialize",
            {
              tenantId: metadata.proxy.platform,
              principalType: "user",
              principalId: metadata.proxy.userId
            }
          )
        )
      };
    })
  );

  server.registerTool(
    "tenancy_tenant_get",
    { description: "Get a tenant using delegated tenancy administration.", inputSchema: z.object({
      tenantId: tenantFields.tenantId, ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      const data = await configStore.getTenant(tenantId);
      if (!data) throw Object.assign(new Error("Tenant was not found"), { status: 404 });
      return { ok: true, status: 200, data };
    })
  );
  server.registerTool(
    "tenancy_tenant_list",
    { description: "List tenants visible to delegated tenancy administration.", inputSchema: z.object({
      limit: z.number().int().min(1).max(100).default(50), ...tenancyAuth
    }) },
    withErrorHandling(async ({ limit, authorizationKey }) => {
      assertTenancyAdmin(authorizationKey);
      let data = await configStore.listTenants({ limit });
      const metadata = getAuthenticatedContext()?.metadata;
      const scopes = new Set(metadata?.scopes ?? []);
      if (usesScopeAuthorization(authzMode) && !scopes.has("mcp:admin")) {
        const allowed = new Set([
          ...(metadata?.allowedTenantIds ?? metadata?.tenantIds ?? []),
          ...(metadata?.tenantId ? [metadata.tenantId] : [])
        ]);
        data = data.filter((row) => allowed.has(row.tenant_id));
      }
      return { ok: true, status: 200, data };
    })
  );
  server.registerTool(
    "tenancy_tenant_create",
    { description: "Create a tenant using delegated tenancy administration.", inputSchema: z.object({
      ...tenantFields, ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, metadata, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      return {
        ok: true,
        status: 201,
        data: await configStore.createTenant(
          tenantId,
          metadata ?? {},
          adminAudit("tenancy_tenant_create", { tenantId })
        )
      };
    })
  );
  server.registerTool(
    "tenancy_tenant_update",
    { description: "Update tenant metadata or active status.", inputSchema: z.object({
      tenantId: tenantFields.tenantId,
      active: z.boolean().optional(),
      metadata: tenantFields.metadata,
      ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, active, metadata, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      return {
        ok: true,
        status: 200,
        data: await configStore.updateTenant(
          tenantId,
          { active, metadata },
          adminAudit("tenancy_tenant_update", { tenantId }, { active })
        )
      };
    })
  );
  server.registerTool(
    "tenancy_tenant_disable",
    { description: "Disable a tenant while preserving records.", inputSchema: z.object({
      tenantId: tenantFields.tenantId, ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      return {
        ok: true,
        status: 200,
        data: await configStore.updateTenant(
          tenantId,
          { active: false },
          adminAudit("tenancy_tenant_disable", { tenantId })
        )
      };
    })
  );
  server.registerTool(
    "tenancy_user_get",
    { description: "Get a user in an administered tenant.", inputSchema: z.object({
      tenantId: userFields.tenantId, userId: userFields.userId, ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, userId, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      const data = await configStore.getPrincipal({ tenantId, principalType: "user", principalId: userId });
      if (!data) throw Object.assign(new Error("Tenant user was not found"), { status: 404 });
      return { ok: true, status: 200, data };
    })
  );
  server.registerTool(
    "tenancy_user_list",
    { description: "List users in an administered tenant.", inputSchema: z.object({
      tenantId: userFields.tenantId,
      limit: z.number().int().min(1).max(100).default(50),
      ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, limit, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      return {
        ok: true,
        status: 200,
        data: await configStore.listPrincipals(tenantId, "user", { limit })
      };
    })
  );
  server.registerTool(
    "tenancy_user_create",
    { description: "Create a user in an administered tenant.", inputSchema: z.object({
      ...userFields, ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, userId, metadata, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      return {
        ok: true,
        status: 201,
        data: await configStore.createPrincipal(
          { tenantId, principalType: "user", principalId: userId, metadata: metadata ?? {} },
          adminAudit("tenancy_user_create", { tenantId, principalType: "user", principalId: userId })
        )
      };
    })
  );
  server.registerTool(
    "tenancy_user_update",
    { description: "Update tenant-user metadata or active status.", inputSchema: z.object({
      ...userFields, active: z.boolean().optional(), ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, userId, active, metadata, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      return {
        ok: true,
        status: 200,
        data: await configStore.updatePrincipal(
          { tenantId, principalType: "user", principalId: userId, active, metadata },
          adminAudit(
            "tenancy_user_update",
            { tenantId, principalType: "user", principalId: userId },
            { active }
          )
        )
      };
    })
  );
  server.registerTool(
    "tenancy_user_disable",
    { description: "Disable a tenant user while preserving records.", inputSchema: z.object({
      tenantId: userFields.tenantId, userId: userFields.userId, ...tenancyAuth
    }) },
    withErrorHandling(async ({ tenantId, userId, authorizationKey }) => {
      assertTenantAdminTarget(authorizationKey, tenantId);
      return {
        ok: true,
        status: 200,
        data: await configStore.updatePrincipal(
          { tenantId, principalType: "user", principalId: userId, active: false },
          adminAudit("tenancy_user_disable", { tenantId, principalType: "user", principalId: userId })
        )
      };
    })
  );

  for (const suffix of ["get", "list", "create", "update", "disable"]) {
    const mutating = !["get", "list"].includes(suffix);
    const inputSchema = suffix === "list"
      ? z.object({
          tenantId: userFields.tenantId,
          limit: z.number().int().min(1).max(100).default(50),
          ...tenancyAuth
        })
      : suffix === "create"
        ? z.object({
            tenantId: userFields.tenantId,
            accountId: userFields.userId,
            metadata: userFields.metadata,
            ...tenancyAuth
          })
        : suffix === "update"
          ? z.object({
              tenantId: userFields.tenantId,
              accountId: userFields.userId,
              active: z.boolean().optional(),
              metadata: userFields.metadata,
              ...tenancyAuth
            })
          : z.object({
              tenantId: userFields.tenantId,
              accountId: userFields.userId,
              ...tenancyAuth
            });
    server.registerTool(
      `tenancy_account_${suffix}`,
      {
        description: `${mutating ? "Mutate" : "Read"} an administered tenant account.`,
        inputSchema
      },
      withErrorHandling(async (args) => {
        const { tenantId, accountId, authorizationKey } = args;
        assertTenantAdminTarget(authorizationKey, tenantId);
        if (suffix === "list") {
          return {
            ok: true,
            status: 200,
            data: await configStore.listPrincipals(tenantId, "account", { limit: args.limit })
          };
        }
        if (suffix === "get") {
          const data = await configStore.getPrincipal({ tenantId, principalType: "account", principalId: accountId });
          if (!data) throw Object.assign(new Error("Tenant account was not found"), { status: 404 });
          return { ok: true, status: 200, data };
        }
        const target = { tenantId, principalType: "account", principalId: accountId };
        const audit = adminAudit(`tenancy_account_${suffix}`, target, { active: suffix === "disable" ? false : args.active });
        const data = suffix === "create"
          ? await configStore.createPrincipal({ ...target, metadata: args.metadata ?? {} }, audit)
          : await configStore.updatePrincipal(
              { ...target, active: suffix === "disable" ? false : args.active, metadata: args.metadata },
              audit
            );
        return { ok: true, status: suffix === "create" ? 201 : 200, data };
      })
    );
  }

  function getConfigToolScope(args = {}) {
    const requestContext = getAuthenticatedContext();
    if (!requestContext) return configStore.normalizeScope(args);
    const scope = agentService.scopeFromAuth(requestContext);
    if (
      scope.principalType === "account" && args.userId !== undefined ||
      scope.principalType === "user" && args.accountId !== undefined
    ) {
      throw Object.assign(new Error("Configuration scope must match the authenticated principal"), { status: 403 });
    }
    const requested = configStore.normalizeScope({
      tenantId: args.tenantId ?? scope.tenantId,
      ...(scope.principalType === "account"
        ? { accountId: args.accountId ?? scope.principalId }
        : { userId: args.userId ?? scope.principalId })
    });
    if (
      requested.tenantId !== scope.tenantId ||
      requested.principalType !== scope.principalType ||
      requested.principalId !== scope.principalId
    ) {
      throw Object.assign(new Error("Configuration scope must match the authenticated principal"), { status: 403 });
    }
    return scope;
  }

  function assertConfigContainsNoSecrets(value) {
    if (JSON.stringify(redactObject(value, false)) !== JSON.stringify(value)) {
      throw Object.assign(new Error("Configuration values must not contain secrets; store credentials in Vault"), { status: 400 });
    }
  }

  const configScopeInput = {
    tenantId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    accountId: z.string().min(1).optional()
  };
  server.registerTool(
    "config_list",
    {
      description: "List configuration rows scoped to the authenticated tenant/principal or configured default scope.",
      inputSchema: z.object({ ...configScopeInput, prefix: z.string().max(512).optional() })
    },
    withErrorHandling(async ({ prefix, ...scopeArgs }) => ({
      ok: true,
      status: 200,
      data: redactObject(await configStore.listConfigs(prefix, getConfigToolScope(scopeArgs)), false)
    }))
  );
  server.registerTool(
    "config_get",
    {
      description: "Read a Postgres configuration value in the authenticated/default principal scope.",
      inputSchema: z.object({ ...configScopeInput, key: z.string().min(1).max(512) })
    },
    withErrorHandling(async ({ key, ...scopeArgs }) => ({
      ok: true,
      status: 200,
      data: redactObject(await configStore.getConfig(key, getConfigToolScope(scopeArgs)), false)
    }))
  );
  server.registerTool(
    "config_set",
    {
      description: "Admin-authorized write of a non-secret Postgres configuration value in the authenticated/default principal scope.",
      inputSchema: z.object({
        ...configScopeInput,
        key: z.string().min(1).max(512),
        value: z.unknown().refine((value) => value !== undefined, "value is required"),
        authorizationKey: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ key, value, authorizationKey, ...scopeArgs }) => {
      assertAuthorized(authorizationKey);
      assertConfigContainsNoSecrets(value);
      return {
        ok: true,
        status: 200,
        data: redactObject(await configStore.setConfig(key, value, getConfigToolScope(scopeArgs)), false)
      };
    })
  );
  server.registerTool(
    "config_delete",
    {
      description: "Admin-authorized deletion of one Postgres configuration row in the authenticated/default principal scope.",
      inputSchema: z.object({
        ...configScopeInput,
        key: z.string().min(1).max(512),
        authorizationKey: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ key, authorizationKey, ...scopeArgs }) => {
      assertAuthorized(authorizationKey);
      return {
        ok: true,
        status: 200,
        data: { deleted: await configStore.deleteConfig(key, getConfigToolScope(scopeArgs)) }
      };
    })
  );
  server.registerTool(
    "token_rotation_config",
    {
      description: "Resolve rotation interval by authenticated scope, default-user scope, then global environment default.",
      inputSchema: z.object(configScopeInput)
    },
    withErrorHandling(async (scopeArgs) => ({
      ok: true,
      status: 200,
      data: await configStore.getTokenRotationIntervalMs({
        ...getConfigToolScope(scopeArgs),
        userIntervalConfigKey: env.tokenRotation.userIntervalConfigKey,
        defaultIntervalMs: env.tokenRotation.defaultIntervalMs
      })
    }))
  );
  server.registerTool(
    "vault_agent_token_read",
    {
      description: "Admin-authorized Vault Agent token sink inspection; raw token is returned only when includeToken=true.",
      inputSchema: z.object({
        includeToken: z.boolean().optional(),
        authorizationKey: z.string().min(1).optional()
      })
    },
    withErrorHandling(async ({ authorizationKey, includeToken }) => {
      assertVaultAdmin(authorizationKey, "Vault Agent token sink access");
      const tokenData = await vaultService.readAgentToken();
      return {
        ok: true,
        status: 200,
        data: {
          tokenFilePath: tokenData.tokenFilePath,
          tokenConfigured: Boolean(tokenData.token),
          ...(includeToken ? { token: tokenData.token } : {})
        }
      };
    })
  );

  const configInput = z.record(z.string(), z.unknown());
  const authKeyInput = z.string().min(1).optional();
  const scopedService = () => agentService.scopeFromAuth();

  server.registerTool(
    "agent_config_get",
    {
      description: "Read this authenticated principal's current agent configuration and revision. Credential values are never returned.",
      inputSchema: z.object({})
    },
    withErrorHandling(async () => ({
      ok: true,
      status: 200,
      data: await agentService.getConfig(scopedService())
    }))
  );

  server.registerTool(
    "agent_config_set",
    {
      description: "Create or replace the authenticated principal's agent configuration using optimistic revision checks.",
      inputSchema: z.object({
        config: configInput,
        enabled: z.boolean(),
        expectedRevision: z.number().int().nonnegative(),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ config, enabled, expectedRevision, authorizationKey }) => {
      assertAgentAdmin(authorizationKey);
      const data = await agentService.writeConfig(scopedService(), { config, enabled, expectedRevision });
      setAgentExecutionToolsEnabled(enabled);
      return { ok: true, status: 200, data };
    })
  );

  server.registerTool(
    "agent_config_update",
    {
      description: "Update agent configuration fields with optimistic revision checks.",
      inputSchema: z.object({
        patch: configInput,
        enabled: z.boolean().optional(),
        expectedRevision: z.number().int().nonnegative(),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ patch, enabled, expectedRevision, authorizationKey }) => {
      assertAgentAdmin(authorizationKey);
      const current = await agentService.getConfigRow(scopedService());
      if (!current) throw Object.assign(new Error("Agent configuration does not exist"), { status: 404 });
      const merge = (base, update) => Object.fromEntries(
        [...new Set([...Object.keys(base ?? {}), ...Object.keys(update ?? {})])].map((key) => {
          const before = base?.[key];
          const after = update?.[key];
          return [key, before && after && typeof before === "object" && typeof after === "object" &&
            !Array.isArray(before) && !Array.isArray(after) ? merge(before, after) : (after === undefined ? before : after)];
        })
      );
      const result = await agentService.writeConfig(scopedService(), {
        config: merge(current.config, patch),
        enabled: enabled ?? current.enabled,
        expectedRevision
      });
      setAgentExecutionToolsEnabled(enabled ?? current.enabled);
      return {
        ok: true,
        status: 200,
        data: result
      };
    })
  );

  server.registerTool(
    "agent_config_delete",
    {
      description: "Disable and tombstone this principal's agent configuration without deleting its revision history.",
      inputSchema: z.object({ expectedRevision: z.number().int().nonnegative(), authorizationKey: authKeyInput })
    },
    withErrorHandling(async ({ expectedRevision, authorizationKey }) => {
      assertAgentAdmin(authorizationKey);
      const data = await agentService.writeConfig(scopedService(), { expectedRevision, enabled: false, deleted: true });
      setAgentExecutionToolsEnabled(false);
      return { ok: true, status: 200, data };
    })
  );

  async function crossUserScope(authorizationKey, tenantId, userId) {
    assertAgentConfigAdmin(authorizationKey, tenantId);
    const scope = configStore.normalizeScope({ tenantId, userId });
    if (scope.principalType !== "user" || scope.principalId !== userId) {
      throw Object.assign(new Error("Target must resolve to an authenticated user scope"), { status: 400 });
    }
    if (typeof configStore.assertActivePrincipal === "function") {
      await configStore.assertActivePrincipal(scope);
    }
    return scope;
  }

  server.registerTool(
    "agent_config_user_get",
    {
      description: "Admin-read another user's agent configuration within an authorized tenant.",
      inputSchema: z.object({
        tenantId: z.string().min(1).max(256),
        userId: z.string().min(1).max(256),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ tenantId, userId, authorizationKey }) => {
      const target = await crossUserScope(authorizationKey, tenantId, userId);
      return { ok: true, status: 200, data: await agentService.getConfig(target) };
    })
  );

  server.registerTool(
    "agent_config_user_list",
    {
      description: "Admin-list user agent configuration revisions within an authorized tenant.",
      inputSchema: z.object({
        tenantId: z.string().min(1).max(256),
        limit: z.number().int().min(1).max(100).default(50),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ tenantId, limit, authorizationKey }) => {
      assertAgentConfigAdmin(authorizationKey, tenantId);
      return { ok: true, status: 200, data: await agentService.listUserConfigs(tenantId, limit) };
    })
  );

  server.registerTool(
    "agent_config_user_set",
    {
      description: "Admin-create or replace another user's agent configuration.",
      inputSchema: z.object({
        tenantId: z.string().min(1).max(256),
        userId: z.string().min(1).max(256),
        config: configInput,
        enabled: z.boolean(),
        expectedRevision: z.number().int().nonnegative(),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ tenantId, userId, config, enabled, expectedRevision, authorizationKey }) => {
      const target = await crossUserScope(authorizationKey, tenantId, userId);
      const data = await agentService.writeConfig(target, {
        config,
        enabled,
        expectedRevision,
        audit: adminAudit(
          "agent_config_user_set",
          { tenantId, principalType: "user", principalId: userId },
          { expectedRevision, enabled }
        )
      });
      return { ok: true, status: 200, data };
    })
  );

  server.registerTool(
    "agent_config_user_update",
    {
      description: "Admin-patch another user's agent configuration using optimistic revision control.",
      inputSchema: z.object({
        tenantId: z.string().min(1).max(256),
        userId: z.string().min(1).max(256),
        patch: configInput,
        enabled: z.boolean().optional(),
        expectedRevision: z.number().int().nonnegative(),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ tenantId, userId, patch, enabled, expectedRevision, authorizationKey }) => {
      const target = await crossUserScope(authorizationKey, tenantId, userId);
      const current = await agentService.getConfigRow(target);
      if (!current) throw Object.assign(new Error("Agent configuration does not exist"), { status: 404 });
      const merge = (base, update) => Object.fromEntries(
        [...new Set([...Object.keys(base ?? {}), ...Object.keys(update ?? {})])].map((key) => {
          const before = base?.[key];
          const after = update?.[key];
          return [
            key,
            before && after && typeof before === "object" && typeof after === "object" &&
            !Array.isArray(before) && !Array.isArray(after)
              ? merge(before, after)
              : (after === undefined ? before : after)
          ];
        })
      );
      const data = await agentService.writeConfig(target, {
        config: merge(current.config, patch),
        enabled: enabled ?? current.enabled,
        expectedRevision,
        audit: adminAudit(
          "agent_config_user_update",
          { tenantId, principalType: "user", principalId: userId },
          { expectedRevision, enabled: enabled ?? current.enabled }
        )
      });
      return { ok: true, status: 200, data };
    })
  );

  server.registerTool(
    "agent_config_user_delete",
    {
      description: "Admin-disable and tombstone another user's agent configuration.",
      inputSchema: z.object({
        tenantId: z.string().min(1).max(256),
        userId: z.string().min(1).max(256),
        expectedRevision: z.number().int().nonnegative(),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ tenantId, userId, expectedRevision, authorizationKey }) => {
      const target = await crossUserScope(authorizationKey, tenantId, userId);
      const data = await agentService.writeConfig(target, {
        expectedRevision,
        enabled: false,
        deleted: true,
        audit: adminAudit(
          "agent_config_user_delete",
          { tenantId, principalType: "user", principalId: userId },
          { expectedRevision }
        )
      });
      return { ok: true, status: 200, data };
    })
  );

  server.registerTool(
    "agent_config_validate",
    {
      description: "Validate protocol, inference URL, limits, capabilities, Vault credential reference, and memory settings without connecting.",
      inputSchema: z.object({ config: configInput })
    },
    withErrorHandling(async ({ config }) => {
      const validated = validateAgentConfig(config);
      if (validated.timeLimitMs > env.agent.maxTaskRunTimeMs) {
        throw Object.assign(new Error(`timeLimitMs must not exceed the server limit of ${env.agent.maxTaskRunTimeMs}`), { status: 400 });
      }
      await assertSafeInferenceUrl(validated.inference.baseUrl);
      return { ok: true, status: 200, data: { valid: true, config: { ...validated, credentialRef: "[VAULT REFERENCE]" } } };
    })
  );

  server.registerTool(
    "agent_config_test_connection",
    {
      description: "Admin-only connection test for the configured OpenAI-compatible inference URL using its Vault credential reference.",
      inputSchema: z.object({ config: configInput, authorizationKey: authKeyInput })
    },
    withErrorHandling(async ({ config, authorizationKey }) => {
      assertAgentAdmin(authorizationKey);
      return { ok: true, status: 200, data: await agentService.testConnection(config) };
    })
  );

  // Scoped inference credential lifecycle (Vault-only secret storage).
  // Credentials live under the derived application Vault namespace, scoped by
  // tenant and principal; the returned credentialRef plugs directly into
  // agent_config_set. Secret values are never echoed back.
  const vaultCredentialNamespace = normalizeVaultNamespace(mcpServerName);
  const credentialNameSchema = z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, "Credential names allow letters, digits, dot, underscore, and hyphen");

  function credentialRefFor(scope, credentialName) {
    return [
      "inference",
      normalizeTenantIdForPath(scope.tenantId),
      scope.principalType,
      normalizePrincipalIdForPath(scope.principalId),
      credentialName
    ].join("/");
  }

  async function readCredentialEntry(credentialPath) {
    return vaultService.getSecret(credentialPath).catch((error) => {
      if (Number(error?.statusCode ?? error?.response?.statusCode ?? error?.status) === 404) return null;
      throw error;
    });
  }

  function credentialMetadata(credentialRef, entry) {
    return {
      credentialRef,
      secretConfigured: Boolean(entry?.apiKey),
      createdAt: entry?.metadata?.createdAt ?? null,
      rotatedAt: entry?.metadata?.rotatedAt ?? null,
      version: entry?.metadata?.version ?? null
    };
  }

  async function writeCredential({ name: credentialName, apiKey, authorizationKey, mustExist }) {
    assertAgentAdmin(authorizationKey);
    const scope = scopedService();
    if (typeof configStore.assertActivePrincipal === "function") {
      await configStore.assertActivePrincipal(scope);
    }
    const credentialRef = credentialRefFor(scope, credentialName);
    const credentialPath = `${vaultCredentialNamespace}/${credentialRef}`;
    const existing = await readCredentialEntry(credentialPath);
    if (mustExist && !existing) {
      throw Object.assign(new Error("Credential does not exist; create it with agent_credential_set"), { status: 404 });
    }
    const now = new Date().toISOString();
    await vaultService.setSecret(credentialPath, {
      apiKey,
      metadata: {
        createdAt: existing?.metadata?.createdAt ?? now,
        rotatedAt: now,
        version: Number(existing?.metadata?.version ?? 0) + 1
      }
    });
    const entry = await readCredentialEntry(credentialPath);
    return {
      created: !existing,
      ...credentialMetadata(credentialRef, entry)
    };
  }

  server.registerTool(
    "agent_credential_set",
    {
      description:
        "Admin-authorized creation or update of a tenant/principal-scoped inference credential in Vault. Returns the credentialRef for agent_config_set; the secret value is never returned.",
      inputSchema: z.object({
        name: credentialNameSchema,
        apiKey: z.string().min(1).max(8192),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ name: credentialName, apiKey, authorizationKey }) => {
      const data = await writeCredential({ name: credentialName, apiKey, authorizationKey, mustExist: false });
      return { ok: true, status: data.created ? 201 : 200, data };
    })
  );

  server.registerTool(
    "agent_credential_rotate",
    {
      description:
        "Admin-authorized rotation of an existing scoped inference credential in Vault. Fails with 404 when the credential does not exist; the secret value is never returned.",
      inputSchema: z.object({
        name: credentialNameSchema,
        apiKey: z.string().min(1).max(8192),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ name: credentialName, apiKey, authorizationKey }) => {
      const data = await writeCredential({ name: credentialName, apiKey, authorizationKey, mustExist: true });
      return { ok: true, status: 200, data };
    })
  );

  server.registerTool(
    "agent_credential_delete",
    {
      description:
        "Admin-authorized deletion of a scoped inference credential from Vault. Agent configurations referencing the deleted credentialRef fail connection tests and task execution until reconfigured.",
      inputSchema: z.object({
        name: credentialNameSchema,
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ name: credentialName, authorizationKey }) => {
      assertAgentAdmin(authorizationKey);
      const scope = scopedService();
      const credentialRef = credentialRefFor(scope, credentialName);
      const credentialPath = `${vaultCredentialNamespace}/${credentialRef}`;
      const existing = await readCredentialEntry(credentialPath);
      if (!existing) {
        throw Object.assign(new Error("Credential does not exist"), { status: 404 });
      }
      await vaultService.deleteSecret(credentialPath);
      return { ok: true, status: 200, data: { deleted: true, credentialRef } };
    })
  );

  server.registerTool(
    "agent_credential_inspect",
    {
      description:
        "Admin-authorized, redacted metadata inspection for a scoped inference credential. Secret values are never returned.",
      inputSchema: z.object({
        name: credentialNameSchema,
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ name: credentialName, authorizationKey }) => {
      assertAgentAdmin(authorizationKey);
      const scope = scopedService();
      const credentialRef = credentialRefFor(scope, credentialName);
      const entry = await readCredentialEntry(`${vaultCredentialNamespace}/${credentialRef}`);
      if (!entry) {
        throw Object.assign(new Error("Credential does not exist"), { status: 404 });
      }
      return { ok: true, status: 200, data: credentialMetadata(credentialRef, entry) };
    })
  );

  server.registerTool(
    "agent_goal",
    {
      description: "Submit a goal for durable asynchronous agent execution. Returns 202 with a submitted task; results are not included. Poll agent_task_status with the returned task id until status.state is terminal. Task visibility is restricted to the authenticated tenant/principal.",
      enabled: false,
      inputSchema: z.object({ goal: z.string().min(1).max(env.agent.maxGoalBytes), idempotencyKey: z.string().min(1).max(200).optional() })
    },
    withErrorHandling(async ({ goal, idempotencyKey }) => {
      assertAgentInvocationAllowed();
      const task = await agentService.submitGoal(scopedService(), goal, { idempotencyKey });
      return {
        ok: true,
        status: 202,
        data: {
          ...task,
          nextAction: "Poll agent_task_status with this task id until status.state is terminal (completed, failed, or canceled); results are returned there."
        }
      };
    })
  );

  server.registerTool(
    "agent_task_status",
    {
      description: "Read status and results for a task owned by the authenticated tenant/principal.",
      enabled: false,
      inputSchema: z.object({ taskId: z.string().uuid() })
    },
    withErrorHandling(async ({ taskId }) => {
      assertAgentInvocationAllowed();
      const task = await agentService.getTask(scopedService(), taskId);
      if (!task) throw Object.assign(new Error("Agent task was not found"), { status: 404 });
      return { ok: true, status: 200, data: task };
    })
  );

  server.registerTool(
    "agent_task_resume",
    {
      description: "Resume a failed owned task from its LangGraph checkpoint and pinned configuration revision.",
      enabled: false,
      inputSchema: z.object({ taskId: z.string().uuid() })
    },
    withErrorHandling(async ({ taskId }) => {
      assertAgentInvocationAllowed();
      return { ok: true, status: 202, data: await agentService.resumeTask(scopedService(), taskId) };
    })
  );

  server.registerTool(
    "agent_task_cancel",
    {
      description: "Cancel an owned task; disabling the agent does not cancel already submitted tasks.",
      enabled: false,
      inputSchema: z.object({ taskId: z.string().uuid() })
    },
    withErrorHandling(async ({ taskId }) => {
      assertAgentInvocationAllowed();
      return { ok: true, status: 200, data: await agentService.cancelTask(scopedService(), taskId) };
    })
  );

  server.registerTool(
    "agent_compositions_list",
    {
      description: "List runnable declarative tool compositions learned from successful tasks in the authenticated scope.",
      inputSchema: z.object({})
    },
    withErrorHandling(async () => ({ ok: true, status: 200, data: await agentService.listCompositions(scopedService()) }))
  );

  server.registerTool(
    "agent_composition_run",
    {
      description: "Execute a registered declarative composition by MCP tool reference; input validation and per-tool permissions remain enforced.",
      inputSchema: z.object({
        name: z.string().min(1),
        argumentsByStep: z.record(z.string(), z.unknown())
      })
    },
    withErrorHandling(async ({ name: compositionName, argumentsByStep }) => {
      assertAgentInvocationAllowed();
      return { ok: true, status: 200, data: await agentService.runComposition(scopedService(), compositionName, argumentsByStep) };
    })
  );

  server.registerTool(
    "agent_memory_search",
    {
      description: "Search the authenticated principal's Postgres memories using scoped full-text retrieval; no embeddings extension is required.",
      inputSchema: z.object({ query: z.string().max(4000).optional(), limit: z.number().int().min(1).max(50).optional() })
    },
    withErrorHandling(async ({ query, limit }) => ({
      ok: true,
      status: 200,
      data: await agentService.searchMemory(scopedService(), query, limit)
    }))
  );

  server.registerTool(
    "agent_memory_add",
    {
      description: "Admin-only insertion of non-secret semantic memory for the authenticated principal.",
      inputSchema: z.object({
        content: z.string().min(1).max(10000),
        metadata: z.record(z.string(), z.unknown()).optional(),
        authorizationKey: authKeyInput
      })
    },
    withErrorHandling(async ({ content, metadata, authorizationKey }) => {
      assertAgentAdmin(authorizationKey);
      return { ok: true, status: 201, data: await agentService.addSemanticMemory(scopedService(), content, metadata) };
    })
  );

  registerScheduleTools({
    server, service: scheduleService, scope: scopedService,
    assertAdmin: assertAgentAdmin, wrap: withErrorHandling
  });
  server._scheduleService = scheduleService;
  server._toolRegistry = registry;
  server._agentService = agentService;
  server._configStore = configStore;
  server._vaultService = vaultService;
  void agentService.getConfig(agentService.scopeFromAuth())
    .then(({ enabled }) => setAgentExecutionToolsEnabled(enabled))
    .catch(() => undefined);
  return server;
}
