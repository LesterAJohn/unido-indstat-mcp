import { randomUUID } from "node:crypto";
import { AgentService } from "../../src/agent/service.js";
import { ScheduleService } from "../../src/agent/schedules.js";
import { ToolRegistry } from "../../src/agent/toolRegistry.js";
import { deriveNamespaceNames } from "../../src/config/namespace.js";
import { resolveTenantPrincipalScope } from "../../src/config/scope.js";

export const owner = resolveTenantPrincipalScope({ tenantId: "tenant-a", accountId: "account-a" });
export const agentConfig = {
  inference: { protocol: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "fake" },
  credentialRef: "inference/test", temperature: 0, maxTokens: 256, timeLimitMs: 30000,
  instructions: "Call the health tool.", executionLimits: { maxToolCalls: 2, maxSteps: 4 },
  permittedCapabilities: ["service_health_check"],
  memory: { semantic: false, episodic: false, procedural: false, maxItems: 4 }
};
const sameOwner = (row, scope) => row?.tenant_id === scope.tenantId &&
  row.principal_type === scope.principalType && row.principal_id === scope.principalId;
const ownerRow = (scope) => ({ tenant_id: scope.tenantId, principal_type: scope.principalType, principal_id: scope.principalId });

export function schedulingHarness() {
  let state = { schedules: new Map(), grants: new Map(), runs: new Map(), tasks: new Map(), jobs: new Map(), cron: new Map() };
  let tail = Promise.resolve();
  const n = deriveNamespaceNames("schedule_test");
  const sqlLog = [];
  const execute = async (tx, sql, values = []) => {
    sqlLog.push(sql);
    const s = tx.state ?? state;
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
    if (sql.includes("FAKE_SEND")) {
      const [id, name, data, options] = values;
      if (s.jobs.has(id)) return { rows: [] };
      s.jobs.set(id, { id, name, data, options });
      return { rows: [{ id }] };
    }
    if (sql.includes("FAKE_SCHEDULE")) {
      const [key, cron, data, options] = values;
      s.cron.set(key, { key, cron, data, options });
      return { rows: [] };
    }
    if (sql.includes("FAKE_UNSCHEDULE")) { s.cron.delete(values[0]); return { rows: [] }; }
    if (sql.includes(`${n.pgBossSchema}.job`)) {
      const row = s.jobs.get(values[1]);
      return { rows: row?.name === values[0] ? [{ id: row.id, data: row.data }] : [] };
    }
    if (sql.includes(`INSERT INTO ${n.agentTasksTable}`)) {
      const [tenant_id, principal_type, principal_id, task_id, context_id, goal, config_revision,
        idempotency_key, auth_scopes, task, schedule_id, schedule_grant_id, schedule_capabilities, auth_method] = values;
      const row = { tenant_id, principal_type, principal_id, task_id, context_id, goal, config_revision,
        idempotency_key, auth_scopes: JSON.parse(auth_scopes), task: JSON.parse(task), schedule_id, schedule_grant_id,
        schedule_capabilities: JSON.parse(schedule_capabilities), auth_method, status: "submitted", job_id: null };
      s.tasks.set(task_id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes(`UPDATE ${n.agentTasksTable}`)) {
      const row = s.tasks.get(values[3]);
      if (!row) return { rows: [], rowCount: 0 };
      if (sql.includes("job_id=$5")) row.job_id = values[4];
      else if (sql.includes("status=$5")) {
        Object.assign(row, { status: values[4], task: JSON.parse(values[5]), result: JSON.parse(values[6]), error: values[7] });
      } else if (sql.includes("status='submitted'")) {
        row.status = "submitted";
        row.error = null;
        row.task = sql.includes("jsonb_set") ? { ...row.task, status: JSON.parse(values[4]) } : JSON.parse(values[4]);
        if (sql.includes("auth_method=$7")) {
          row.auth_method = values[6];
          row.auth_scopes = JSON.parse(values[5]);
        }
      }
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes(`FROM ${n.agentTasksTable}`)) {
      let rows = [...s.tasks.values()];
      if (sql.includes("job_id IS NULL")) rows = rows.filter((r) => !r.job_id &&
        (r.status === "submitted" || r.status === "failed" && r.error === "Durable agent queue submission failed"));
      else rows = rows.filter((r) => sameOwner(r, { tenantId: values[0], principalType: values[1], principalId: values[2] }) &&
        (sql.includes("idempotency_key=$4") ? r.idempotency_key === values[3] : r.task_id === values[3]));
      return { rows, rowCount: rows.length };
    }
    return { rows: [] };
  };
  const pool = {
    query(sql, values) { return execute({}, sql, values); },
    async connect() {
      let unlock;
      const previous = tail;
      tail = new Promise((resolve) => { unlock = resolve; });
      await previous;
      const tx = {
        state: null,
        async query(sql, values) {
          if (sql === "BEGIN") { sqlLog.push(sql); tx.state = structuredClone(state); return { rows: [] }; }
          if (sql === "COMMIT") { sqlLog.push(sql); state = tx.state; tx.state = null; return { rows: [] }; }
          if (sql === "ROLLBACK") { sqlLog.push(sql); tx.state = null; return { rows: [] }; }
          return execute(tx, sql, values);
        },
        release() { unlock(); }
      };
      return tx;
    }
  };
  const configStore = {
    pool, namespace: n, defaultScope: owner,
    initialize: async () => {}, normalizeScope: resolveTenantPrincipalScope
  };
  const registry = new ToolRegistry({ adminAuthKey: "test-admin" });
  registry.register("service_health_check", { inputSchema: {} }, async () => ({ ok: true }));
  const workers = new Map();
  const queue = {
    enabled: true, failSend: false, crashAfterSend: false, failSchedule: false, created: [],
    transactionOptions: (client) => ({ db: { executeSql: (sql, values) => client.query(sql, values) } }),
    async createQueue(name) { this.created.push(name); },
    async send(name, data, options) {
      if (this.failSend) throw new Error("injected enqueue failure");
      const id = options.id ?? randomUUID();
      const result = await options.db.executeSql("FAKE_SEND", [id, name, data, { ...options, db: undefined }]);
      if (this.crashAfterSend) throw new Error("injected crash after queue insertion");
      return { jobId: result.rows[0]?.id ?? null };
    },
    async getBoss() { return boss; }
  };
  const boss = {
    async schedule(name, cron, data, options) {
      if (queue.failSchedule) throw new Error("injected schedule failure");
      await options.db.executeSql("FAKE_SCHEDULE", [options.key, cron, data, { ...options, db: undefined }]);
    },
    async unschedule(name, key, options) { await options.db.executeSql("FAKE_UNSCHEDULE", [key]); },
    async getSchedules() { return [...state.cron.values()]; },
    async work(name, options, handler) {
      if (!queue.created.includes(name)) throw new Error("queue must exist before worker registration");
      workers.set(name, { options, handler });
    },
    on() {}
  };
  const agent = new AgentService({ configStore, registry, pgBossService: queue,
    queueName: "schedule_test.agent.tasks", workerEnabled: true });
  let currentConfig = { revision: 1, enabled: true, config: structuredClone(agentConfig) };
  agent.getConfigRow = async () => currentConfig;
  agent.getConfigRevision = async () => currentConfig;
  const store = {
    transaction: (fn) => agent.transaction(fn),
    async get(scope, id, tx) {
      const row = (tx?.state ?? state).schedules.get(id);
      return sameOwner(row, scope) ? row : null;
    },
    async list(scope, limit) { return [...state.schedules.values()].filter((r) => sameOwner(r, scope) && !r.deleted).slice(0, limit); },
    async save(scope, row, tx) {
      const saved = { ...row, ...ownerRow(scope) }; tx.state.schedules.set(row.schedule_id, saved); return saved;
    },
    async grant(scope, id, tx) {
      const row = (tx?.state ?? state).grants.get(id); return sameOwner(row, scope) ? row : null;
    },
    async createGrant(scope, input, tx) {
      const row = { grant_id: input.grantId, capabilities: input.capabilities, scopes: input.scopes, active: true, ...ownerRow(scope) };
      tx.state.grants.set(row.grant_id, row); return row;
    },
    async revokeGrant(scope, id, tx) {
      const row = await store.grant(scope, id, tx); if (row) row.active = false; return row;
    },
    async run(id, tx) { return tx.state.runs.get(id); },
    async record(scope, row, tx) { const value = { ...row, ...ownerRow(scope) }; tx.state.runs.set(row.occurrence_id, value); return value; },
    async overlap(id, tx) {
      return [...tx.state.tasks.values()].some((t) => t.schedule_id === id && ["submitted", "working"].includes(t.status));
    },
    async history(scope, id, limit) {
      return [...state.runs.values()].filter((r) => sameOwner(r, scope) && r.schedule_id === id).slice(0, limit);
    },
    async all() { return [...state.schedules.values()]; }, async prune() {}
  };
  const schedules = new ScheduleService({ agentService: agent, pgBossService: queue,
    triggerQueueName: "schedule_test.agent.schedule-triggers", store, now: () => new Date("2026-11-08T00:00:00Z") });
  agent.scheduleService = schedules;
  return { agent, schedules, store, queue, registry, pool, configStore, workers, sqlLog,
    get state() { return state; }, setConfig(value) { currentConfig = value; } };
}
