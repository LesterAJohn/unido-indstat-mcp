import { PgBoss } from "pg-boss";

const PURGE_SCOPES = new Set(["queued", "stored", "all"]);

function serviceDisabledError() {
  const error = new Error(
    "pg-boss integration is disabled. Set PGBOSS_ENABLED=true to enable queueing tools."
  );
  error.status = 503;
  return error;
}

export class PgBossService {
  constructor({
    enabled = true,
    connectionString = "",
    host = "127.0.0.1",
    port = 5432,
    database = "mcp_config",
    user = "mcp_user",
    password = "mcp_password",
    schema = "pgboss",
    supervise = false,
    schedule = supervise,
    migrate = true,
    createSchema = true,
    maxPoolSize,
    appName = "skeleton",
    createBoss
  } = {}) {
    this.enabled = Boolean(enabled);
    this.connectionString = String(connectionString ?? "").trim();
    this.host = String(host ?? "127.0.0.1").trim();
    this.port = Number(port ?? 5432);
    this.database = String(database ?? "mcp_config").trim();
    this.user = String(user ?? "mcp_user").trim();
    this.password = String(password ?? "");
    this.schema = String(schema ?? "pgboss").trim() || "pgboss";
    this.supervise = Boolean(supervise);
    this.schedulingEnabled = Boolean(schedule);
    this.migrate = Boolean(migrate);
    this.createSchema = Boolean(createSchema);
    this.maxPoolSize = Number.isInteger(maxPoolSize) && maxPoolSize > 0 ? maxPoolSize : undefined;
    this.appName = String(appName ?? "skeleton").trim() || "skeleton";
    this.createBoss = typeof createBoss === "function" ? createBoss : null;

    this.boss = null;
    this.startPromise = null;
    this.lastBossError = null;
  }

  getConnectionInfo() {
    return {
      enabled: this.enabled,
      started: Boolean(this.boss),
      schema: this.schema,
      supervise: this.supervise,
      schedule: this.schedulingEnabled,
      migrate: this.migrate,
      createSchema: this.createSchema,
      maxPoolSize: this.maxPoolSize ?? null,
      connectionStringConfigured: Boolean(this.connectionString),
      host: this.connectionString ? null : this.host,
      port: this.connectionString ? null : this.port,
      database: this.connectionString ? null : this.database,
      userConfigured: Boolean(this.user),
      passwordConfigured: Boolean(this.password)
    };
  }

  buildBossOptions() {
    const options = {
      schema: this.schema,
      supervise: this.supervise,
      schedule: this.schedulingEnabled,
      migrate: this.migrate,
      createSchema: this.createSchema,
      application_name: `${this.appName}-pgboss`
    };

    if (this.connectionString) {
      options.connectionString = this.connectionString;
    } else {
      options.host = this.host;
      options.port = this.port;
      options.database = this.database;
      options.user = this.user;
      options.password = this.password;
    }

    if (this.maxPoolSize) {
      options.max = this.maxPoolSize;
    }

    return options;
  }

  async getBoss() {
    if (!this.enabled) {
      throw serviceDisabledError();
    }

    if (this.boss) {
      return this.boss;
    }

    if (!this.startPromise) {
      this.startPromise = (async () => {
        const boss = this.createBoss
          ? await this.createBoss(this.buildBossOptions())
          : new PgBoss(this.buildBossOptions());

        if (typeof boss.on === "function") {
          boss.on("error", (error) => {
            this.lastBossError = error instanceof Error ? error.message : String(error);
          });
        }

        if (typeof boss.start === "function") {
          await boss.start();
        }

        this.boss = boss;
        return boss;
      })();

      this.startPromise.catch(() => {
        this.startPromise = null;
      });
    }

    return this.startPromise;
  }

  async stop({ timeout = 5000 } = {}) {
    if (!this.boss) {
      return;
    }

    const boss = this.boss;
    this.boss = null;
    this.startPromise = null;
    await boss.stop({ close: true, graceful: true, timeout });
  }

  async healthcheck() {
    const boss = await this.getBoss();
    const installed = await boss.isInstalled();
    const schemaVersion = installed ? await boss.schemaVersion() : null;

    return {
      ok: true,
      enabled: this.enabled,
      started: true,
      installed,
      schemaVersion,
      schema: this.schema,
      lastBossError: this.lastBossError
    };
  }

  async getStatus() {
    const boss = await this.getBoss();
    const installed = await boss.isInstalled();
    const schemaVersion = installed ? await boss.schemaVersion() : null;

    return {
      connection: this.getConnectionInfo(),
      installed,
      schemaVersion,
      maintaining: typeof boss.isMaintaining === "function" ? boss.isMaintaining() : null,
      timekeeping: typeof boss.isTimekeeping === "function" ? boss.isTimekeeping() : null,
      lastBossError: this.lastBossError
    };
  }

  // Queue management ---------------------------------------------------------

  async createQueue(name, options = {}) {
    const boss = await this.getBoss();
    await boss.createQueue(name, options);
    return boss.getQueue(name);
  }

  async updateQueue(name, options = {}) {
    const boss = await this.getBoss();
    await boss.updateQueue(name, options);
    return boss.getQueue(name);
  }

  async deleteQueue(name) {
    const boss = await this.getBoss();
    await boss.deleteQueue(name);
    return { deleted: true, name };
  }

  async getQueue(name) {
    const boss = await this.getBoss();
    return boss.getQueue(name);
  }

  async getQueues(names) {
    const boss = await this.getBoss();
    return boss.getQueues(Array.isArray(names) && names.length > 0 ? names : undefined);
  }

  async getQueueStats(name, options = {}) {
    const boss = await this.getBoss();
    return boss.getQueueStats(name, options);
  }

  async purgeQueue(name, scope = "queued") {
    const normalizedScope = String(scope ?? "queued").toLowerCase();
    if (!PURGE_SCOPES.has(normalizedScope)) {
      const error = new Error("purge scope must be one of: queued, stored, all");
      error.status = 400;
      throw error;
    }

    const boss = await this.getBoss();
    let deletedCount;
    if (normalizedScope === "queued") {
      deletedCount = await boss.deleteQueuedJobs(name);
    } else if (normalizedScope === "stored") {
      deletedCount = await boss.deleteStoredJobs(name);
    } else {
      deletedCount = await boss.deleteAllJobs(name);
    }

    return { name, scope: normalizedScope, deletedCount };
  }

  // Job submission -----------------------------------------------------------

  async send(name, data, options = {}) {
    const boss = await this.getBoss();
    const jobId = await boss.send(name, data ?? null, options);
    return { jobId, name };
  }

  // pg-boss IDatabase adapter: every statement uses the caller's transaction.
  transactionOptions(client) {
    return { db: { executeSql: (sql, values) => client.query(sql, values) } };
  }

  async sendAfter(name, data, options, after) {
    const boss = await this.getBoss();
    const jobId = await boss.sendAfter(name, data ?? null, options ?? null, after);
    return { jobId, name, after };
  }

  async sendThrottled(name, data, options, seconds, key) {
    const boss = await this.getBoss();
    const jobId = await boss.sendThrottled(name, data ?? null, options ?? null, seconds, key);
    return { jobId, name, throttleSeconds: seconds, throttleKey: key ?? null, deduplicated: jobId === null };
  }

  async sendDebounced(name, data, options, seconds, key) {
    const boss = await this.getBoss();
    const jobId = await boss.sendDebounced(name, data ?? null, options ?? null, seconds, key);
    return { jobId, name, debounceSeconds: seconds, debounceKey: key ?? null, deduplicated: jobId === null };
  }

  async insertJobs(name, jobs) {
    const boss = await this.getBoss();
    const jobIds = await boss.insert(name, jobs);
    return { name, requestedCount: jobs.length, jobIds };
  }

  // Scheduling ---------------------------------------------------------------

  async schedule(name, cron, data, options = {}) {
    const boss = await this.getBoss();
    await boss.schedule(name, cron, data ?? null, options);
    return boss.getSchedule(name, options.key);
  }

  async unschedule(name, key) {
    const boss = await this.getBoss();
    await boss.unschedule(name, key);
    return { unscheduled: true, name, key: key ?? null };
  }

  async getSchedules(name, key) {
    const boss = await this.getBoss();
    return boss.getSchedules(name, key);
  }

  async previewScheduleOccurrences(cron, options = {}) {
    const boss = await this.getBoss();
    const occurrences = boss.previewSchedule(cron, options);
    return { cron, tz: options.tz ?? "UTC", occurrences };
  }

  // Job lifecycle ------------------------------------------------------------

  async fetchJobs(name, options = {}) {
    const boss = await this.getBoss();
    const jobs = await boss.fetch(name, options);
    return { name, count: jobs.length, jobs };
  }

  async getJobById(name, id) {
    const boss = await this.getBoss();
    return boss.getJobById(name, id);
  }

  async findJobs(name, options = {}) {
    const boss = await this.getBoss();
    return boss.findJobs(name, options);
  }

  async cancelJobs(name, ids) {
    const boss = await this.getBoss();
    return boss.cancel(name, ids);
  }

  async resumeJobs(name, ids) {
    const boss = await this.getBoss();
    return boss.resume(name, ids);
  }

  async retryJobs(name, ids) {
    const boss = await this.getBoss();
    return boss.retry(name, ids);
  }

  async deleteJobs(name, ids) {
    const boss = await this.getBoss();
    return boss.deleteJob(name, ids);
  }

  async completeJobs(name, ids, data) {
    const boss = await this.getBoss();
    return boss.complete(name, ids, data ?? null);
  }

  async failJobs(name, ids, data) {
    const boss = await this.getBoss();
    return boss.fail(name, ids, data ?? null);
  }

  // Ops ----------------------------------------------------------------------

  async superviseOnce(name) {
    const boss = await this.getBoss();
    await boss.supervise(name);
    return { supervised: true, name: name ?? null };
  }
}
