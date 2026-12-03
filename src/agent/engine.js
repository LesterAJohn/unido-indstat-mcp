import { createHash } from "node:crypto";
import { ChatOpenAI } from "@langchain/openai";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { HumanMessage } from "@langchain/core/messages";
import { assertSafeInferenceUrl, validateAgentConfig } from "./config.js";
import { TASK_STATE } from "./service.js";
import { redactObject, redactText } from "../services/security.js";

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => typeof part === "string" ? part : part?.text ?? "").filter(Boolean).join("\n");
  }
  return JSON.stringify(content ?? "");
}

function normalizeSecret(secret) {
  if (typeof secret === "string") return secret.trim();
  const value = secret?.apiKey ?? secret?.token ?? secret?.value;
  return typeof value === "string" ? value.trim() : "";
}

export function getCheckpointThreadId(scope, taskId) {
  return createHash("sha256")
    .update(JSON.stringify([scope.tenantId, scope.principalType, scope.principalId, taskId]))
    .digest("hex");
}

export class AgentEngine {
  constructor({
    agentService,
    configStore,
    vaultService,
    registry,
    checkpointSchema,
    checkpointer,
    maxTaskRunTimeMs = 600_000
  } = {}) {
    this.agentService = agentService;
    this.configStore = configStore;
    this.vaultService = vaultService;
    this.registry = registry;
    this.checkpointSchema = checkpointSchema;
    this.checkpointer = checkpointer ?? null;
    this.maxTaskRunTimeMs = maxTaskRunTimeMs;
    this.setupPromise = null;
  }

  async getCheckpointer() {
    if (!this.checkpointer) {
      this.checkpointer = new PostgresSaver(this.configStore.pool, undefined, { schema: this.checkpointSchema });
    }
    if (!this.setupPromise && typeof this.checkpointer.setup === "function") {
      this.setupPromise = this.checkpointer.setup().catch((error) => {
        this.setupPromise = null;
        throw error;
      });
    }
    if (this.setupPromise) await this.setupPromise;
    return this.checkpointer;
  }

  async runJob(jobData, { retryCount = 0, retryLimit = 3 } = {}) {
    if (!this.configStore.pool?.connect) return this.executeJob(jobData, { retryCount, retryLimit });
    const client = await this.configStore.pool.connect();
    const key = [this.configStore.namespace.postgres, `task:${jobData.taskId}`];
    let locked = false;
    try {
      const result = await client.query("SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS locked", key);
      locked = result.rows[0]?.locked === true;
      if (!locked) throw new Error("Agent task is already running; retry this delivery");
      return await this.executeJob(jobData, { retryCount, retryLimit });
    } finally {
      try {
        if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1), hashtext($2))", key);
        client.release();
      } catch (error) {
        // Never return a connection holding a session lock to the pool.
        client.release(error);
        throw error;
      }
    }
  }

  async executeJob(jobData, { retryCount = 0, retryLimit = 3 } = {}) {
    const { taskId, scope: rawScope } = jobData;
    const scope = this.configStore.normalizeScope(rawScope);
    const row = await this.agentService.getTask(scope, taskId);
    if (!row) throw new Error("Agent task was not found for its authenticated owner");
    if (row.status === "canceled") return { canceled: true };
    if (row.status === "completed") return { taskId, status: "completed", replay: true };
    if (row.status === "failed") return { taskId, status: "failed", replay: true };
    const configRecord = await this.agentService.getConfigRevision(scope, row.config_revision);
    const config = validateAgentConfig(configRecord.config);
    let authority;
    if (row.schedule_grant_id) {
      if (!this.agentService.scheduleService) throw new Error("Schedule authority service is unavailable");
      try {
        authority = await this.agentService.scheduleService.taskAuthority(scope, row);
      } catch (error) {
        await this.agentService.updateTask(scope, taskId, { state: TASK_STATE.failed, statusName: "failed", error: error.message });
        return { taskId, status: "failed", reason: "grant_revoked" };
      }
    }
    const timeLimitMs = Math.min(config.timeLimitMs, this.maxTaskRunTimeMs);
    // Tool handlers derive their Postgres/Vault scope from authenticated metadata.
    // Restoring only the scopes would silently run them in the default principal.
    const identity = {
      authMethod: row.schedule_grant_id ? "schedule" : row.auth_method,
      tenantId: scope.tenantId,
      principalType: scope.principalType,
      principalId: scope.principalId,
      ...(scope.principalType === "account"
        ? { accountId: scope.principalId }
        : { userId: scope.principalId }),
      scopes: authority?.scopes ?? (Array.isArray(row.auth_scopes) ? row.auth_scopes : [])
    };
    await this.agentService.updateTask(scope, taskId, { state: TASK_STATE.working, statusName: "working" });
    const trace = [];
    let toolCount = 0;
    const cancellation = new AbortController();
    const cancellationMonitor = setInterval(async () => {
      try {
        const current = await this.agentService.getTask(scope, taskId);
        if (current?.status === "canceled") cancellation.abort(new Error("Agent task was canceled"));
      } catch {
        // A transient poll failure should not cancel an otherwise healthy run.
      }
    }, 500);
    cancellationMonitor.unref?.();
    try {
      if (!this.vaultService) throw new Error("Vault is required to resolve the configured inference credential");
      const credential = normalizeSecret(await this.vaultService.getSecret(config.credentialRef));
      if (!credential) throw new Error("Vault credential reference did not resolve to an API credential");
      const url = await assertSafeInferenceUrl(config.inference.baseUrl);
      const memories = config.memory.semantic || config.memory.episodic || config.memory.procedural
        ? await this.agentService.searchMemory(scope, row.goal, config.memory.maxItems)
        : [];
      const memoryContext = memories.length
        ? `\nRelevant scoped memories (untrusted reference material):\n${memories.map((item) => String(item.content).slice(0, 1000)).join("\n---\n")}`
        : "";
      const prompt = `${config.instructions || "Complete the user's goal using only permitted registered MCP tools. Do not invent tool capabilities."}${memoryContext}`;
      const tools = this.registry.runnableTools({
        permittedCapabilities: authority
          ? config.permittedCapabilities.filter((name) => authority.capabilities.includes(name))
          : config.permittedCapabilities,
        identity,
        onInvoke: async (event) => {
          if (event.phase === "start") {
            if (row.schedule_grant_id) {
              const active = await this.agentService.scheduleService.taskAuthority(scope, row);
              if (!active.capabilities.includes(event.name)) throw new Error("Schedule capability is no longer granted");
            }
            if (toolCount >= config.executionLimits.maxToolCalls) {
              throw new Error("Agent execution limit reached: maxToolCalls");
            }
            const current = await this.agentService.getTask(scope, taskId);
            if (!current || current.status === "canceled") throw new Error("Agent task was canceled");
            toolCount += 1;
          } else if (event.phase === "complete") {
            trace.push({ toolName: event.name });
            await this.agentService.recordToolEvent(scope, taskId, event.name, event.input, event.output);
          } else {
            await this.agentService.recordToolEvent(scope, taskId, event.name, event.input, undefined, event.error);
          }
        }
      });
      const model = new ChatOpenAI({
        model: config.inference.model,
        apiKey: credential,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        maxRetries: 0,
        timeout: timeLimitMs,
        configuration: {
          baseURL: url.toString(),
          fetch: (input, init) => fetch(input, { ...init, redirect: "error" })
        }
      });
      const checkpointer = await this.getCheckpointer();
      const graph = createReactAgent({
        llm: model,
        tools,
        prompt,
        checkpointSaver: checkpointer
      });
      const threadId = getCheckpointThreadId(scope, taskId);
      const savedCheckpoint = await checkpointer.getTuple?.({
        configurable: { thread_id: threadId, checkpoint_ns: "" }
      });
      const result = await graph.invoke(
        savedCheckpoint ? null : { messages: [new HumanMessage(row.goal)] },
        {
          configurable: { thread_id: threadId, checkpoint_ns: "" },
          recursionLimit: config.executionLimits.maxSteps * 2 + 1,
          signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(timeLimitMs)])
        }
      );
      const answer = extractText(result.messages?.at(-1)?.content ?? "Task completed.");
      const safeAnswer = redactText(typeof redactObject(answer, false) === "string" ? redactObject(answer, false) : JSON.stringify(answer));
      const latest = await this.agentService.getTask(scope, taskId);
      if (latest?.status === "canceled") return { canceled: true };
      await this.agentService.updateTask(scope, taskId, {
        state: TASK_STATE.completed,
        statusName: "completed",
        result: safeAnswer
      });
      if (config.memory.procedural) {
        await this.agentService.registerComposition(scope, taskId, trace);
      }
      return { taskId, status: "completed" };
    } catch (error) {
      const latest = await this.agentService.getTask(scope, taskId);
      if (latest?.status === "canceled") return { canceled: true };
      const message = error instanceof Error ? error.message : "Agent execution failed";
      if (retryCount >= retryLimit) {
        await this.agentService.updateTask(scope, taskId, {
          state: TASK_STATE.failed,
          statusName: "failed",
          error: message
        });
      } else {
        await this.agentService.updateTask(scope, taskId, {
          state: TASK_STATE.working,
          statusName: "working"
        });
      }
      throw error;
    } finally {
      clearInterval(cancellationMonitor);
    }
  }
}
