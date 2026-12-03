import { env } from "../config/env.js";
import { createMcpServer } from "../mcp/server.js";
import { createRuntimeServices } from "../services/runtime.js";
import { AgentEngine } from "./engine.js";
import { redactText } from "../services/security.js";
import { assertAgentWorkerReady } from "@fortisai/mcp-agent-runtime";

export async function startAgentWorker({ runtime: suppliedRuntime, settings = env, createServer = createMcpServer, Engine = AgentEngine, logger = console } = {}) {
  assertAgentWorkerReady(settings);
  const runtime = suppliedRuntime ?? createRuntimeServices({ worker: true });
  const mcpServer = createServer({
    name: settings.mcpServerName,
    version: settings.mcpServerVersion,
    serviceClient: runtime.targetServiceClient,
    pgBossService: runtime.pgBossService,
    configStore: runtime.configStore,
    vaultService: runtime.vaultService
  });
  const engine = new Engine({
    agentService: mcpServer._agentService,
    configStore: runtime.configStore,
    vaultService: runtime.vaultService,
    registry: mcpServer._toolRegistry,
    checkpointSchema: settings.agent.checkpointSchema,
    maxTaskRunTimeMs: settings.agent.maxTaskRunTimeMs
  });
  let timer;
  let reconciliation;
  let stopping = false;
  const reconcile = () => {
    if (stopping) return Promise.resolve();
    if (!reconciliation) {
      reconciliation = (async () => {
        await mcpServer._scheduleService.reconcile({ retentionDays: settings.agent.scheduleRetentionDays });
        await mcpServer._agentService.recoverDispatches();
      })().finally(() => { reconciliation = null; });
    }
    return reconciliation;
  };
  try {
    await runtime.configStore.initialize();
    await mcpServer._scheduleService.ensureQueues();
    const boss = await runtime.pgBossService.getBoss();
    boss.on?.("error", (error) => logger.error("Agent queue/scheduler error (will retry)", error.message));
    boss.on?.("warning", (warning) => logger.warn("Agent queue/scheduler warning", warning));
    await boss.work(settings.agent.queueName, { batchSize: 1, includeMetadata: true }, async (jobOrJobs) => {
      const jobs = Array.isArray(jobOrJobs) ? jobOrJobs : [jobOrJobs];
      for (const job of jobs) {
        try {
          await engine.runJob(job.data, {
            retryCount: Number(job.retryCount ?? 0),
            retryLimit: Number(job.retryLimit ?? 3)
          });
        } catch (error) {
          logger.error("Agent task delivery failed; pg-boss retry policy applies", job.id, redactText(error.message));
          throw error;
        }
      }
    });
    await boss.work(settings.agent.triggerQueueName, { batchSize: 1, includeMetadata: true }, async (jobOrJobs) => {
      for (const job of Array.isArray(jobOrJobs) ? jobOrJobs : [jobOrJobs]) {
        try {
          await mcpServer._scheduleService.trigger(job);
        } catch (error) {
          logger.error("Agent schedule trigger failed; pg-boss retry policy applies", job.id, redactText(error.message));
          throw error;
        }
      }
    });
    await reconcile();
    timer = setInterval(() => {
      void reconcile().catch((error) => logger.error("Agent schedule reconciliation failed; retrying next interval", error.message));
    }, settings.agent.scheduleReconcileMs);
    logger.log(`Agent worker and supervised scheduler listening on ${settings.agent.queueName} and ${settings.agent.triggerQueueName}`);
  } catch (error) {
    await runtime.close();
    throw error;
  }
  return {
    async stop() {
      stopping = true;
      clearInterval(timer);
      await reconciliation?.catch((error) => logger.error("Schedule reconciliation failed during shutdown", error.message));
      await runtime.close();
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startAgentWorker()
    .then((worker) => {
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        try {
          await worker.stop();
          process.exit(0);
        } catch (error) {
          console.error("Agent worker shutdown failed", error.message);
          process.exit(1);
        }
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((error) => {
      console.error("Agent worker failed to start", error);
      process.exit(1);
    });
}
