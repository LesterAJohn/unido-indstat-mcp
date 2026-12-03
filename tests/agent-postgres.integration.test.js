import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { AgentEngine, getCheckpointThreadId } from "../src/agent/engine.js";
import { AgentService, TASK_STATE } from "../src/agent/service.js";
import { ToolRegistry } from "../src/agent/toolRegistry.js";
import { ConfigStore } from "../src/services/configStore.js";

const databaseUrl = process.env.MCP_AGENT_TEST_DATABASE_URL;

test("opt-in Postgres agent integration covers migrations, CAS, scope, idempotency, memory, LangGraph checkpoint, and tool execution", {
  skip: !databaseUrl
}, async () => {
  const suffix = randomBytes(5).toString("hex");
  const mcpServerName = `agent_test_${suffix}`;
  const legacyAppName = `legacy_${suffix}`;
  const configStore = new ConfigStore({ connectionString: databaseUrl }, {
    mcpServerName,
    legacyAppName
  });
  const registry = new ToolRegistry();
  registry.register(
    "service_health_check",
    { description: "Return service health", inputSchema: z.object({}) },
    async () => ({
      content: [{ type: "text", text: JSON.stringify({ ok: true, status: 200 }) }]
    })
  );
  let queueCalls = 0;
  const service = new AgentService({
    configStore,
    vaultService: { async getSecret() { return { apiKey: "test-inference-key" }; } },
    pgBossService: {
      async send() {
        queueCalls += 1;
        return { jobId: `job-${queueCalls}` };
      }
    },
    queueName: `${mcpServerName}.agent.tasks`,
    registry,
    serverName: mcpServerName,
    workerEnabled: true
  });
  const scope = configStore.normalizeScope({
    tenantId: "tenant-a",
    userId: "user-a"
  });
  const config = {
    inference: {
      protocol: "openai-compatible",
      baseUrl: "http://127.0.0.1:0/v1",
      model: "fake-model"
    },
    credentialRef: "inference/test",
    temperature: 0,
    maxTokens: 256,
    timeLimitMs: 30000,
    instructions: "Use the permitted health tool. Test memory: needle-memory.",
    executionLimits: { maxToolCalls: 2, maxSteps: 4 },
    permittedCapabilities: ["service_health_check"],
    memory: { semantic: true, episodic: true, procedural: true, maxItems: 4 }
  };
  let inferenceCalls = 0;
  const receivedPrompts = [];
  const inferenceServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    receivedPrompts.push(JSON.stringify(requestBody.messages ?? []));
    inferenceCalls += 1;
    const toolName = requestBody.tools?.[0]?.function?.name ?? "service_health_check";
    const message = inferenceCalls === 1
      ? {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call-health-1",
            type: "function",
            function: { name: toolName, arguments: "{}" }
          }]
        }
      : { role: "assistant", content: "Service health check completed.", tool_calls: [] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: `completion-${inferenceCalls}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "fake-model",
      choices: [{ index: 0, message, finish_reason: inferenceCalls === 1 ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }));
  });

  try {
    await new Promise((resolve) => inferenceServer.listen(0, "127.0.0.1", resolve));
    const inferenceAddress = inferenceServer.address();
    config.inference.baseUrl = `http://127.0.0.1:${inferenceAddress.port}/v1`;
    const legacyTable = `${legacyAppName}_config`;
    await configStore.pool.query(`
      CREATE TABLE ${legacyTable} (
        user_id TEXT, tenant_id TEXT, principal_type TEXT, principal_id TEXT,
        key TEXT NOT NULL, value JSONB NOT NULL, updated_at TIMESTAMPTZ
      )
    `);
    await configStore.pool.query(
      `INSERT INTO ${legacyTable} (user_id,tenant_id,principal_type,principal_id,key,value)
       VALUES ('user-a','tenant-a','user','user-a','legacy/migrated','{"copied":true}')`
    );
    await configStore.initialize();
    assert.equal(
      (await configStore.getConfig("legacy/migrated", scope)).value.copied,
      true
    );
    const writes = await Promise.allSettled([
      service.writeConfig(scope, { config, enabled: true, expectedRevision: 0 }),
      service.writeConfig(scope, { config, enabled: true, expectedRevision: 0 })
    ]);
    assert.equal(writes.filter((write) => write.status === "fulfilled").length, 1);
    const rejectedWrite = writes.find((write) => write.status === "rejected");
    assert.equal(rejectedWrite.reason.status, 409);

    await service.addSemanticMemory(scope, "needle-memory: remember the normal health workflow", {
      apiKey: "should be redacted before storage"
    });
    const storedMemory = await configStore.pool.query(
      `SELECT metadata FROM ${configStore.namespace.semanticMemoriesTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3`,
      [scope.tenantId, scope.principalType, scope.principalId]
    );
    assert.equal(storedMemory.rows[0].metadata.apiKey, "[REDACTED]");
    await assert.rejects(
      service.addSemanticMemory(scope, "apiKey=test-secret-value"),
      /resembles a credential/
    );
    const ownMemories = await service.searchMemory(scope, "needle-memory");
    assert.equal(ownMemories.length, 1);
    const otherScope = configStore.normalizeScope({ tenantId: "tenant-a", userId: "user-b" });
    assert.equal((await service.searchMemory(otherScope, "needle-memory")).length, 0);

    const task = await service.submitGoal(scope, "Check service health", {
      idempotencyKey: "same-goal", authMethod: "oauth2", scopes: ["mcp:invoke"]
    });
    assert.equal((await service.getTask(scope, task.id)).auth_method, "oauth2");
    const repeated = await service.submitGoal(scope, "Check service health", { idempotencyKey: "same-goal" });
    assert.equal(repeated.id, task.id);
    assert.equal(queueCalls, 1);

    const engine = new AgentEngine({
      agentService: service,
      configStore,
      vaultService: service.vaultService,
      registry,
      checkpointSchema: configStore.namespace.langGraphSchema
    });
    await engine.runJob({
      taskId: task.id,
      scope: { tenantId: scope.tenantId, principalType: scope.principalType, principalId: scope.principalId }
    });
    assert.equal(inferenceCalls, 2);
    assert.ok(receivedPrompts[0].includes("needle-memory"));
    assert.equal((await service.getTask(scope, task.id)).status, "completed");
    assert.ok(await (await engine.getCheckpointer()).getTuple({
      configurable: { thread_id: getCheckpointThreadId(scope, task.id), checkpoint_ns: "" }
    }));
    const compositions = await service.listCompositions(scope);
    assert.equal(compositions.length, 1);
    assert.ok(compositions[0].tool_name.startsWith("agent_flow_"));
    assert.equal(compositions[0].definition.steps[0].tool, "service_health_check");
    assert.equal(compositions[0].definition.steps[0].inputSchema.type, "object");

    await service.updateTask(scope, task.id, {
      state: TASK_STATE.failed,
      statusName: "failed",
      error: "test retry"
    });
    const resumed = await service.resumeTask(scope, task.id);
    assert.equal(resumed.configRevision, Number((await service.getConfig(scope)).revision));
    assert.equal((await service.getTask(scope, task.id)).auth_method, null);
  } finally {
    await new Promise((resolve) => inferenceServer.close(resolve));
    await configStore.close();
  }
});
