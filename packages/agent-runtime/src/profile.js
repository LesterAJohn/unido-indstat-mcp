export const AGENT_RUNTIME_CAPABILITIES = Object.freeze([
  "langgraph-checkpointing",
  "a2a-json-rpc",
  "pg-boss-dispatch",
  "durable-scheduling"
]);

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value.trim();
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export function resolveAgentRuntimeProfile(settings = {}) {
  const agent = settings.agent ?? {};
  const pgBoss = settings.pgBoss ?? {};
  return Object.freeze({
    enabled: agent.workerEnabled === true,
    serverName: requiredString(settings.mcpServerName, "mcpServerName"),
    queueName: requiredString(agent.queueName, "agent.queueName"),
    triggerQueueName: requiredString(agent.triggerQueueName, "agent.triggerQueueName"),
    checkpointSchema: requiredString(agent.checkpointSchema, "agent.checkpointSchema"),
    pgBossEnabled: pgBoss.enabled !== false,
    scheduleReconcileMs: positiveInteger(agent.scheduleReconcileMs, "agent.scheduleReconcileMs"),
    scheduleRetentionDays: positiveInteger(agent.scheduleRetentionDays, "agent.scheduleRetentionDays"),
    capabilities: AGENT_RUNTIME_CAPABILITIES
  });
}

export function assertAgentWorkerReady(settings = {}) {
  const profile = resolveAgentRuntimeProfile(settings);
  if (!profile.enabled) {
    throw new Error("Set MCP_AGENT_WORKER_ENABLED=true to start the durable agent worker");
  }
  if (!profile.pgBossEnabled) {
    throw new Error("PGBOSS_ENABLED must be true to start the durable agent worker");
  }
  return profile;
}
