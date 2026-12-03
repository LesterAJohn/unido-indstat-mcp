// Only this adapter knows the schedule SQL. Service tests can use an in-memory
// adapter; production always uses the namespaced Postgres tables.
export class ScheduleStore {
  constructor(agentService) {
    this.agent = agentService;
    this.pool = agentService.pool;
    this.n = agentService.namespace;
  }

  transaction(operation) { return this.agent.transaction(operation); }
  owner(scope) { return [scope.tenantId, scope.principalType, scope.principalId]; }

  async get(scope, id, tx = this.pool, lock = false) {
    const result = await tx.query(
      `SELECT * FROM ${this.n.agentSchedulesTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND schedule_id=$4${lock ? " FOR UPDATE" : ""}`,
      [...this.owner(scope), id]
    );
    return result.rows[0] ?? null;
  }

  async list(scope, limit = 50) {
    await this.agent.configStore.initialize();
    return (await this.pool.query(
      `SELECT * FROM ${this.n.agentSchedulesTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND NOT deleted
       ORDER BY created_at DESC, schedule_id LIMIT $4`, [...this.owner(scope), limit]
    )).rows;
  }

  async save(scope, row, tx) {
    return (await tx.query(
      `INSERT INTO ${this.n.agentSchedulesTable}
       (tenant_id,principal_type,principal_id,schedule_id,revision,grant_id,goal,timing,retry_policy,enabled,deleted)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11)
       ON CONFLICT (schedule_id) DO UPDATE SET revision=EXCLUDED.revision, grant_id=EXCLUDED.grant_id,
         goal=EXCLUDED.goal, timing=EXCLUDED.timing, retry_policy=EXCLUDED.retry_policy,
         enabled=EXCLUDED.enabled, deleted=EXCLUDED.deleted, updated_at=NOW()
       RETURNING *`,
      [...this.owner(scope), row.schedule_id, row.revision, row.grant_id, row.goal,
        JSON.stringify(row.timing), JSON.stringify(row.retry_policy), row.enabled, row.deleted ?? false]
    )).rows[0];
  }

  async grant(scope, id, tx = this.pool, lock = false) {
    return (await tx.query(
      `SELECT * FROM ${this.n.agentScheduleGrantsTable}
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND grant_id=$4${lock ? " FOR SHARE" : ""}`,
      [...this.owner(scope), id]
    )).rows[0] ?? null;
  }

  async createGrant(scope, { grantId, capabilities, scopes }, tx) {
    return (await tx.query(
      `INSERT INTO ${this.n.agentScheduleGrantsTable}
       (tenant_id,principal_type,principal_id,grant_id,capabilities,scopes)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb) RETURNING *`,
      [...this.owner(scope), grantId, JSON.stringify(capabilities), JSON.stringify(scopes)]
    )).rows[0];
  }

  async revokeGrant(scope, id, tx) {
    return (await tx.query(
      `UPDATE ${this.n.agentScheduleGrantsTable} SET active=FALSE, revoked_at=COALESCE(revoked_at,NOW())
       WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND grant_id=$4 RETURNING *`,
      [...this.owner(scope), id]
    )).rows[0] ?? null;
  }

  async run(id, tx) {
    return (await tx.query(
      `SELECT * FROM ${this.n.agentScheduleRunsTable} WHERE occurrence_id=$1`, [id]
    )).rows[0] ?? null;
  }

  async record(scope, row, tx) {
    return (await tx.query(
      `INSERT INTO ${this.n.agentScheduleRunsTable}
       (tenant_id,principal_type,principal_id,occurrence_id,schedule_id,revision,task_id,status,reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [...this.owner(scope), row.occurrence_id, row.schedule_id, row.revision, row.task_id ?? null, row.status, row.reason ?? null]
    )).rows[0];
  }

  async overlap(id, tx) {
    return (await tx.query(
      `SELECT task_id FROM ${this.n.agentTasksTable}
       WHERE schedule_id=$1 AND status IN ('submitted','working') LIMIT 1`, [id]
    )).rows.length > 0;
  }

  async history(scope, id, limit) {
    await this.agent.configStore.initialize();
    return (await this.pool.query(
      `SELECT r.*, t.status AS task_status, t.error AS task_error
       FROM ${this.n.agentScheduleRunsTable} r
       LEFT JOIN ${this.n.agentTasksTable} t ON t.task_id=r.task_id
         AND t.tenant_id=r.tenant_id AND t.principal_type=r.principal_type AND t.principal_id=r.principal_id
       WHERE r.tenant_id=$1 AND r.principal_type=$2 AND r.principal_id=$3 AND r.schedule_id=$4
       ORDER BY r.triggered_at DESC, r.occurrence_id LIMIT $5`, [...this.owner(scope), id, limit]
    )).rows;
  }

  async all() {
    await this.agent.configStore.initialize();
    return (await this.pool.query(`SELECT * FROM ${this.n.agentSchedulesTable}`)).rows;
  }

  async prune(days) {
    await this.pool.query(
      `DELETE FROM ${this.n.agentScheduleRunsTable} r WHERE triggered_at < NOW() - $1 * INTERVAL '1 day'
       AND NOT EXISTS (SELECT 1 FROM ${this.n.agentTasksTable} t
         WHERE t.task_id=r.task_id AND t.status IN ('submitted','working'))
       AND NOT EXISTS (SELECT 1 FROM ${this.n.pgBossSchema}.job j
         WHERE j.id=r.occurrence_id)`, [days]
    );
  }
}
