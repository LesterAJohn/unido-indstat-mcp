#!/usr/bin/env bash
set -euo pipefail

MCP_SERVER_NAME="${MCP_SERVER_NAME:-unido-indstat-mcp}"
PG_NAMESPACE="$(printf '%s' "$MCP_SERVER_NAME" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9][^a-z0-9]*/_/g; s/^_*//; s/_*$//')"
case "$PG_NAMESPACE" in
  [a-z]*) ;;
  *) PG_NAMESPACE="mcp_${PG_NAMESPACE}" ;;
esac
TABLE_NAME="${PG_NAMESPACE}_config"

case "$MCP_SERVER_NAME" in
  ""|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._-]*)
    echo "Invalid MCP_SERVER_NAME: $MCP_SERVER_NAME" >&2
    exit 1
    ;;
esac

case "$TABLE_NAME" in
  ""|*[!a-z0-9_]*|[0-9]*)
    echo "Invalid derived table name: $TABLE_NAME" >&2
    exit 1
    ;;
esac

LONGEST_INDEX="${PG_NAMESPACE}_semantic_memories_scope_idx"
if [ "${#TABLE_NAME}" -gt 63 ] || [ "${#LONGEST_INDEX}" -gt 63 ]; then
  echo "A derived Postgres identifier exceeds the 63-character identifier limit" >&2
  exit 1
fi

psql -v ON_ERROR_STOP=1 <<SQL
CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
  user_id TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  principal_type TEXT NOT NULL DEFAULT 'user',
  principal_id TEXT NOT NULL DEFAULT 'default',
  key TEXT NOT NULL,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, principal_type, principal_id, key)
);

ALTER TABLE ${TABLE_NAME}
  ADD COLUMN IF NOT EXISTS tenant_id TEXT;

ALTER TABLE ${TABLE_NAME}
  ADD COLUMN IF NOT EXISTS principal_type TEXT;

ALTER TABLE ${TABLE_NAME}
  ADD COLUMN IF NOT EXISTS principal_id TEXT;

ALTER TABLE ${TABLE_NAME}
  ADD COLUMN IF NOT EXISTS user_id TEXT;

UPDATE ${TABLE_NAME}
SET tenant_id = COALESCE(NULLIF(trim(tenant_id), ''), 'default')
WHERE tenant_id IS NULL OR trim(tenant_id) = '';

UPDATE ${TABLE_NAME}
SET principal_type = COALESCE(NULLIF(trim(principal_type), ''), 'user')
WHERE principal_type IS NULL OR trim(principal_type) = '';

UPDATE ${TABLE_NAME}
SET principal_id = COALESCE(NULLIF(trim(principal_id), ''), NULLIF(trim(user_id), ''), 'default')
WHERE principal_id IS NULL OR trim(principal_id) = '';

UPDATE ${TABLE_NAME}
SET user_id = COALESCE(NULLIF(trim(user_id), ''), principal_id)
WHERE user_id IS NULL OR trim(user_id) = '';

ALTER TABLE ${TABLE_NAME}
  ALTER COLUMN tenant_id SET DEFAULT 'default';

ALTER TABLE ${TABLE_NAME}
  ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE ${TABLE_NAME}
  ALTER COLUMN principal_type SET DEFAULT 'user';

ALTER TABLE ${TABLE_NAME}
  ALTER COLUMN principal_type SET NOT NULL;

ALTER TABLE ${TABLE_NAME}
  ALTER COLUMN principal_id SET DEFAULT 'default';

ALTER TABLE ${TABLE_NAME}
  ALTER COLUMN principal_id SET NOT NULL;

ALTER TABLE ${TABLE_NAME}
  DROP CONSTRAINT IF EXISTS ${TABLE_NAME}_pkey;

ALTER TABLE ${TABLE_NAME}
  ADD CONSTRAINT ${TABLE_NAME}_pkey PRIMARY KEY (tenant_id, principal_type, principal_id, key);

CREATE INDEX IF NOT EXISTS ${TABLE_NAME}_key_idx ON ${TABLE_NAME} (key);

INSERT INTO ${TABLE_NAME} (user_id, key, value)
VALUES
  ('default', 'sample.feature', '{"enabled": true, "rollout": 25}'),
  ('default', 'app.defaults', '{"version": 1, "parameters": {}}'),
  ('default', 'token.rotation.intervalMs', '86400000'),
  ('default', 'vault.agent.auth.mode', '"file"'),
  ('default', 'vault.agent.tokenFilePath', '"/tmp/vault-agent-token"'),
  ('default', 'vault.agent.listener.addr', '"http://127.0.0.1:8100"')
ON CONFLICT (tenant_id, principal_type, principal_id, key) DO NOTHING;
SQL
