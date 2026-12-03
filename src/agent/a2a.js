import { AgentEvent, DefaultRequestHandler, JsonRpcTransportHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { AgentCard as AgentCardSerializer, Role, TaskState } from "@a2a-js/sdk";
import { randomUUID } from "node:crypto";
import { TASK_STATE } from "./service.js";

function messageText(message) {
  return (message?.parts ?? [])
    .map((part) => part?.content?.$case === "text" ? part.content.value : part?.text ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function contextScope(context, service) {
  const identity = context?.state?.get("auth_metadata") ?? null;
  const scope = context?.state?.get("mcp_scope") ?? service.scopeFromAuth({ metadata: identity });
  return service.configStore.normalizeScope(scope);
}

export function createA2AService({ agentService, mcpServerName, version, publicUrl } = {}) {
  const card = {
    name: mcpServerName,
    description: "Authenticated A2A interface for the Postgres-backed MCP agent.",
    supportedInterfaces: [{
      url: publicUrl,
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
      tenant: ""
    }],
    provider: undefined,
    version,
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
    securitySchemes: {
      bearerAuth: {
        scheme: {
          $case: "httpAuthSecurityScheme",
          value: { scheme: "Bearer", bearerFormat: "opaque", description: "Use the same bearer token configured for MCP HTTP." }
        }
      }
    },
    securityRequirements: [{ schemes: { bearerAuth: [] } }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{
      id: "agent-execution",
      name: "Run configured agent",
      description: "Submit an authenticated goal to the configured tool-using agent.",
      tags: ["agent", "mcp", "tools"],
      examples: [],
      inputModes: ["text/plain"],
      outputModes: ["text/plain"]
    }],
    signatures: []
  };

  const executor = {
    async execute(requestContext, eventBus) {
      const { request } = requestContext;
      const message = requestContext.userMessage;
      if (message.role !== Role.ROLE_USER) throw Object.assign(new Error("A2A message role must be ROLE_USER"), { status: 400 });
      const goal = messageText(message);
      const scope = contextScope(requestContext.context, agentService);
      const metadata = requestContext.context.state.get("auth_metadata") ?? {};
      const task = await agentService.submitGoal(scope, goal, {
        taskId: requestContext.taskId || randomUUID(),
        contextId: requestContext.contextId || message.contextId || randomUUID(),
        idempotencyKey: request?.metadata?.idempotencyKey ?? message.metadata?.idempotencyKey ?? requestContext.taskId ?? null,
        scopes: metadata.scopes ?? [],
        authMethod: metadata.authMethod ?? null
      });
      eventBus.publish(AgentEvent.task(task));
      const returnImmediately = request?.configuration?.returnImmediately === true;
      if (returnImmediately) return;

      const timeoutAt = Date.now() + 630_000;
      let previousState = TASK_STATE.submitted;
      while (Date.now() < timeoutAt) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const row = await agentService.getTask(scope, task.id);
        if (!row?.task) break;
        const state = Number(row.task.status?.state ?? TASK_STATE.submitted);
        if (state !== previousState) {
          previousState = state;
          eventBus.publish(AgentEvent.statusUpdate({
            taskId: task.id,
            contextId: task.contextId,
            status: row.task.status,
            metadata: undefined
          }));
        }
        if ([TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED].includes(state)) {
          return;
        }
      }
    },
    async cancelTask() {
      // The authenticated request context is applied by the request-handler adapter below.
    }
  };

  const defaultHandler = new DefaultRequestHandler(
    card,
    agentService.createTaskStore(),
    executor,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { keepBusAliveStates: [TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING] }
  );
  const handler = new Proxy(defaultHandler, {
    get(target, property) {
      if (property === "cancelTask") {
        return async (params, context) => {
          const scope = contextScope(context, agentService);
          return await agentService.cancelTask(scope, params.id);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const transport = new JsonRpcTransportHandler(handler);

  return {
    card: AgentCardSerializer.toJSON(card),
    async handle(body, metadata = {}) {
      const identity = metadata.identity ?? null;
      const scopes = new Set(identity?.scopes ?? []);
      if (identity && !scopes.has("mcp:invoke") && !scopes.has("mcp:agent")) {
        return {
          jsonrpc: "2.0",
          id: body?.id ?? null,
          error: { code: -32003, message: "A2A access requires mcp:invoke or mcp:agent scope" }
        };
      }
      const scope = agentService.scopeFromAuth({ metadata: identity });
      if (identity?.proxy && typeof agentService.configStore.assertActivePrincipal === "function") {
        try {
          await agentService.configStore.assertActivePrincipal(scope);
        } catch (error) {
          return {
            jsonrpc: "2.0",
            id: body?.id ?? null,
            error: {
              code: -32003,
              message: error?.status === 403
                ? "Proxy caller is disabled"
                : "Proxy caller must be initialized"
            }
          };
        }
      }
      const context = new ServerCallContext({
        state: new Map([
          ["auth_metadata", identity],
          ["mcp_scope", scope],
          ["request_id", metadata.requestId ?? randomUUID()]
        ])
      });
      return transport.handle(body, context);
    }
  };
}
