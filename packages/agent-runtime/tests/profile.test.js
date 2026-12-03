import assert from "node:assert/strict";
import test from "node:test";
import { assertAgentWorkerReady, resolveAgentRuntimeProfile } from "../src/index.js";

const settings = {
  mcpServerName: "example-mcp",
  pgBoss: { enabled: true },
  agent: {
    workerEnabled: true,
    queueName: "example_mcp.agent.tasks",
    triggerQueueName: "example_mcp.agent.schedule-triggers",
    checkpointSchema: "example_mcp_langgraph",
    scheduleReconcileMs: 30000,
    scheduleRetentionDays: 90
  }
};

test("agent profile exposes a portable capability contract", () => {
  const profile = resolveAgentRuntimeProfile(settings);
  assert.equal(profile.serverName, "example-mcp");
  assert.ok(profile.capabilities.includes("durable-scheduling"));
});

test("agent worker readiness requires explicit enablement and pg-boss", () => {
  assert.equal(assertAgentWorkerReady(settings).enabled, true);
  assert.throws(() => assertAgentWorkerReady({ ...settings, agent: { ...settings.agent, workerEnabled: false } }),
    /MCP_AGENT_WORKER_ENABLED/);
  assert.throws(() => assertAgentWorkerReady({ ...settings, pgBoss: { enabled: false } }), /PGBOSS_ENABLED/);
});
