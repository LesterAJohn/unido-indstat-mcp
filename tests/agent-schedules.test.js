import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { AgentEngine } from "../src/agent/engine.js";
import { onceJobId } from "../src/agent/schedules.js";
import { SCHEDULE_TOOL_CATALOG } from "../src/agent/scheduleTools.js";
import { createMcpServer } from "../src/mcp/server.js";
import { withAuthenticatedContext, getAuthenticatedContext } from "../src/auth/context.js";
import { startAgentWorker } from "../src/agent/worker.js";
import { createHttpMcpServer } from "../src/http/server.js";
import { PgBossService } from "../src/services/pgBoss.js";
import { schedulingHarness, owner, agentConfig } from "./helpers/scheduling.js";

async function setup(h = schedulingHarness(), timing = { kind: "cron", cron: "0 9 * * *", tz: "America/New_York" }) {
  const grant = await h.schedules.createGrant(owner, { capabilities: ["service_health_check"] });
  const schedule = await h.schedules.create(owner, { goal: "Check health", grantId: grant.grant_id, timing });
  return { h, grant, schedule };
}
const trigger = (schedule, id = randomUUID()) => ({
  id, data: { scheduleId: schedule.schedule_id, revision: Number(schedule.revision), scope: owner }
});
// Durable payloads have precisely the three owner fields, not auth bearer data.
const jobFor = (schedule, id) => {
  const job = trigger(schedule, id);
  job.data.scope = { tenantId: owner.tenantId, principalType: owner.principalType, principalId: owner.principalId };
  return job;
};

test("recurring trigger -> fresh task -> actual agent/tool loop with restored owner and replay protection", async () => {
  const { h, schedule } = await setup();
  let calls = 0;
  let toolIdentity;
  const inference = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    calls++;
    const hasToolResult = input.messages.some((m) => m.role === "tool");
    const message = hasToolResult ? { role: "assistant", content: "Healthy" } :
      { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function",
        function: { name: "service_health_check", arguments: "{}" } }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `fake-${calls}`, object: "chat.completion", model: "fake",
      choices: [{ index: 0, message, finish_reason: hasToolResult ? "stop" : "tool_calls" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await new Promise((resolve) => inference.listen(0, "127.0.0.1", resolve));
  try {
    h.setConfig({ revision: 2, enabled: true, config: { ...agentConfig,
      inference: { ...agentConfig.inference, baseUrl: `http://127.0.0.1:${inference.address().port}/v1` } } });
    h.registry.register("service_health_check", { inputSchema: z.object({}) }, async () => {
      toolIdentity = getAuthenticatedContext().metadata;
      return { ok: true, health: "healthy" };
    });
    const engine = new AgentEngine({ agentService: h.agent, configStore: h.configStore,
      vaultService: { getSecret: async () => ({ apiKey: "fake-inference-key" }) },
      registry: h.registry, checkpointer: new MemorySaver() });
    const firstJob = jobFor(schedule);
    const first = await h.schedules.trigger(firstJob);
    assert.equal(first.status, "submitted");
    assert.equal(h.state.tasks.size, 1);
    const dispatched = [...h.state.jobs.values()].find((job) => job.data.taskId === first.task_id);
    assert.ok(dispatched);
    assert.equal(h.state.tasks.get(first.task_id).config_revision, 2);
    await engine.runJob(dispatched.data);
    assert.equal(h.state.tasks.get(first.task_id).status, "completed");
    assert.equal(toolIdentity.tenantId, owner.tenantId);
    assert.equal(toolIdentity.accountId, owner.principalId);
    assert.equal(toolIdentity.authMethod, "schedule");
    assert.deepEqual(await h.schedules.trigger(firstJob), first);
    const repeat = await h.schedules.trigger(jobFor(schedule));
    assert.notEqual(repeat.task_id, first.task_id);
    assert.notEqual(h.state.tasks.get(repeat.task_id).context_id, h.state.tasks.get(first.task_id).context_id);
    await engine.runJob([...h.state.jobs.values()].find((job) => job.data.taskId === repeat.task_id).data);
    const beforeReplay = calls;
    await engine.runJob(dispatched.data);
    assert.equal(calls, beforeReplay);
    assert.equal(h.state.tasks.size, 2);
  } finally {
    await new Promise((resolve) => inference.close(resolve));
  }
});

test("one-shot scheduling uses stable job identity, future time and idempotent reconciliation", async () => {
  const { h, schedule } = await setup(undefined, { kind: "once", at: "2026-12-01T10:00:00Z" });
  const id = onceJobId(schedule.schedule_id, schedule.revision);
  assert.equal(h.state.jobs.get(id).options.startAfter, "2026-12-01T10:00:00Z");
  await h.schedules.reconcile();
  assert.equal(h.state.jobs.size, 1);
  const result = await h.schedules.trigger(h.state.jobs.get(id));
  assert.equal(result.status, "submitted");
  await h.schedules.reconcile();
  assert.equal(h.state.tasks.size, 1);
  assert.equal(h.state.jobs.size, 2);
  await assert.rejects(h.schedules.create(owner, {
    goal: "test", grantId: schedule.grant_id, timing: { kind: "once", at: "2026-01-01T00:00:00Z" }
  }), /future/);
});

test("trigger and manual replay are durable, atomic and recover after enqueue/crash failures", async () => {
  const { h, schedule } = await setup();
  const job = jobFor(schedule);
  h.queue.crashAfterSend = true;
  await assert.rejects(h.schedules.trigger(job), /crash/);
  assert.equal(h.state.tasks.size, 0);
  assert.equal(h.state.jobs.size, 0);
  assert.equal(h.state.runs.size, 0);
  h.queue.crashAfterSend = false;
  const run = await h.schedules.trigger(job);
  assert.equal(run.status, "submitted");
  await h.schedules.trigger(job);
  assert.equal(h.state.tasks.size, 1);
  assert.equal(h.state.jobs.size, 1);
  const requestId = randomUUID();
  const manual = await h.schedules.runNow(owner, schedule.schedule_id, requestId);
  const same = await h.schedules.runNow(owner, schedule.schedule_id, requestId);
  assert.equal(manual.occurrenceId, same.occurrenceId);
  assert.equal(h.state.jobs.size, 2);
});

test("direct task dispatch rolls back on failure and legacy inserted/no-job task is recoverable", async () => {
  const h = schedulingHarness();
  h.queue.failSend = true;
  await assert.rejects(h.agent.submitGoal(owner, "health", { idempotencyKey: "direct" }), /enqueue/);
  assert.equal(h.state.tasks.size, 0);
  h.queue.failSend = false;
  const task = await h.agent.submitGoal(owner, "health", { idempotencyKey: "direct" });
  h.state.tasks.get(task.id).job_id = null;
  h.state.jobs.clear();
  const retry = await h.agent.submitGoal(owner, "health", { idempotencyKey: "direct" });
  assert.equal(retry.id, task.id);
  assert.equal(h.state.tasks.size, 1);
  assert.equal(h.state.jobs.size, 1);
  h.state.tasks.get(task.id).job_id = null;
  h.state.jobs.clear();
  await h.agent.recoverDispatches();
  assert.equal(h.state.jobs.size, 1);
  assert.ok(h.state.tasks.get(task.id).job_id);
});

test("legacy orphan links only a confirmed matching queue job and task dispatch IDs include the owner", async () => {
  const h = schedulingHarness();
  const task = await h.agent.submitGoal(owner, "health", { idempotencyKey: "confirm-existing" });
  const jobId = h.state.tasks.get(task.id).job_id;
  h.state.tasks.get(task.id).job_id = null;
  await h.agent.submitGoal(owner, "health", { idempotencyKey: "confirm-existing" });
  assert.equal(h.state.jobs.size, 1);
  assert.equal(h.state.tasks.get(task.id).job_id, jobId);
  const sameId = randomUUID();
  await h.agent.transaction(async (tx) => {
    const first = await h.agent.enqueueTask(tx, owner, { task_id: sameId });
    const second = await h.agent.enqueueTask(tx, { ...owner, principalId: "other", accountId: "other" }, { task_id: sameId });
    assert.notEqual(first, second);
  });
});

test("stale, deleted, disabled, missing config, disabled config and revoked grants are recorded skipped", async () => {
  for (const reason of ["stale_revision", "deleted", "disabled", "config_unavailable", "grant_revoked"]) {
    const { h, schedule, grant } = await setup();
    const job = jobFor(schedule);
    if (reason === "stale_revision") job.data.revision++;
    if (reason === "deleted") h.state.schedules.delete(schedule.schedule_id);
    if (reason === "disabled") h.state.schedules.get(schedule.schedule_id).enabled = false;
    if (reason === "config_unavailable") h.setConfig(null);
    if (reason === "grant_revoked") await h.schedules.revokeGrant(owner, grant.grant_id);
    const run = await h.schedules.trigger(job);
    assert.equal(run.status, "skipped");
    assert.equal(run.reason, reason);
    assert.equal(h.state.tasks.size, 0);
    assert.deepEqual(await h.schedules.trigger(job), run);
  }
  const { h, schedule } = await setup();
  h.setConfig({ revision: 1, enabled: false, config: agentConfig });
  assert.equal((await h.schedules.trigger(jobFor(schedule))).reason, "config_unavailable");
});

test("concurrent occurrences skip overlap and disabling does not cancel already submitted tasks", async () => {
  const { h, schedule } = await setup();
  const runs = await Promise.all([h.schedules.trigger(jobFor(schedule)), h.schedules.trigger(jobFor(schedule))]);
  assert.deepEqual(runs.map((r) => r.status).sort(), ["skipped", "submitted"]);
  assert.equal(runs.find((r) => r.status === "skipped").reason, "overlap");
  const taskId = runs.find((r) => r.task_id).task_id;
  await h.schedules.update(owner, schedule.schedule_id, 1, { enabled: false });
  assert.equal(h.state.tasks.get(taskId).status, "submitted");
});

test("ownership, grants, CAS, strict settings, redaction and actual pg-boss timezone preview validation", async () => {
  const { h, schedule } = await setup();
  const other = { ...owner, principalId: "other", accountId: "other" };
  await assert.rejects(h.schedules.get(other, schedule.schedule_id), (e) => e.status === 404);
  await assert.rejects(h.schedules.revokeGrant(other, schedule.grant_id), (e) => e.status === 404);
  await assert.rejects(h.schedules.create(other, { goal: "test", grantId: schedule.grant_id,
    timing: schedule.timing }), (e) => e.status === 403);
  assert.equal((await h.store.list(other, 50)).length, 0);
  await assert.rejects(h.schedules.update(owner, schedule.schedule_id, 9, {}), (e) => e.status === 409);
  await assert.rejects(h.schedules.update(owner, schedule.schedule_id, 1, { context: {} }));
  await assert.rejects(h.schedules.create(owner, { goal: "apiKey=test-secret-value", grantId: schedule.grant_id, timing: schedule.timing }), /secret/);
  await assert.rejects(h.schedules.createGrant(owner, { capabilities: ["agent_goal"] }), /non-runnable/);
  await assert.rejects(h.schedules.createGrant(owner, { capabilities: ["unknown"] }), /Unknown/);
  await assert.rejects(h.schedules.preview({ kind: "cron", cron: "* * * * *", tz: "America/New_Yrok" }), /timezone/);
  await assert.rejects(h.schedules.preview({ kind: "cron", cron: "* * * * *", missed: "catch-up" }));
  await assert.rejects(h.schedules.preview({ kind: "cron", cron: "* * * * * *" }), /five-field/);
  await assert.rejects(h.schedules.preview({ kind: "cron", cron: "not cron" }), /five-field/);
  const preview = await h.schedules.preview({ kind: "cron", cron: "0 9 * * *", tz: "America/New_York" },
    { from: "2026-03-07T00:00:00Z", count: 3 });
  assert.deepEqual(preview.occurrences, ["2026-03-07T14:00:00.000Z", "2026-03-08T13:00:00.000Z", "2026-03-09T13:00:00.000Z"]);
  await h.schedules.update(owner, schedule.schedule_id, 1, { goal: "Updated goal" });
  assert.equal((await h.schedules.get(owner, schedule.schedule_id)).enabled, true);
});

test("grant intersection restricts the tool loop and revocation blocks queued tasks before inference", async () => {
  const { h, schedule, grant } = await setup();
  const run = await h.schedules.trigger(jobFor(schedule));
  const row = h.state.tasks.get(run.task_id);
  assert.deepEqual(row.schedule_capabilities, ["service_health_check"]);
  assert.equal("bearerToken" in row, false);
  await h.schedules.revokeGrant(owner, grant.grant_id);
  let vaultCalls = 0;
  const engine = new AgentEngine({ agentService: h.agent, configStore: h.configStore,
    vaultService: { getSecret: async () => { vaultCalls++; } }, registry: h.registry });
  const result = await engine.runJob({ taskId: run.task_id, scope: owner });
  assert.equal(result.reason, "grant_revoked");
  assert.equal(vaultCalls, 0);
  assert.equal(h.state.tasks.get(run.task_id).status, "failed");
  await assert.rejects(h.agent.resumeTask(owner, run.task_id), (error) => error.status === 409 && /admin-authorized/.test(error.message));
});

test("schedule metadata and pg-boss writes roll back together and reconcile repairs a missing registration", async () => {
  const { h, schedule } = await setup();
  h.queue.failSchedule = true;
  await assert.rejects(h.schedules.update(owner, schedule.schedule_id, 1, { goal: "new" }), /schedule failure/);
  assert.equal(h.state.schedules.get(schedule.schedule_id).revision, 1);
  h.queue.failSchedule = false;
  h.state.cron.clear();
  await h.schedules.reconcile();
  assert.equal(h.state.cron.get(schedule.schedule_id).options.tz, "America/New_York");
  assert.equal(h.state.cron.get(schedule.schedule_id).data.revision, 1);
});

test("MCP scheduling tools stay discoverable without enabled agent, enforce admin gates and authenticated ownership", async () => {
  const { h, schedule } = await setup();
  const previous = process.env.MCP_ADMIN_AUTH_KEY;
  process.env.MCP_ADMIN_AUTH_KEY = "test-admin";
  h.agent.getConfig = async () => ({ enabled: false });
  const server = createMcpServer({ name: "schedule_test", version: "test", serviceClient: {},
    configStore: h.configStore, vaultService: {}, pgBossService: h.queue, agentService: h.agent, scheduleService: h.schedules });
  try {
    for (const entry of SCHEDULE_TOOL_CATALOG) {
      assert.ok(server._registeredTools[entry.name]);
      assert.notEqual(server._registeredTools[entry.name].enabled, false);
      assert.equal(server._toolRegistry.tools.get(entry.name).requiresAuthorizationKey, entry.requiresAuthorizationKey);
      if (entry.requiresAuthorizationKey) {
        const denied = await server._toolRegistry.tools.get(entry.name).handler({ authorizationKey: "wrong" });
        assert.equal(JSON.parse(denied.content[0].text).status, 401, entry.name);
      }
    }
    const invoke = (name, args) => withAuthenticatedContext({ metadata: {
      tenantId: owner.tenantId, principalType: "account", accountId: owner.principalId
    } }, async () => {
      const registration = server._toolRegistry.tools.get(name);
      const response = await registration.handler(registration.schema.parse(args));
      return JSON.parse(response.content[0].text);
    });
    const denied = await invoke("agent_schedule_disable", { scheduleId: schedule.schedule_id, expectedRevision: 1, authorizationKey: "wrong" });
    assert.equal(denied.status, 401);
    const deniedPreview = await invoke("agent_schedule_preview", { timing: schedule.timing, authorizationKey: "wrong" });
    assert.equal(deniedPreview.status, 401);
    const read = await invoke("agent_schedule_get", { scheduleId: schedule.schedule_id });
    assert.equal(read.data.schedule_id, schedule.schedule_id);
    const revoked = await invoke("agent_schedule_grant_revoke", { grantId: schedule.grant_id, authorizationKey: "test-admin" });
    assert.equal(revoked.data.active, false);
    const listing = await invoke("service_query_suggestion", { includeToolSchemas: true });
    assert.ok(JSON.stringify(listing).includes("agent_schedule_once"));
  } finally {
    if (previous === undefined) delete process.env.MCP_ADMIN_AUTH_KEY; else process.env.MCP_ADMIN_AUTH_KEY = previous;
    await server.close();
  }
});

test("worker registers after queue creation, consumes triggers and tasks, reconciles and shuts down gracefully", async () => {
  const { h, schedule } = await setup();
  let closed = false;
  const taskCalls = [];
  const settings = { mcpServerName: "schedule_test", mcpServerVersion: "test",
    agent: { workerEnabled: true, queueName: h.agent.queueName, triggerQueueName: h.schedules.triggerQueueName,
      checkpointSchema: "schedule_test_langgraph", scheduleReconcileMs: 60000, scheduleRetentionDays: 90 } };
  const worker = await startAgentWorker({ settings,
    runtime: { configStore: h.configStore, pgBossService: h.queue, close: async () => { closed = true; } },
    createServer: () => ({ _agentService: h.agent, _scheduleService: h.schedules, _toolRegistry: h.registry }),
    Engine: class { async runJob(data) { taskCalls.push(data); } },
    logger: { log() {}, error() {}, warn() {} }
  });
  try {
    assert.equal(h.workers.get(h.agent.queueName).options.includeMetadata, true);
    await h.workers.get(h.schedules.triggerQueueName).handler([jobFor(schedule)]);
    const taskJob = [...h.state.jobs.values()].find((job) => job.data.taskId);
    await h.workers.get(h.agent.queueName).handler([taskJob]);
    assert.equal(taskCalls[0].taskId, taskJob.data.taskId);
  } finally {
    await worker.stop();
  }
  assert.equal(closed, true);
});

test("HTTP scheduling discovery, admin gates, strict schemas and owner filtering use the real MCP transport", async () => {
  const { h, schedule } = await setup();
  const prior = process.env.MCP_ADMIN_AUTH_KEY;
  process.env.MCP_ADMIN_AUTH_KEY = "test-admin";
  h.agent.workerEnabled = false;
  h.agent.getConfig = async () => ({ enabled: false });
  const http = createHttpMcpServer({
    host: "127.0.0.1", port: 0, mcpPath: "/mcp", healthPath: "/healthz", authMode: "token",
    tokenVerifier: { verify: async (token) => ({
      ok: ["owner", "other"].includes(token),
      metadata: { tenantId: owner.tenantId, principalType: "account",
        accountId: token === "owner" ? owner.principalId : "other", scopes: ["mcp:invoke"] }
    }) },
    trustedProxy: false, allowedOrigins: [], allowedIps: [], maxBodyBytes: 100000,
    rateLimitWindowMs: 60000, rateLimitMaxRequests: 100, logger: { info() {}, error() {} },
    createMcpServer: () => createMcpServer({ name: "schedule_test", version: "test", serviceClient: {},
      configStore: h.configStore, vaultService: {}, pgBossService: h.queue, agentService: h.agent, scheduleService: h.schedules })
  });
  await http.start();
  const clients = [];
  try {
    const url = new URL(`http://127.0.0.1:${http.address().port}/mcp`);
    const denied = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 401);
    for (const token of ["owner", "other"]) {
      const client = new Client({ name: token, version: "1" }, { versionNegotiation: { mode: "auto" } });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(url, { authProvider: { token: async () => token } }));
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      assert.ok(names.includes("agent_schedule_once"));
      assert.ok(names.includes("agent_schedule_grant_revoke"));
      const own = await client.callTool({ name: "agent_schedule_get", arguments: { scheduleId: schedule.schedule_id } });
      assert.equal(JSON.parse(own.content[0].text).status, token === "owner" ? 200 : 404);
      const mutate = await client.callTool({ name: "agent_schedule_run_now", arguments: {
        scheduleId: schedule.schedule_id, requestId: randomUUID(), authorizationKey: "wrong"
      } });
      assert.equal(JSON.parse(mutate.content[0].text).status, 401);
    }
    const once = await clients[0].callTool({ name: "agent_schedule_once", arguments: {
      goal: "Future health check", grantId: schedule.grant_id, at: "2027-01-01T00:00:00Z", authorizationKey: "test-admin"
    } });
    assert.equal(JSON.parse(once.content[0].text).ok, true);
    const unknown = await clients[0].callTool({ name: "agent_schedule_once", arguments: {
      goal: "Future health check", grantId: schedule.grant_id, at: "2027-01-01T00:00:00Z",
      context: { instructions: "must not be silently ignored" }, authorizationKey: "test-admin"
    } });
    assert.equal(unknown.isError, true);
  } finally {
    for (const client of clients) await client.close();
    await http.close();
    if (prior === undefined) delete process.env.MCP_ADMIN_AUTH_KEY; else process.env.MCP_ADMIN_AUTH_KEY = prior;
  }
});

test("pg-boss cron supervision options and separate-database fail-closed guard", async () => {
  assert.equal(new PgBossService({ supervise: false }).buildBossOptions().schedule, false);
  assert.equal(new PgBossService({ supervise: true }).buildBossOptions().schedule, true);
  const h = schedulingHarness();
  h.agent.pool = { query: async () => ({ rows: [{ database: "app", host: "127.0.0.1", port: 5432 }] }) };
  h.queue.getBoss = async () => ({
    getDb: () => ({ executeSql: async () => ({ rows: [{ database: "other", host: "127.0.0.1", port: 5432 }] }) })
  });
  await assert.rejects(h.agent.assertQueueDatabase(), (error) => error.status === 503 && /same Postgres database/.test(error.message));
});

test("legacy failed queue submission recovers to submitted, without replacing task identity", async () => {
  const h = schedulingHarness();
  const task = await h.agent.submitGoal(owner, "Recover this", { idempotencyKey: "legacy" });
  const row = h.state.tasks.get(task.id);
  row.job_id = null;
  row.status = "failed";
  row.error = "Durable agent queue submission failed";
  h.state.jobs.clear();
  const recovered = await h.agent.submitGoal(owner, "Recover this", { idempotencyKey: "legacy" });
  assert.equal(recovered.id, task.id);
  assert.equal(h.state.tasks.get(task.id).status, "submitted");
  assert.ok(h.state.tasks.get(task.id).job_id);
});

test("scheduled worker intersects capabilities and rechecks grant revocation at each tool call", async () => {
  const { h, schedule, grant } = await setup();
  const run = await h.schedules.trigger(jobFor(schedule));
  let options;
  const engine = new AgentEngine({ agentService: h.agent, configStore: h.configStore,
    vaultService: { getSecret: async () => ({ apiKey: "fake" }) },
    registry: { runnableTools(input) { options = input; throw new Error("stop before inference"); } }
  });
  await assert.rejects(engine.runJob({ taskId: run.task_id, scope: owner }), /stop before inference/);
  assert.deepEqual(options.permittedCapabilities, ["service_health_check"]);
  await options.onInvoke({ phase: "start", name: "service_health_check", input: {} });
  await h.schedules.revokeGrant(owner, grant.grant_id);
  await assert.rejects(options.onInvoke({ phase: "start", name: "service_health_check", input: {} }), /revoked/);
});
