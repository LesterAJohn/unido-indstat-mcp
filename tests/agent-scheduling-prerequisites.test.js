import assert from "node:assert/strict";
import test from "node:test";

import { AgentEngine } from "../src/agent/engine.js";
import { AgentService } from "../src/agent/service.js";
import { schedulingHarness, owner } from "./helpers/scheduling.js";

const scope = {
  tenantId: "tenant-a",
  principalType: "account",
  principalId: "account-a",
  accountId: "account-a"
};
const config = {
  inference: { protocol: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "test" },
  credentialRef: "inference/provider",
  temperature: 0.1,
  maxTokens: 512,
  timeLimitMs: 30000,
  instructions: "Use permitted tools.",
  executionLimits: { maxToolCalls: 2, maxSteps: 4 },
  permittedCapabilities: [],
  memory: { semantic: false, episodic: false, procedural: false, maxItems: 4 }
};

test("agent worker restores tenant, account and OAuth authentication method for tool calls", async () => {
  let identity;
  const task = { status: "submitted", config_revision: 1, auth_method: "oauth2", auth_scopes: ["mcp:invoke"], goal: "hello" };
  const engine = new AgentEngine({
    configStore: { normalizeScope: () => scope },
    agentService: {
      getTask: async () => task,
      getConfigRevision: async () => ({ config }),
      updateTask: async () => {}
    },
    vaultService: { getSecret: async () => ({ apiKey: "test-value" }) },
    registry: {
      runnableTools(options) {
        identity = options.identity;
        throw new Error("stop before model execution");
      }
    }
  });
  await assert.rejects(engine.runJob({ taskId: "task-a", scope }), /stop before model execution/);
  assert.deepEqual(identity, {
    authMethod: "oauth2",
    tenantId: "tenant-a",
    principalType: "account",
    principalId: "account-a",
    accountId: "account-a",
    scopes: ["mcp:invoke"]
  });
});

test("idempotent submission recovers an existing task with no confirmed job without duplicating it", async () => {
  const h = schedulingHarness();
  const task = await h.agent.submitGoal(owner, "hello", { idempotencyKey: "same" });
  h.state.tasks.get(task.id).job_id = null;
  h.state.jobs.clear();
  const recovered = await h.agent.submitGoal(owner, "hello", { idempotencyKey: "same" });
  assert.equal(recovered.id, task.id);
  assert.equal(h.state.tasks.size, 1);
  assert.ok(h.state.tasks.get(task.id).job_id);
});

test("submission fails when pg-boss does not confirm a job id", async () => {
  const h = schedulingHarness();
  h.queue.send = async () => ({ jobId: null });
  await assert.rejects(
    h.agent.submitGoal(owner, "hello"),
    (error) => error.status === 503 && /did not confirm/.test(error.message)
  );
  assert.equal(h.state.tasks.size, 0);
  assert.ok(h.sqlLog.includes("ROLLBACK"));
});
