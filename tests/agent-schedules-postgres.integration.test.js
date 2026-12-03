import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { AgentService } from "../src/agent/service.js";
import { ScheduleService } from "../src/agent/schedules.js";
import { ConfigStore } from "../src/services/configStore.js";
import { PgBossService } from "../src/services/pgBoss.js";
import { ToolRegistry } from "../src/agent/toolRegistry.js";
import { agentConfig } from "./helpers/scheduling.js";

const databaseUrl = process.env.MCP_AGENT_TEST_DATABASE_URL;
test("opt-in real Postgres/pg-boss: scheduling migrations, atomic dispatch, overlap, history, once and reconciliation", {
  skip: !databaseUrl
}, async () => {
  const name = `sched_${randomBytes(5).toString("hex")}`;
  const configStore = new ConfigStore({ connectionString: databaseUrl }, { mcpServerName: name });
  const n = configStore.namespace;
  const queue = new PgBossService({ connectionString: databaseUrl, schema: n.pgBossSchema, supervise: false });
  const registry = new ToolRegistry();
  registry.register("service_health_check", { inputSchema: {} }, async () => ({ ok: true }));
  const agent = new AgentService({ configStore, pgBossService: queue, registry,
    queueName: `${name}.agent.tasks`, workerEnabled: true });
  const schedules = new ScheduleService({ agentService: agent, pgBossService: queue,
    triggerQueueName: `${name}.agent.schedule-triggers` });
  const owner = configStore.normalizeScope({ tenantId: "tenant-a", accountId: "account-a" });
  const jobFor = (row) => ({ id: randomUUID(), data: schedules.payload(owner, row) });
  try {
    await configStore.initialize();
    assert.ok((await configStore.pool.query(`SELECT version FROM ${n.migrationsTable} WHERE version=3`)).rows[0]);
    await agent.writeConfig(owner, { expectedRevision: 0, enabled: true, config: agentConfig });
    const grant = await schedules.createGrant(owner, { capabilities: ["service_health_check"] });
    const schedule = await schedules.create(owner, { goal: "Check health", grantId: grant.grant_id,
      timing: { kind: "cron", cron: "0 9 * * *", tz: "America/New_York" } });
    const boss = await queue.getBoss();
    const registration = await boss.getSchedule(schedules.triggerQueueName, schedule.schedule_id);
    assert.equal(registration.timezone, "America/New_York");

    const job = jobFor(schedule);
    const originalSend = queue.send.bind(queue);
    queue.send = async (...args) => {
      await originalSend(...args);
      throw new Error("crash between enqueue and commit");
    };
    await assert.rejects(schedules.trigger(job), /crash/);
    assert.equal((await configStore.pool.query(`SELECT COUNT(*)::int AS count FROM ${n.agentTasksTable}`)).rows[0].count, 0);
    assert.equal((await configStore.pool.query(`SELECT COUNT(*)::int AS count FROM ${n.pgBossSchema}.job WHERE name=$1`,
      [agent.queueName])).rows[0].count, 0);
    queue.send = originalSend;
    const first = await schedules.trigger(job);
    assert.equal(first.status, "submitted");
    assert.equal((await schedules.trigger(job)).task_id, first.task_id);
    const queueJob = await boss.getJobById(agent.queueName, (await agent.getTask(owner, first.task_id)).job_id);
    assert.equal(queueJob.data.taskId, first.task_id);
    const overlapping = await Promise.all([schedules.trigger(jobFor(schedule)), schedules.trigger(jobFor(schedule))]);
    assert.ok(overlapping.every((run) => run.reason === "overlap"));
    await configStore.pool.query(`UPDATE ${n.agentTasksTable} SET status='completed' WHERE task_id=$1`, [first.task_id]);
    const next = await schedules.trigger(jobFor(schedule));
    assert.notEqual(next.task_id, first.task_id);
    const history = await schedules.store.history(owner, schedule.schedule_id, 20);
    assert.ok(history.some((run) => run.task_status === "completed"));
    assert.equal((await schedules.store.history({ ...owner, principalId: "another" }, schedule.schedule_id, 20)).length, 0);
    await schedules.revokeGrant(owner, grant.grant_id);
    assert.equal((await schedules.trigger(jobFor(schedule))).reason, "grant_revoked");

    const onceGrant = await schedules.createGrant(owner, { capabilities: [] });
    const once = await schedules.create(owner, { goal: "One time", grantId: onceGrant.grant_id,
      timing: { kind: "once", at: new Date(Date.now() + 3600000).toISOString() } });
    const before = (await configStore.pool.query(`SELECT COUNT(*)::int AS count FROM ${n.pgBossSchema}.job
      WHERE name=$1`, [schedules.triggerQueueName])).rows[0].count;
    await boss.unschedule(schedules.triggerQueueName, schedule.schedule_id);
    await schedules.reconcile();
    assert.ok(await boss.getSchedule(schedules.triggerQueueName, schedule.schedule_id));
    const after = (await configStore.pool.query(`SELECT COUNT(*)::int AS count FROM ${n.pgBossSchema}.job
      WHERE name=$1`, [schedules.triggerQueueName])).rows[0].count;
    assert.equal(after, before);
    assert.ok(once.schedule_id);
  } finally {
    await queue.stop();
    // This test owns a fresh random namespace; never touches production objects.
    await configStore.pool.query(`DROP SCHEMA IF EXISTS ${n.pgBossSchema} CASCADE`);
    for (const table of Object.entries(n).filter(([key]) => key.endsWith("Table")).map(([, value]) => value)) {
      await configStore.pool.query(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
    await configStore.close();
  }
});
