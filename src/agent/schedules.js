import { createHash, randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { z } from "zod";
import { validateAgentConfig } from "./config.js";
import { ScheduleStore } from "./scheduleStore.js";

const failure = (status, message) => Object.assign(new Error(message), { status });
const uuid = z.string().uuid();
const iso = z.string().datetime({ offset: true });
export const timingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cron"), cron: z.string().trim().min(1).max(120),
    tz: z.string().min(1).max(100).default("UTC"), missed: z.literal("skip").default("skip") }).strict(),
  z.object({ kind: z.literal("once"), at: iso }).strict()
]);
export const retrySchema = z.object({
  retryLimit: z.number().int().min(0).max(10).default(3),
  retryDelay: z.number().int().min(1).max(3600).default(5)
}).strict();
export const scheduleSchema = z.object({
  goal: z.string().min(1), grantId: uuid, timing: timingSchema,
  enabled: z.boolean().default(true), retryPolicy: retrySchema.default({ retryLimit: 3, retryDelay: 5 })
}).strict();
export const grantSchema = z.object({
  capabilities: z.array(z.string().min(1)).max(100),
  scopes: z.array(z.enum(["mcp:invoke", "mcp:write", "mcp:admin"])).max(3).default(["mcp:invoke"])
}).strict();
export const schedulePatchSchema = z.object({
  goal: z.string().min(1).optional(), grantId: uuid.optional(),
  timing: timingSchema.optional(), enabled: z.boolean().optional(),
  retryPolicy: retrySchema.optional()
}).strict();

export function onceJobId(id, revision) {
  const hex = createHash("sha256").update(`schedule:${id}:${revision}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export class ScheduleService {
  constructor({ agentService, pgBossService, triggerQueueName, store, now = () => new Date() }) {
    this.agent = agentService;
    this.queue = pgBossService;
    this.triggerQueueName = triggerQueueName;
    this.store = store ?? new ScheduleStore(agentService);
    this.now = now;
    // The actual installed pg-boss parser/preview; never starts a connection.
    this.previewer = new PgBoss({ schedule: false, supervise: false });
  }

  async preview(timing, { from = this.now().toISOString(), count = 5 } = {}) {
    timing = timingSchema.parse(timing);
    iso.parse(from);
    z.number().int().min(1).max(20).parse(count);
    if (timing.kind === "once") return { occurrences: new Date(timing.at) > new Date(from) ? [timing.at] : [], timing };
    // Bound to minute-or-coarser cron: pg-boss's dispatch window is 60s.
    if (timing.cron.split(/\s+/).length !== 5) throw failure(400, "Only five-field cron expressions are supported");
    try {
      const occurrences = await this.previewer.previewSchedule(timing.cron, { tz: timing.tz, from: new Date(from), count });
      return { occurrences: occurrences.map((date) => date.toISOString()), timing };
    } catch (error) {
      throw failure(400, `Invalid cron/timezone: ${error.message}`);
    }
  }

  async validate(input, { future = true } = {}) {
    const value = scheduleSchema.parse(input);
    value.goal = this.agent.validateGoal(value.goal);
    await this.preview(value.timing);
    if (future && value.timing.kind === "once" && new Date(value.timing.at) <= this.now()) {
      throw failure(400, "One-shot time must be in the future");
    }
    return value;
  }

  async createGrant(scope, input) {
    const value = grantSchema.parse(input);
    value.capabilities = [...new Set(value.capabilities)];
    for (const name of value.capabilities) {
      if (name.startsWith("agent_") || !this.agent.registry.tools.has(name)) {
        throw failure(400, `Unknown or non-runnable capability: ${name}`);
      }
      if (this.agent.registry.tools.get(name).requiresAuthorizationKey && !value.scopes.includes("mcp:admin")) {
        throw failure(400, `Capability ${name} requires mcp:admin in the grant`);
      }
    }
    return this.store.transaction((tx) => this.store.createGrant(scope, { ...value, grantId: randomUUID() }, tx));
  }

  async getGrant(scope, id) {
    await this.agent.configStore.initialize();
    const grant = await this.store.grant(scope, uuid.parse(id));
    if (!grant) throw failure(404, "Schedule grant was not found");
    return grant;
  }

  async revokeGrant(scope, id) {
    return this.store.transaction(async (tx) => {
      const row = await this.store.revokeGrant(scope, uuid.parse(id), tx);
      if (!row) throw failure(404, "Schedule grant was not found");
      return row;
    });
  }

  async ensureQueues() {
    if (!this.queue || this.queue.enabled === false) throw failure(503, "pg-boss is unavailable or disabled");
    await this.agent.assertQueueDatabase();
    await this.queue.createQueue(this.agent.queueName);
    await this.queue.createQueue(this.triggerQueueName);
  }

  options(tx) {
    return this.queue.transactionOptions?.(tx) ?? { db: { executeSql: (sql, values) => tx.query(sql, values) } };
  }

  payload(scope, row) {
    return { scheduleId: row.schedule_id, revision: Number(row.revision),
      scope: { tenantId: scope.tenantId, principalType: scope.principalType, principalId: scope.principalId } };
  }

  async sync(scope, row, tx) {
    const boss = await this.queue.getBoss();
    const options = this.options(tx);
    // Upsert/unschedule and schedule metadata live in the same app DB transaction.
    if (row.deleted || !row.enabled || row.timing.kind !== "cron") {
      await boss.unschedule(this.triggerQueueName, row.schedule_id, options);
    } else {
      await boss.schedule(this.triggerQueueName, row.timing.cron, this.payload(scope, row), {
        ...options, key: row.schedule_id, tz: row.timing.tz, missed: row.timing.missed,
        retryLimit: 10, retryDelay: 5
      });
    }
    if (!row.deleted && row.enabled && row.timing.kind === "once") {
      const id = onceJobId(row.schedule_id, row.revision);
      if (!await this.store.run(id, tx)) {
        const sent = await this.queue.send(this.triggerQueueName, this.payload(scope, row), {
          ...options, id, startAfter: row.timing.at, retryLimit: 10, retryDelay: 5
        });
        if (!sent?.jobId) {
          const exists = await tx.query(
            `SELECT id FROM ${this.agent.namespace.pgBossSchema}.job WHERE name=$1 AND id=$2`, [this.triggerQueueName, id]
          );
          if (!exists.rows[0]) throw failure(503, "One-shot queue job was not confirmed");
        }
      }
    }
  }

  async create(scope, input) {
    const value = await this.validate(input);
    await this.ensureQueues();
    return this.store.transaction(async (tx) => {
      const grant = await this.store.grant(scope, value.grantId, tx, true);
      if (!grant?.active) throw failure(403, "An active owner-scoped schedule grant is required");
      const row = await this.store.save(scope, {
        schedule_id: randomUUID(), revision: 1, grant_id: value.grantId, goal: value.goal,
        timing: value.timing, retry_policy: value.retryPolicy, enabled: value.enabled
      }, tx);
      await this.sync(scope, row, tx);
      return row;
    });
  }

  async get(scope, id) {
    await this.agent.configStore.initialize();
    const row = await this.store.get(scope, uuid.parse(id));
    if (!row || row.deleted) throw failure(404, "Schedule was not found");
    return row;
  }

  async update(scope, id, expectedRevision, patch) {
    uuid.parse(id);
    z.number().int().positive().parse(expectedRevision);
    const cleanPatch = schedulePatchSchema.extend({ deleted: z.boolean().optional() }).strict().parse(patch);
    await this.ensureQueues();
    return this.store.transaction(async (tx) => {
      const current = await this.store.get(scope, id, tx, true);
      if (!current || current.deleted) throw failure(404, "Schedule was not found");
      if (Number(current.revision) !== expectedRevision) throw failure(409, "Schedule revision conflict");
      const merged = { goal: current.goal, grantId: current.grant_id, timing: current.timing,
        retryPolicy: current.retry_policy, enabled: current.enabled, ...cleanPatch };
      delete merged.deleted;
      const value = await this.validate(merged, {
        future: cleanPatch.timing !== undefined || (cleanPatch.enabled === true && current.timing.kind === "once")
      });
      const grant = await this.store.grant(scope, value.grantId, tx, true);
      if (!grant?.active && value.enabled && !cleanPatch.deleted) throw failure(403, "Schedule grant is revoked or missing");
      const row = await this.store.save(scope, {
        ...current, revision: expectedRevision + 1, goal: value.goal, grant_id: value.grantId,
        timing: value.timing, retry_policy: value.retryPolicy, enabled: cleanPatch.deleted ? false : value.enabled,
        deleted: cleanPatch.deleted ?? false
      }, tx);
      await this.sync(scope, row, tx);
      return row;
    });
  }

  async runNow(scope, id, requestId) {
    uuid.parse(requestId);
    await this.ensureQueues();
    return this.store.transaction(async (tx) => {
      const row = await this.store.get(scope, uuid.parse(id), tx, true);
      if (!row || row.deleted) throw failure(404, "Schedule was not found");
      if (!row.enabled) throw failure(409, "Schedule is disabled");
      const grant = await this.store.grant(scope, row.grant_id, tx, true);
      if (!grant?.active) throw failure(403, "Schedule grant is revoked");
      const occurrenceId = onceJobId(`${id}:${requestId}`, row.revision);
      const previous = await this.store.run(occurrenceId, tx);
      if (previous) return { occurrenceId, run: previous };
      const sent = await this.queue.send(this.triggerQueueName, this.payload(scope, row), {
        ...this.options(tx), id: occurrenceId, retryLimit: 10, retryDelay: 5
      });
      if (!sent?.jobId) {
        const exists = await tx.query(
          `SELECT id FROM ${this.agent.namespace.pgBossSchema}.job WHERE name=$1 AND id=$2`, [this.triggerQueueName, occurrenceId]
        );
        if (!exists.rows[0]) throw failure(503, "Schedule trigger job was not confirmed");
      }
      return { occurrenceId, queued: true };
    });
  }

  async trigger(job) {
    const data = z.object({ scheduleId: uuid, revision: z.number().int().positive(),
      scope: z.object({ tenantId: z.string().min(1), principalType: z.enum(["user", "account"]), principalId: z.string().min(1) }).strict()
    }).strict().parse(job.data);
    const occurrenceId = uuid.parse(job.id);
    const scope = this.agent.configStore.normalizeScope(data.scope);
    return this.store.transaction(async (tx) => {
      // Lock the schedule even on retries. All revisions serialize here, so two
      // simultaneous occurrences cannot both pass the overlap test.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
        this.agent.namespace.postgres, `schedule:${data.scheduleId}`
      ]);
      const prior = await this.store.run(occurrenceId, tx);
      if (prior) return prior;
      const row = await this.store.get(scope, data.scheduleId, tx, true);
      const record = (status, reason, taskId) => this.store.record(scope, {
        occurrence_id: occurrenceId, schedule_id: data.scheduleId, revision: data.revision,
        status, reason, task_id: taskId
      }, tx);
      if (!row || row.deleted) return record("skipped", "deleted");
      if (Number(row.revision) !== data.revision) return record("skipped", "stale_revision");
      if (!row.enabled) return record("skipped", "disabled");
      const config = await this.agent.getConfigRow(scope, tx, true);
      if (!config?.enabled) return record("skipped", "config_unavailable");
      const grant = await this.store.grant(scope, row.grant_id, tx, true);
      if (!grant?.active) return record("skipped", "grant_revoked");
      if (await this.store.overlap(row.schedule_id, tx)) return record("skipped", "overlap");
      const validated = validateAgentConfig(config.config);
      const capabilities = validated.permittedCapabilities.filter((name) => grant.capabilities.includes(name));
      const task = await this.agent.submitGoal(scope, row.goal, {
        client: tx, idempotencyKey: `schedule:${occurrenceId}`, scheduleId: row.schedule_id,
        grantId: row.grant_id, capabilities, scopes: grant.scopes, retryPolicy: row.retry_policy
      });
      return record("submitted", null, task.id);
    });
  }

  async taskAuthority(scope, row) {
    const grant = await this.store.grant(scope, row.schedule_grant_id);
    if (!grant?.active) throw failure(403, "Schedule grant has been revoked");
    return {
      capabilities: (row.schedule_capabilities ?? []).filter((name) => grant.capabilities.includes(name)),
      scopes: (row.auth_scopes ?? []).filter((name) => grant.scopes.includes(name))
    };
  }

  async reconcile({ retentionDays = 90 } = {}) {
    await this.ensureQueues();
    const rows = await this.store.all();
    for (const row of rows) {
      const scope = this.agent.configStore.normalizeScope({
        tenantId: row.tenant_id, principalType: row.principal_type, principalId: row.principal_id
      });
      await this.store.transaction(async (tx) => {
        const current = await this.store.get(scope, row.schedule_id, tx, true);
        if (current) await this.sync(scope, current, tx);
      });
    }
    // Remove orphan pg-boss registrations, including those left by older code.
    const boss = await this.queue.getBoss();
    const registrations = await boss.getSchedules(this.triggerQueueName);
    const ids = new Set(rows.filter((row) => row.enabled && !row.deleted && row.timing.kind === "cron").map((row) => row.schedule_id));
    for (const registration of registrations) {
      if (!ids.has(registration.key)) {
        // Recheck under a global reconciliation lock against concurrent creates.
        await this.store.transaction(async (tx) => {
          const found = await tx.query(`SELECT schedule_id FROM ${this.agent.namespace.agentSchedulesTable}
            WHERE schedule_id::text=$1 AND enabled AND NOT deleted AND timing->>'kind'='cron' FOR UPDATE`, [registration.key]);
          if (!found.rows[0]) await boss.unschedule(this.triggerQueueName, registration.key, this.options(tx));
        });
      }
    }
    await this.store.prune(retentionDays);
  }
}
