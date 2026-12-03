import { createHash, randomUUID } from "node:crypto";
import { Role, TaskState as A2ATaskState } from "@a2a-js/sdk";
import { z } from "zod";
import { assertSafeInferenceUrl, redactAgentConfig, validateAgentConfig } from "./config.js";
import { getAuthenticatedContext, resolveAuthenticatedScope } from "../auth/context.js";
import { normalizeVaultNamespace } from "../config/namespace.js";
import { redactObject, redactText } from "../services/security.js";

const TASK_STATE = Object.freeze({
  submitted: A2ATaskState.TASK_STATE_SUBMITTED,
  working: A2ATaskState.TASK_STATE_WORKING,
  completed: A2ATaskState.TASK_STATE_COMPLETED,
  failed: A2ATaskState.TASK_STATE_FAILED,
  canceled: A2ATaskState.TASK_STATE_CANCELED
});

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function currentMessage(content, role = "agent", { contextId, taskId } = {}) {
  return {
    role: role === "user" ? Role.ROLE_USER : Role.ROLE_AGENT,
    parts: [{ text: String(content ?? "") }],
    messageId: randomUUID(),
    contextId,
    taskId,
    metadata: undefined,
    extensions: [],
    referenceTaskIds: []
  };
}

function composeTask({ id, contextId, state, message, result, error }) {
  const task = {
    id,
    contextId,
    status: { state, timestamp: new Date().toISOString(), message: undefined },
    artifacts: [],
    history: message ? [message] : [],
    metadata: undefined
  };
  if (result !== undefined) task.artifacts = [{ artifactId: randomUUID(), parts: [{ text: String(result) }], extensions: [] }];
  if (error) task.status.message = currentMessage(redactText(error), "agent", { contextId, taskId: id });
  return task;
}

function serializeSafe(value) {
  return JSON.stringify(redactObject(value, false));
}

function taskDispatchId(scope, taskId) {
  const hex = createHash("sha256")
    .update(JSON.stringify(["task-dispatch", scope.tenantId, scope.principalType, scope.principalId, taskId]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export class AgentService {
  constructor({
    configStore,
    vaultService,
    pgBossService,
    queueName,
    registry,
    serverName = "mcp-agent",
    workerEnabled = false,
    maxGoalBytes = 16_000,
    maxTaskRunTimeMs = 120_000,
    onRegistryChanged
  } = {}) {
    this.configStore = configStore;
    this.vaultService = vaultService;
    this.pgBossService = pgBossService;
    this.queueName = queueName;
    this.registry = registry;
    this.serverName = serverName;
    this.onRegistryChanged = onRegistryChanged;
    this.pool = configStore.pool;
    this.namespace = configStore.namespace;
    this.vaultPrefix = normalizeVaultNamespace(serverName);
    this.workerEnabled = workerEnabled;
    this.maxGoalBytes = maxGoalBytes;
    this.maxTaskRunTimeMs = maxTaskRunTimeMs;
  }

  scopeFromAuth(context = getAuthenticatedContext()) {
    const derived = resolveAuthenticatedScope(context, {
      tenantId: this.configStore.defaultScope.tenantId,
      userId: this.configStore.defaultScope.userId,
      accountId: this.configStore.defaultScope.accountId
    });
    return this.configStore.normalizeScope(derived);
  }

  scopeFromA2A(context) {
    return this.configStore.normalizeScope(context?.state?.get("mcp_scope") ?? {});
  }

  async getConfigRow(scope, client = this.pool, lock = false) {
    await this.configStore.initialize();
    const result = await client.query(
      `SELECT revision, enabled, deleted, config, updated_at FROM ${this.namespace.agentConfigTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3${lock ? " FOR SHARE" : ""}`,
      [scope.tenantId, scope.principalType, scope.principalId]
    );
    const row = result.rows[0];
    return row && !row.deleted ? row : null;
  }

  async getConfig(scope) {
    const row = await this.getConfigRow(scope);
    return {
      exists: Boolean(row),
      revision: Number(row?.revision ?? 0),
      enabled: Boolean(row?.enabled),
      config: row ? redactAgentConfig(row.config) : null,
      updatedAt: row?.updated_at ?? null
    };
  }

  async listUserConfigs(tenantId, limit = 50) {
    await this.configStore.initialize();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const result = await this.pool.query(
      `SELECT tenant_id, principal_type, principal_id, revision, enabled, deleted, updated_at
       FROM ${this.namespace.agentConfigTable}
       WHERE tenant_id=$1 AND principal_type='user'
       ORDER BY principal_id
       LIMIT $2`,
      [tenantId, safeLimit]
    );
    return result.rows.map((row) => ({
      ...row,
      userId: row.principal_id
    }));
  }

  async getConfigRevision(scope, revision) {
    await this.configStore.initialize();
    const result = await this.pool.query(
      `SELECT revision, enabled, deleted, config FROM ${this.namespace.agentConfigRevisionsTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND revision=$4`,
      [scope.tenantId, scope.principalType, scope.principalId, revision]
    );
    const row = result.rows[0];
    if (!row || row.deleted) throw httpError(409, `Pinned agent configuration revision ${revision} is unavailable`);
    return { ...row, revision: Number(row.revision), config: validateAgentConfig(row.config) };
  }

  async writeConfig(scope, { enabled, config, expectedRevision, deleted = false, audit = null }) {
    await this.configStore.initialize();
    if (!Number.isInteger(Number(expectedRevision)) || Number(expectedRevision) < 0) {
      throw httpError(400, "expectedRevision must be a non-negative integer");
    }
    const cleanConfig = deleted ? {} : validateAgentConfig(config);
    if (!deleted) {
      if (cleanConfig.timeLimitMs > this.maxTaskRunTimeMs) {
        throw httpError(400, `timeLimitMs must not exceed the server limit of ${this.maxTaskRunTimeMs}`);
      }
      await assertSafeInferenceUrl(cleanConfig.inference.baseUrl);
    }
    const client = await this.pool.connect();
    let revision;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
        this.namespace.postgres,
        `${scope.tenantId}:${scope.principalType}:${scope.principalId}`
      ]);
      const current = await client.query(
        `SELECT revision FROM ${this.namespace.agentConfigTable}
         WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 FOR UPDATE`,
        [scope.tenantId, scope.principalType, scope.principalId]
      );
      const currentRevision = Number(current.rows[0]?.revision ?? 0);
      if (currentRevision !== Number(expectedRevision)) {
        throw httpError(409, `Agent configuration revision conflict; current revision is ${currentRevision}`);
      }
      revision = currentRevision + 1;
      const values = [scope.tenantId, scope.principalType, scope.principalId, revision, enabled, deleted, JSON.stringify(cleanConfig)];
      await client.query(
        `INSERT INTO ${this.namespace.agentConfigTable}
         (tenant_id, principal_type, principal_id, revision, enabled, deleted, config, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,NOW())
         ON CONFLICT (tenant_id, principal_type, principal_id) DO UPDATE SET
           revision=EXCLUDED.revision, enabled=EXCLUDED.enabled, deleted=EXCLUDED.deleted,
           config=EXCLUDED.config, updated_at=NOW()`,
        values
      );
      await client.query(
        `INSERT INTO ${this.namespace.agentConfigRevisionsTable}
         (tenant_id, principal_type, principal_id, revision, enabled, deleted, config)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        values
      );
      await client.query(
        `INSERT INTO ${this.namespace.toolExecutionEventsTable}
         (tenant_id, principal_type, principal_id, tool_name, input, output, status)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,'completed')`,
        [
          scope.tenantId, scope.principalType, scope.principalId,
          deleted ? "agent_config.delete" : "agent_config.write",
          serializeSafe({ expectedRevision: currentRevision, config: redactAgentConfig(cleanConfig), enabled: Boolean(enabled) }),
          JSON.stringify({ revision })
        ]
      );
      if (audit) {
        await this.configStore.insertAudit(client, {
          ...audit,
          target: {
            ...audit.target,
            tenantId: scope.tenantId,
            principalType: scope.principalType,
            principalId: scope.principalId,
            revision
          }
        });
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return { revision, enabled: Boolean(enabled), deleted };
  }

  async testConnection(config) {
    const validated = validateAgentConfig(config);
    if (validated.timeLimitMs > this.maxTaskRunTimeMs) {
      throw httpError(400, `timeLimitMs must not exceed the server limit of ${this.maxTaskRunTimeMs}`);
    }
    const url = await assertSafeInferenceUrl(validated.inference.baseUrl);
    if (!this.vaultService) throw httpError(503, "Vault is unavailable for inference credentials");
    const secret = await this.vaultService.getSecret(`${this.vaultPrefix}/${validated.credentialRef}`);
    const apiKey = typeof secret === "string"
      ? secret
      : secret?.apiKey ?? secret?.token ?? secret?.value;
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      throw httpError(400, "Vault credential reference does not resolve to a non-empty API credential");
    }
    const modelsUrl = new URL(`${url.toString().replace(/\/+$/, "")}/models`);
    let response;
    try {
      response = await fetch(modelsUrl, {
        method: "GET",
        headers: { authorization: `Bearer ${apiKey}` },
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(validated.timeLimitMs, 15000))
      });
    } catch {
      throw httpError(502, "Inference endpoint connection failed; endpoint details and credentials were not returned");
    }
    if (!response.ok) {
      throw httpError(502, `Inference endpoint returned HTTP ${response.status}`);
    }
    return { ok: true, model: validated.inference.model, endpoint: url.origin };
  }

  async addSemanticMemory(scope, content, metadata = {}) {
    await this.configStore.initialize();
    if (typeof content !== "string" || !content.trim() || content.length > 10_000) {
      throw httpError(400, "Memory content must be a non-empty string of at most 10000 characters");
    }
    if (redactText(content) !== content) {
      throw httpError(400, "Memory content resembles a credential and cannot be stored");
    }
    const safeMetadata = redactObject(metadata, false);
    const result = await this.pool.query(
      `INSERT INTO ${this.namespace.semanticMemoriesTable}
       (tenant_id, principal_type, principal_id, content, metadata)
       VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id, created_at`,
      [scope.tenantId, scope.principalType, scope.principalId, content.trim(), JSON.stringify(safeMetadata)]
    );
    return result.rows[0];
  }

  async searchMemory(scope, query, limit = 8) {
    await this.configStore.initialize();
    const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 50);
    const searchText = String(query ?? "").trim();
    const tables = [
      [this.namespace.semanticMemoriesTable, "content"],
      [this.namespace.episodicMemoriesTable, "content"],
      [this.namespace.proceduralMemoriesTable, "composition::text"]
    ];
    const matches = [];
    for (const [table, contentColumn] of tables) {
      const result = await this.pool.query(
        `SELECT id, ${contentColumn} AS content, created_at,
          CASE WHEN $4 = '' THEN 0
          ELSE ts_rank(to_tsvector('simple', ${contentColumn}), plainto_tsquery('simple', $4)) END AS score
         FROM ${table}
         WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3
           AND ($4 = '' OR to_tsvector('simple', ${contentColumn}) @@ plainto_tsquery('simple', $4)
             OR ${contentColumn} ILIKE '%' || $4 || '%')
         ORDER BY score DESC, created_at DESC LIMIT $5`,
        [scope.tenantId, scope.principalType, scope.principalId, searchText, safeLimit]
      );
      matches.push(...result.rows.map((row) => ({ ...row, kind: table })));
    }
    return matches.sort((a, b) => Number(b.score) - Number(a.score) || new Date(b.created_at) - new Date(a.created_at)).slice(0, safeLimit);
  }

  validateGoal(goal) {
    if (typeof goal !== "string" || !goal.trim() || Buffer.byteLength(goal, "utf8") > this.maxGoalBytes) {
      throw httpError(400, `goal must be a non-empty string no larger than ${this.maxGoalBytes} bytes`);
    }
    if (redactText(goal) !== goal) {
      throw httpError(400, "Goal appears to contain secret material and cannot be persisted");
    }
    return goal.trim();
  }

  async transaction(operation) {
    await this.configStore.initialize();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async assertQueueDatabase() {
    const boss = await this.pgBossService?.getBoss?.();
    if (typeof boss?.getDb !== "function") return; // injectable test adapters
    const sql = "SELECT current_database() AS database, inet_server_addr()::text AS host, inet_server_port() AS port";
    const [app, jobs] = await Promise.all([
      this.pool.query(sql), boss.getDb().executeSql(sql)
    ]);
    const same = ["database", "host", "port"].every((key) => app.rows[0]?.[key] === jobs.rows[0]?.[key]);
    if (!app.rows[0] || !jobs.rows[0] || !same) {
      throw httpError(503, "Agent dispatch requires pg-boss and application configuration in the same Postgres database");
    }
  }

  async enqueueTask(client, scope, row, { retryLimit = 3, retryDelay = 5, dispatchId = taskDispatchId(scope, row.task_id) } = {}) {
    if (row.job_id) return row.job_id;
    const options = this.pgBossService.transactionOptions?.(client) ??
      { db: { executeSql: (sql, values) => client.query(sql, values) } };
    const sent = await this.pgBossService.send(this.queueName, {
      taskId: row.task_id,
      scope: { tenantId: scope.tenantId, principalType: scope.principalType, principalId: scope.principalId }
    }, { ...options, id: dispatchId, retryLimit, retryDelay });
    let jobId = sent?.jobId;
    if (!jobId) {
      // A prior process may have sent the stable job id before recording it.
      // Never infer success from a null send: confirm the actual queue row.
      const existing = await client.query(
        `SELECT id, data FROM ${this.namespace.pgBossSchema}.job WHERE name=$1 AND id=$2`,
        [this.queueName, dispatchId]
      );
      const job = existing.rows[0];
      if (job?.data?.taskId === row.task_id &&
        ["tenantId", "principalType", "principalId"].every((key) => job.data.scope?.[key] === scope[key])) {
        jobId = job.id;
      }
    }
    if (!jobId) throw httpError(503, "Durable agent queue did not confirm job submission");
    await client.query(
      `UPDATE ${this.namespace.agentTasksTable} SET job_id=$5, updated_at=NOW()
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4`,
      [scope.tenantId, scope.principalType, scope.principalId, row.task_id, jobId]
    );
    return jobId;
  }

  async recoverDispatches() {
    // Repair only legacy queue-submission orphans, not legitimate execution
    // failures. New submissions cannot create these because send is atomic.
    const rows = await this.pool.query(
      `SELECT tenant_id, principal_type, principal_id, task_id FROM ${this.namespace.agentTasksTable}
       WHERE job_id IS NULL AND (status='submitted' OR
         (status='failed' AND error='Durable agent queue submission failed')) LIMIT 100`
    );
    for (const row of rows.rows) {
      const scope = this.configStore.normalizeScope({
        tenantId: row.tenant_id, principalType: row.principal_type, principalId: row.principal_id
      });
      await this.transaction(async (tx) => {
        const claimed = await tx.query(
          `SELECT task_id, task, job_id, status, error FROM ${this.namespace.agentTasksTable}
           WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4
             AND job_id IS NULL AND (status='submitted' OR
               (status='failed' AND error='Durable agent queue submission failed')) FOR UPDATE`,
          [scope.tenantId, scope.principalType, scope.principalId, row.task_id]
        );
        if (claimed.rows[0] && !claimed.rows[0].job_id) {
          await this.enqueueTask(tx, scope, claimed.rows[0]);
          await tx.query(
            `UPDATE ${this.namespace.agentTasksTable} SET status='submitted', error=NULL,
             task=jsonb_set(task,'{status}', $5::jsonb), updated_at=NOW()
             WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4`,
            [scope.tenantId, scope.principalType, scope.principalId, row.task_id,
              JSON.stringify({ state: TASK_STATE.submitted, timestamp: new Date().toISOString() })]
          );
        }
      });
    }
  }

  async submitGoal(scope, goal, {
    taskId = randomUUID(), contextId = randomUUID(), idempotencyKey = null,
    scopes = getAuthenticatedContext()?.metadata?.scopes ?? [],
    authMethod = getAuthenticatedContext()?.metadata?.authMethod ?? null, client,
    scheduleId = null, grantId = null, capabilities = null, retryPolicy
  } = {}) {
    goal = this.validateGoal(goal);
    if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200)) {
      throw httpError(400, "idempotencyKey must be a non-empty string of at most 200 characters");
    }
    if (!this.workerEnabled || !this.pgBossService) throw httpError(503, "Durable agent worker is unavailable");
    if (!client) await this.assertQueueDatabase();
    const insert = async (tx) => {
      // Serialize idempotency races, including recovery of a legacy orphan.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
        this.namespace.postgres, JSON.stringify([scope.tenantId, scope.principalType, scope.principalId, idempotencyKey ?? taskId])
      ]);
      if (idempotencyKey) {
        const previous = await tx.query(
          `SELECT task_id, task, job_id, status, error FROM ${this.namespace.agentTasksTable}
         WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND idempotency_key=$4`,
          [scope.tenantId, scope.principalType, scope.principalId, idempotencyKey]
        );
        if (previous.rows[0]) {
          const missingJob = !previous.rows[0].job_id;
          await this.enqueueTask(tx, scope, previous.rows[0], retryPolicy);
          if (missingJob && previous.rows[0].status === "failed" &&
            previous.rows[0].error === "Durable agent queue submission failed") {
            const recovered = { ...previous.rows[0].task,
              status: { state: TASK_STATE.submitted, timestamp: new Date().toISOString() } };
            await tx.query(
              `UPDATE ${this.namespace.agentTasksTable} SET status='submitted', task=$5::jsonb, error=NULL, updated_at=NOW()
               WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4`,
              [scope.tenantId, scope.principalType, scope.principalId, previous.rows[0].task_id, JSON.stringify(recovered)]
            );
            return recovered;
          }
          return previous.rows[0].task;
        }
      }
      const sameTaskId = await tx.query(
        `SELECT task FROM ${this.namespace.agentTasksTable}
         WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4`,
        [scope.tenantId, scope.principalType, scope.principalId, taskId]
      );
      if (sameTaskId.rows[0]) throw httpError(409, "Task ID already exists; use the task status or resume operation");
      const current = await this.getConfigRow(scope, tx, true);
      if (!current || !current.enabled) throw httpError(503, "Agent execution is unavailable: configuration is missing or disabled");
      validateAgentConfig(current.config);
      const revision = Number(current.revision);
      const userMessage = currentMessage(goal, "user", { contextId, taskId });
      const task = composeTask({ id: taskId, contextId, state: TASK_STATE.submitted, message: userMessage });
      const result = await tx.query(
        `INSERT INTO ${this.namespace.agentTasksTable}
         (tenant_id, principal_type, principal_id, task_id, context_id, goal, status,
          config_revision, idempotency_key, auth_scopes, task, schedule_id, schedule_grant_id, schedule_capabilities, auth_method)
         VALUES ($1,$2,$3,$4,$5,$6,'submitted',$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13::jsonb,$14)
         ON CONFLICT (tenant_id, principal_type, principal_id, idempotency_key) DO NOTHING
         RETURNING task_id, task, job_id`,
        [scope.tenantId, scope.principalType, scope.principalId, taskId, contextId, goal, revision, idempotencyKey, JSON.stringify(scopes), JSON.stringify(task),
          scheduleId, grantId, capabilities === null ? null : JSON.stringify(capabilities), authMethod]
      );
      const inserted = result.rows[0];
      if (!inserted) throw httpError(500, "Task insertion did not return a task");
      await this.enqueueTask(tx, scope, inserted, retryPolicy);
      return task;
    };
    return client ? insert(client) : this.transaction(insert);
  }

  async updateTask(scope, taskId, { state, result, error, statusName } = {}) {
    await this.configStore.initialize();
    const resultValue = result === undefined ? undefined : redactObject(result, false);
    const safeError = error ? redactText(error) : null;
    const row = await this.pool.query(
      `SELECT task FROM ${this.namespace.agentTasksTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4`,
      [scope.tenantId, scope.principalType, scope.principalId, taskId]
    );
    if (!row.rows[0]) return null;
    const current = row.rows[0].task;
    const task = {
      ...current,
      status: { state, timestamp: new Date().toISOString() },
      ...(resultValue !== undefined ? { artifacts: [{ artifactId: randomUUID(), parts: [{ text: typeof resultValue === "string" ? resultValue : JSON.stringify(resultValue) }] }] } : {}),
      ...(safeError ? { status: { state, timestamp: new Date().toISOString(), message: currentMessage(safeError, "agent", { contextId: current.contextId, taskId }) } } : {})
    };
    const status = statusName ?? Object.keys(TASK_STATE).find((key) => TASK_STATE[key] === state) ?? "working";
    await this.pool.query(
      `UPDATE ${this.namespace.agentTasksTable} SET status=$5, task=$6::jsonb, result=$7::jsonb,
        error=$8, updated_at=NOW()
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4 AND status <> 'canceled'`,
      [
        scope.tenantId, scope.principalType, scope.principalId, taskId, status, JSON.stringify(task),
        resultValue === undefined ? null : JSON.stringify(resultValue), safeError
      ]
    );
    return task;
  }

  async getTask(scope, taskId) {
    await this.configStore.initialize();
    const result = await this.pool.query(
      `      SELECT task_id, context_id, status, config_revision, task, result, error, created_at, updated_at, job_id, goal, auth_scopes,
        schedule_id, schedule_grant_id, schedule_capabilities, auth_method
       FROM ${this.namespace.agentTasksTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4`,
      [scope.tenantId, scope.principalType, scope.principalId, taskId]
    );
    return result.rows[0] ?? null;
  }

  async cancelTask(scope, taskId) {
    const row = await this.getTask(scope, taskId);
    if (!row) throw httpError(404, "Agent task was not found");
    if (["completed", "failed", "canceled"].includes(row.status)) return row.task;
    const task = {
      ...row.task,
      status: { state: TASK_STATE.canceled, timestamp: new Date().toISOString() }
    };
    const canceled = await this.pool.query(
      `UPDATE ${this.namespace.agentTasksTable}
       SET status='canceled', task=$5::jsonb, updated_at=NOW()
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4
         AND status IN ('submitted','working')
       RETURNING task`,
      [scope.tenantId, scope.principalType, scope.principalId, taskId, JSON.stringify(task)]
    );
    if (!canceled.rowCount) {
      const current = await this.getTask(scope, taskId);
      return current?.task ?? null;
    }
    if (row.job_id && this.pgBossService) {
      await this.pgBossService.cancelJobs(this.queueName, [row.job_id]).catch(() => undefined);
    }
    return canceled.rows[0].task;
  }

  async resumeTask(scope, taskId, scopes = getAuthenticatedContext()?.metadata?.scopes ?? []) {
    const task = await this.getTask(scope, taskId);
    if (!task) throw httpError(404, "Agent task was not found");
    if (task.schedule_id) {
      throw httpError(409, "Scheduled task retries require admin-authorized agent_schedule_run_now; task resume cannot reuse a schedule grant");
    }
    if (task.status !== "failed") throw httpError(409, "Only failed agent tasks can be resumed");
    if (!this.workerEnabled || !this.pgBossService) throw httpError(503, "Durable agent worker is unavailable");
    await this.assertQueueDatabase();
    const pinned = await this.getConfigRevision(scope, task.config_revision);
    if (!pinned.enabled) throw httpError(503, "Pinned agent configuration revision was disabled");
    const reset = composeTask({
      id: task.task_id,
      contextId: task.context_id,
      state: TASK_STATE.submitted,
      message: currentMessage(task.goal, "user", { contextId: task.context_id, taskId: task.task_id })
    });
    return this.transaction(async (tx) => {
      const claimed = await tx.query(
        `UPDATE ${this.namespace.agentTasksTable}
         SET status='submitted', task=$5::jsonb, auth_scopes=$6::jsonb, error=NULL,
           auth_method=$7, resume_count=resume_count+1, job_id=NULL, updated_at=NOW()
         WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4 AND status='failed'
         RETURNING resume_count`,
        [scope.tenantId, scope.principalType, scope.principalId, taskId, JSON.stringify(reset), JSON.stringify(scopes),
          getAuthenticatedContext()?.metadata?.authMethod ?? null]
      );
      if (!claimed.rowCount) throw httpError(409, "Task status changed; only failed tasks can be resumed");
      await this.enqueueTask(tx, scope, { task_id: task.task_id }, { dispatchId: randomUUID() });
      return { task: reset, configRevision: pinned.revision };
    });
  }

  async recordToolEvent(scope, taskId, toolName, input, output, error) {
    await this.configStore.initialize();
    await this.pool.query(
      `INSERT INTO ${this.namespace.toolExecutionEventsTable}
       (tenant_id, principal_type, principal_id, task_id, tool_name, input, output, status, error)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9)`,
      [
        scope.tenantId, scope.principalType, scope.principalId, taskId, toolName,
        serializeSafe(input), output === undefined ? null : serializeSafe(output),
        error ? "failed" : "completed", error ? redactText(error).slice(0, 1000) : null
      ]
    );
  }

  async registerComposition(scope, taskId, trace) {
    if (!trace.length) return null;
    await this.configStore.initialize();
    const toolSequence = trace.map((item) => item.toolName);
    const uniqueTools = [...new Set(toolSequence)];
    if (!uniqueTools.every((name) => this.registry?.tools.has(name))) return null;
    const digest = createHash("sha256")
      .update(`${scope.tenantId}:${scope.principalType}:${scope.principalId}|${toolSequence.join("|")}`)
      .digest("hex").slice(0, 10);
    const toolName = `agent_flow_${digest}`;
    const steps = toolSequence.map((name, index) => {
      const registration = this.registry.tools.get(name);
      let inputSchema = { type: "object" };
      try {
        inputSchema = z.toJSONSchema(registration.schema);
      } catch {
        // Preserve executable tool references even when a custom Zod schema
        // contains constructs without a JSON Schema representation.
      }
      return { tool: name, inputKey: `step${index + 1}`, inputSchema };
    });
    const definition = {
      description: `Reusable declarative composition from successful task ${taskId}`,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(steps.map((step) => [step.inputKey, step.inputSchema])),
        required: steps.map((step) => step.inputKey),
        additionalProperties: false
      },
      steps
    };
    const client = await this.pool.connect();
    let version = 1;
    try {
      await client.query("BEGIN");
      const current = await client.query(
        `SELECT version, definition, outcome_metrics FROM ${this.namespace.toolsRegistrationTable}
         WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND tool_name=$4 FOR UPDATE`,
        [scope.tenantId, scope.principalType, scope.principalId, toolName]
      );
      const old = current.rows[0];
      version = Number(old?.version ?? 0) + 1;
      const metrics = {
        successfulRuns: Number(old?.outcome_metrics?.successfulRuns ?? 0) + 1,
        failedRuns: Number(old?.outcome_metrics?.failedRuns ?? 0)
      };
      const provenance = { source: "agent-success", taskId, tools: uniqueTools, generatedAt: new Date().toISOString() };
      await client.query(
        `INSERT INTO ${this.namespace.toolsRegistrationTable}
         (tenant_id, principal_type, principal_id, tool_name, version, definition, provenance, outcome_metrics, active)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,TRUE)
         ON CONFLICT (tenant_id, principal_type, principal_id, tool_name) DO UPDATE SET
          version=EXCLUDED.version, definition=EXCLUDED.definition, provenance=EXCLUDED.provenance,
          outcome_metrics=EXCLUDED.outcome_metrics, active=TRUE, updated_at=NOW()`,
        [scope.tenantId, scope.principalType, scope.principalId, toolName, version, JSON.stringify(definition), JSON.stringify(provenance), JSON.stringify(metrics)]
      );
      await client.query(
        `INSERT INTO ${this.namespace.proceduralMemoriesTable}
         (tenant_id, principal_type, principal_id, tool_name, version, composition, provenance, outcome_metrics)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb)`,
        [scope.tenantId, scope.principalType, scope.principalId, toolName, version, JSON.stringify(definition), JSON.stringify(provenance), JSON.stringify(metrics)]
      );
      await client.query(
        `INSERT INTO ${this.namespace.toolMemoriesTable}
         (tenant_id, principal_type, principal_id, tool_name, input_summary, outcome_summary, successful)
         VALUES ($1,$2,$3,$4,$5,$6,TRUE)`,
        [scope.tenantId, scope.principalType, scope.principalId, toolName, `tools:${uniqueTools.join(",")}`, `task:${taskId}`]
      );
      await client.query(
        `INSERT INTO ${this.namespace.episodicMemoriesTable}
         (tenant_id, principal_type, principal_id, content, metadata)
         VALUES ($1,$2,$3,$4,$5::jsonb)`,
        [scope.tenantId, scope.principalType, scope.principalId, `Successful execution of declarative tool composition ${toolName}`, JSON.stringify({ taskId, tools: uniqueTools, version })]
      );
      await client.query(`SELECT pg_notify($1, $2)`, [
        `${this.namespace.postgres}_tools_changed`,
        JSON.stringify({ tenantId: scope.tenantId, principalType: scope.principalType, principalId: scope.principalId, toolName })
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    try {
      this.onRegistryChanged?.({ scope, toolName, definition, version });
    } catch {
      // Persistence of the learned capability is authoritative; a connected
      // client's optional tool-list notification must not fail the task.
    }
    return { toolName, version, definition };
  }

  async listCompositions(scope) {
    await this.configStore.initialize();
    const result = await this.pool.query(
      `SELECT tool_name, version, definition, provenance, outcome_metrics, updated_at
       FROM ${this.namespace.toolsRegistrationTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND active=TRUE
       ORDER BY updated_at DESC`,
      [scope.tenantId, scope.principalType, scope.principalId]
    );
    return result.rows;
  }

  async runComposition(scope, name, argumentsByStep) {
    const compositions = await this.listCompositions(scope);
    const registration = compositions.find((item) => item.tool_name === name);
    if (!registration) throw httpError(404, "Registered composition was not found");
    const current = await this.getConfigRow(scope);
    if (!current?.enabled) throw httpError(503, "Agent execution is disabled");
    const config = validateAgentConfig(current.config);
    const permitted = new Set(config.permittedCapabilities);
    const output = [];
    for (const step of registration.definition.steps) {
      if (!permitted.has(step.tool)) throw httpError(403, `Composition capability ${step.tool} is not permitted`);
      const input = argumentsByStep?.[step.inputKey];
      if (!input || typeof input !== "object" || Array.isArray(input)) throw httpError(400, `Missing object input ${step.inputKey}`);
      output.push(await this.registry.invoke(step.tool, input));
    }
    return { name, version: Number(registration.version), output: redactObject(output, false) };
  }

  createTaskStore() {
    const service = this;
    return {
      async save(task, context) {
        const scope = service.scopeFromA2A(context);
        const existing = await service.getTask(scope, task.id);
        if (!existing) return;
        const state = Number(task.status?.state);
        const status = Object.entries(TASK_STATE).find(([, value]) => value === state)?.[0] ?? existing.status;
        await service.pool.query(
          `UPDATE ${service.namespace.agentTasksTable} SET task=$5::jsonb, status=$6, updated_at=NOW()
           WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND task_id=$4`,
          [scope.tenantId, scope.principalType, scope.principalId, task.id, JSON.stringify(task), status]
        );
      },
      async load(taskId, context) {
        const row = await service.getTask(service.scopeFromA2A(context), taskId);
        return row?.task;
      },
      async list(params, context) {
        const scope = service.scopeFromA2A(context);
        const limit = Math.min(Math.max(Number(params.pageSize) || 20, 1), 100);
        const result = await service.pool.query(
          `SELECT task FROM ${service.namespace.agentTasksTable}
           WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3
           ORDER BY updated_at DESC LIMIT $4`,
          [scope.tenantId, scope.principalType, scope.principalId, limit]
        );
        return { tasks: result.rows.map((row) => row.task), nextPageToken: "" };
      }
    };
  }
}

export { TASK_STATE };
