export async function migrateSchedules(client, n) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${n.agentScheduleGrantsTable} (
      grant_id UUID PRIMARY KEY,
      tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
      capabilities JSONB NOT NULL, scopes JSONB NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS ${n.agentSchedulesTable} (
      schedule_id UUID PRIMARY KEY,
      tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
      revision BIGINT NOT NULL CHECK (revision > 0),
      grant_id UUID NOT NULL REFERENCES ${n.agentScheduleGrantsTable}(grant_id),
      goal TEXT NOT NULL, timing JSONB NOT NULL, retry_policy JSONB NOT NULL,
      enabled BOOLEAN NOT NULL, deleted BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS ${n.agentScheduleRunsTable} (
      occurrence_id UUID PRIMARY KEY, schedule_id UUID NOT NULL,
      tenant_id TEXT NOT NULL, principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
      revision BIGINT NOT NULL, task_id TEXT, status TEXT NOT NULL,
      reason TEXT, triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (task_id), CHECK (status IN ('submitted','skipped'))
    );
    ALTER TABLE ${n.agentTasksTable} ADD COLUMN IF NOT EXISTS schedule_id UUID;
    ALTER TABLE ${n.agentTasksTable} ADD COLUMN IF NOT EXISTS schedule_grant_id UUID;
    ALTER TABLE ${n.agentTasksTable} ADD COLUMN IF NOT EXISTS schedule_capabilities JSONB;
    CREATE INDEX IF NOT EXISTS ${n.postgres}_schedule_owner_idx
      ON ${n.agentSchedulesTable}(tenant_id, principal_type, principal_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS ${n.postgres}_schedule_runs_idx
      ON ${n.agentScheduleRunsTable}(schedule_id, triggered_at DESC);
    CREATE INDEX IF NOT EXISTS ${n.postgres}_schedule_active_idx
      ON ${n.agentTasksTable}(schedule_id) WHERE status IN ('submitted','working');
    INSERT INTO ${n.migrationsTable}(version) VALUES (3) ON CONFLICT DO NOTHING
  `);
}
