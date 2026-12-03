# Service Onboarding Playbook

Use this checklist when adapting the skeleton for a new service.

## 1. Service Contract

- Confirm multi-user support is required.
- Define required operations (read-only and mutating).
- Define auth method and required environment variables.
- Identify sensitive fields for redaction.
- Define transport expectations (stdio, http, or both).
- Define whether user-scoped configuration is required.
- Define whether Vault token lifecycle operations are required (lookup/renew/create/revoke/revoke-self).
- Define whether Vault Agent token sink access is required by the application.
- Define whether the LangGraph agent is needed; separate inference protocol/endpoint, Vault credential reference, permitted MCP capabilities, execution limits, memory policy, and A2A requirements.

## 2. Configuration

- Add env parsing and validation in `src/config/env.js`.
- Add defaults only for local development-safe values.
- Keep production-sensitive values required.
- Persist secrets in Vault and configuration in Postgres.
- For config persistence, preserve multi-user scope with default user fallback.
- Use `MCP_SERVER_NAME` as the single namespace source for Postgres tables/schemas and Vault paths; use `APP_NAME` only for documented legacy data migration. Preserve legacy rows/source secrets during copy and reject Postgres normalization collisions.
- Store agent config revisions, tasks, tool registrations/events, and each memory class in namespaced Postgres tables. Keep inference credentials in Vault under `<MCP_SERVER_NAME>/<credentialRef>`, never in Postgres.
- When using the agent, keep LangGraph checkpoints in its derived schema and pg-boss state in a separate derived schema; run a dedicated worker with `MCP_AGENT_WORKER_ENABLED=true`.
- For agent schedules, keep schedule/grant/run rows owner-scoped in the derived Postgres tables (migration v3); require independently revocable admin-managed capability grants, never persisted bearer tokens. Use only strict five-field cron/tz/`missed=skip` or future one-shot timing.
- When rotation policies are needed, define a default rotation time and per-user override strategy.

## 3. Service Adapter

- Add a service adapter in `src/services`.
- Encapsulate API/client behavior and retries in the adapter.
- Expose a `healthcheck` method when applicable.

## 4. MCP Tool Registration

- Register tools in `src/mcp/server.js`.
- Route read-only operations without admin key.
- Protect mutating operations with `authorizationKey` checks.
- Keep tool responses JSON-serializable and redactable.
- If requested, expose Vault token lifecycle tools using node-vault methods with strict auth guardrails.
- If requested, expose a read tool for Vault Agent token sink material needed by the application.
- If requested, expose bearer-token seeding as a guarded MCP tool and keep the Vault token index shape compatible with the verifier.
- If requested, expose OAuth token seeding as a guarded MCP tool and keep the Vault token index shape compatible with the verifier.
- Keep `agent_schedule_*` tools discoverable without an enabled agent. Gate schedule mutations, manual runs and previews with the configured admin key; read/history tools filter authenticated owner.

## 5. Runtime Wiring

- Wire adapter construction in `src/index.js`.
- Pass adapter into `createMcpServer` dependencies.
- If HTTP is touched, update `src/http/index.js` and keep auth/limits intact.

## 6. Tests

- Add integration tests under `tests`.
- Cover auth gates for mutating tools.
- Cover redaction behavior for sensitive fields.
- Cover unhappy paths and error responses.
- If HTTP transport is touched, add/maintain transport-level auth behavior tests.
- If adding agent/A2A support, test missing/disabled config, optimistic revisions, scope ownership, tool permissions and schemas, checkpoint/retry/idempotency behavior, A2A card/JSON-RPC/auth/task lifecycle, and composition registration. Use opt-in database integration tests when Postgres is unavailable.
- For scheduling, test fresh tasks per repeat, one-shot/occurrence identity, atomic enqueue/crash recovery, revocation, stale/config-disabled/overlap skips, strict context rejection, actual pg-boss timezone preview and registration-before-consumption. Do not report skipped database tests as live verification.
- If Vault token model is touched, preserve default-user fallback tests.
- If Vault Agent runtime resolution is touched, add/maintain listener mode, both mode, and env fallback tests.

## 7. Operations

- Update README tool catalog and environment variable docs.
- If infra changes are required, update compose files and migration assets.
- Preserve Vault Raft persistence in both local and production compose definitions when Vault settings are touched.
- Preserve startup init flow that resolves managed key material before Vault starts (`vault-unseal-key-init`).
- Keep `VAULT_UNSEAL_KEY` and `src/config/vault.unseal.key.json` behavior aligned with docs when unseal workflows are touched.
- Document an app-only compose path for environments where Vault and Postgres are external services.
- Treat `docker-compose.external.yml` as the supported startup shape for external Vault/Postgres deployments.
- Treat `MCP_SERVER_NAME` as the single source of truth for current application-owned Vault/Postgres names. `APP_NAME` is legacy migration input only.
- Keep production hardening notes explicit.
- Run task and trigger workers with cron supervision; reconcile at startup/intervals with logged retries and graceful drain. Agent queue and application tables must share one Postgres database for transactional pg-boss `db` dispatch. Document scheduling retention and the fact that disabling does not cancel prior tasks.
