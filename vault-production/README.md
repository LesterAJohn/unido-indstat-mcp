# Vault Production Migration (Raft)

This directory contains assets to migrate the local dev Vault setup to a Raft-backed Vault server.

## Structure

- `config/vault.hcl`:
  Vault server config that enables Raft storage at `/vault/data`.
- `docker-compose.vault-prod.yml`:
  Compose service for running Vault with `vault server -config=/vault/config/vault.hcl`.
- `scripts/convert-dev-to-prod.sh`:
  Conversion script that exports secrets from dev Vault, starts Raft Vault, initializes/unseals, and imports secrets.
- `scripts/bootstrap-post-conversion.sh`:
  Post-conversion bootstrap script that enables audit logging, writes a least-privilege policy, and configures AppRole credentials for MCP service use.
- `../scripts/vault-unseal-key.js`:
  Resolves Vault unseal key from `VAULT_UNSEAL_KEY` or `src/config/vault.unseal.key.json`.
- `backups/`:
  Export files created during conversion.

## Usage

From repository root:

```bash
bash vault-production/scripts/convert-dev-to-prod.sh --init-keys-out vault-production/backups/vault-init.json
```

Useful options:

```bash
# Use a different mount
bash vault-production/scripts/convert-dev-to-prod.sh --mount secret

# Skip export/import when testing only infrastructure transition
bash vault-production/scripts/convert-dev-to-prod.sh --skip-export --skip-import

# If Vault is already initialized, skip init/unseal steps
bash vault-production/scripts/convert-dev-to-prod.sh --skip-init

# Override key file path used for manual unseal flows
bash vault-production/scripts/convert-dev-to-prod.sh --unseal-key-path src/config/vault.unseal.key.json

# Post-conversion hardening bootstrap (policy, AppRole, audit)
bash vault-production/scripts/bootstrap-post-conversion.sh --vault-token <root_or_admin_token>

# Emit credentials as JSON for CI pipelines
bash vault-production/scripts/bootstrap-post-conversion.sh \
  --vault-token <root_or_admin_token> \
  --output json

# Write credentials to a secure file
bash vault-production/scripts/bootstrap-post-conversion.sh \
  --vault-token <root_or_admin_token> \
  --output json \
  --output-file vault-production/backups/approle-credentials.json
```

## Important Follow-ups

1. Replace `tls_disable = 1` in `config/vault.hcl` with proper TLS cert/key settings.
2. Use the bootstrap script to create AppRole credentials, then stop using root token for applications.
3. Rotate bootstrap credentials and store generated ROLE_ID/SECRET_ID securely.
4. Back up Raft data and test restore procedures.

## Managed Unseal Key Injection

By default, conversion and unseal helpers read key material in this order:

1. `VAULT_UNSEAL_KEY` environment variable
2. `src/config/vault.unseal.key.json`
3. Generate and save a 24-character key in `src/config/vault.unseal.key.json` when the file is missing/empty

Namespace and schema carryover:

- `MCP_SERVER_NAME` is the single source of truth for application-owned names. Postgres identifiers normalize punctuation to underscores; Vault paths use the MCP name as their prefix.
- Postgres config and agent tables, the LangGraph checkpoint schema, and pg-boss schema are all derived from `MCP_SERVER_NAME`; tenant/principal columns scope user data.
- The default Vault token index is `${MCP_SERVER_NAME}/http/auth/token-index`; verifier and seed helpers preserve tenant/principal paths and default-user fallback.
- Agent credential references are relative KV paths resolved below `${MCP_SERVER_NAME}/`; raw credentials remain in Vault, never in Postgres.
- `APP_NAME` is migration compatibility only. ConfigStore copies an existing `${APP_NAME}_config` table into the derived config table without deleting or modifying the legacy table. Use `npm run vault:migrate-namespace -- --dry-run` to preview a Vault KV v2 copy from the old prefix, then run without `--dry-run`; it retains source data and skips existing destination values.
- A namespaced metadata row guards against distinct MCP names that normalize to the same Postgres prefix. Keep `MCP_SERVER_NAME` identical in the app, worker, initdb, and external deployment.
- External Vault and Postgres stores should use the same MCP name as local development.
- Agent scheduling grants/config/runs are non-secret, owner-scoped Postgres records (migration v3); they contain no bearer tokens or inference credentials. Scheduled workers still resolve inference credentials from Vault and recheck revocable grants before tool calls. Use least-privilege Vault auth and TLS for workers too.
- Agent schedule/task dispatch uses pg-boss's transactional `db` adapter, so the pg-boss schema and application tables must share the same Postgres database, including in `docker-compose.external.yml`. Dedicated workers force cron supervision, reconcile on startup/intervals, and drain before closing Postgres. See the root README for schedule tools, revocation examples and retention env settings.

Compose startup behavior:

- `docker-compose.vault-prod.yml` runs a one-shot `vault-unseal-key-init` service before starting Vault.
- This ensures managed key material is resolved/created on every compose startup.

Examples:

```bash
# Use an injected key for this shell session
export VAULT_UNSEAL_KEY="replace-with-24-char-key"

# Resolve key source (env/file/generated)
npm run vault:unseal-key -- --json

# Persist a specific key to file
npm run vault:unseal-key -- --set "replace-with-24-char-key"
```

Note: this helper automates manual key handling and is not equivalent to Vault cloud KMS/HSM auto-unseal.

## Bootstrap Output Modes

- `--output env` (default): prints `ROLE_ID` and `SECRET_ID` as env-style lines.
- `--output json`: prints machine-readable JSON for CI/CD consumption.
- `--output-file <path>`: writes output to a file with restrictive permissions.
