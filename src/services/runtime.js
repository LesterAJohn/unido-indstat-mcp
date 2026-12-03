import { env } from "../config/env.js";
import { ConfigStore } from "./configStore.js";
import { PgBossService } from "./pgBoss.js";
import { UnidoServiceClient } from "./unidoService.js";
import { UNIDO_OPERATIONS } from "./unidoOperations.js";
import { VaultService } from "./vault.js";

function postgresOptions() {
  if (env.postgres.connectionString) return { connectionString: env.postgres.connectionString };
  return {
    host: env.postgres.host,
    port: env.postgres.port,
    database: env.postgres.database,
    user: env.postgres.user,
    password: env.postgres.password
  };
}

export function createRuntimeServices({ worker = false } = {}) {
  const configStore = new ConfigStore(postgresOptions(), {
    mcpServerName: env.mcpServerName,
    legacyAppName: env.legacyAppName
  });
  const vaultService = new VaultService({
    ...env.vault,
    configStore,
    runtimeEnv: env
  });
  const pgBossService = new PgBossService({
    ...env.pgBoss,
    ...(worker ? { supervise: true } : {}),
    appName: env.mcpServerName
  });
  const targetServiceClient = new UnidoServiceClient({
    ...env.unido,
    operations: UNIDO_OPERATIONS
  });

  return {
    configStore,
    vaultService,
    pgBossService,
    targetServiceClient,
    async close() {
      // Keep the app pool alive until active handlers finish (they still use it
      // for task updates, grant checks and checkpoints during graceful drain).
      try {
        await pgBossService.stop({ timeout: worker ? env.agent.maxTaskRunTimeMs + 5000 : 5000 });
      } finally {
        await configStore.close();
      }
    }
  };
}
