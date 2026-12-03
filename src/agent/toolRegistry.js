import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { getAuthenticatedContext, withAuthenticatedContext } from "../auth/context.js";
import { redactObject } from "../services/security.js";
import { usesScopeAuthorization } from "../auth/authorization.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isMutating(name, args, registration) {
  if (name === "service_api_request") {
    return MUTATING_METHODS.has(String(args?.method ?? "GET").toUpperCase());
  }
  return registration.requiresAuthorizationKey === true;
}

function schemaFor(inputSchema) {
  if (inputSchema && typeof inputSchema.safeParse === "function") return inputSchema;
  return z.object(inputSchema ?? {});
}

function parseToolResult(result) {
  if (result?.content && Array.isArray(result.content)) {
    const text = result.content.find((item) => item.type === "text")?.text;
    if (text) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
  }
  return result;
}

export class ToolRegistry {
  constructor({ adminAuthKey = "", authzMode = "auto" } = {}) {
    this.adminAuthKey = adminAuthKey;
    this.authzMode = authzMode;
    this.tools = new Map();
    this.changeListeners = new Set();
  }

  register(name, config, handler, { requiresAuthorizationKey = false } = {}) {
    const registration = {
      name,
      description: config.description ?? "",
      schema: schemaFor(config.inputSchema),
      inputSchema: config.inputSchema ?? {},
      handler,
      requiresAuthorizationKey
    };
    this.tools.set(name, registration);
    for (const listener of this.changeListeners) listener(name);
    return registration;
  }

  list() {
    return [...this.tools.values()].map(({ name, description, inputSchema, requiresAuthorizationKey }) => ({
      name,
      description,
      inputSchema,
      requiresAuthorizationKey
    }));
  }

  subscribe(listener) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  runnableTools({ permittedCapabilities = [], identity = getAuthenticatedContext()?.metadata, onInvoke } = {}) {
    const allowed = new Set(permittedCapabilities);
    const scopes = new Set(identity?.scopes ?? []);
    const selected = [];
    for (const registration of this.tools.values()) {
      if (!allowed.has(registration.name)) continue;
      // Keep task/configuration tools out of the model's tool loop. They remain
      // discoverable and callable directly through MCP.
      if (registration.name.startsWith("agent_")) continue;
      selected.push(tool(
        async (args) => {
          const parsed = registration.schema.parse(args);
          await onInvoke?.({ name: registration.name, input: parsed, phase: "start" });
          const mutating = isMutating(registration.name, parsed, registration);
          if (mutating && !scopes.has("mcp:write") && !scopes.has("mcp:admin")) {
            throw Object.assign(new Error("Agent capability is not authorized for this caller"), { status: 403 });
          }
          const scopeAuthorization = usesScopeAuthorization(this.authzMode, identity);
          if (mutating && !scopeAuthorization && this.adminAuthKey && !scopes.has("mcp:admin")) {
            throw Object.assign(new Error("Agent capability requires mcp:admin scope"), { status: 403 });
          }
          const executionArgs = { ...parsed };
          if (mutating && !scopeAuthorization && this.adminAuthKey && registration.requiresAuthorizationKey) {
            executionArgs.authorizationKey = this.adminAuthKey;
          }
          try {
            const result = await withAuthenticatedContext(
              { metadata: identity ?? null },
              () => registration.handler(executionArgs)
            );
            const output = redactObject(parseToolResult(result), false);
            if (output && typeof output === "object" && output.ok === false) {
              throw Object.assign(new Error(output.error ?? `MCP tool ${registration.name} failed`), { status: output.status });
            }
            await onInvoke?.({ name: registration.name, input: parsed, output, phase: "complete" });
            return JSON.stringify(output);
          } catch (error) {
            await onInvoke?.({ name: registration.name, input: parsed, error, phase: "failed" });
            throw error;
          }
        },
        {
          name: registration.name,
          description: registration.description || `Execute MCP tool ${registration.name}`,
          schema: registration.schema
        }
      ));
    }
    return selected;
  }

  async invoke(name, args = {}, { identity = getAuthenticatedContext()?.metadata } = {}) {
    const registration = this.tools.get(name);
    if (!registration) throw Object.assign(new Error(`Unknown tool reference: ${name}`), { status: 404 });
    const parsed = registration.schema.parse(args);
    const mutating = isMutating(name, parsed, registration);
    const scopes = new Set(identity?.scopes ?? []);
    if (mutating && !scopes.has("mcp:write") && !scopes.has("mcp:admin")) {
      throw Object.assign(new Error("Composition capability is not authorized for this caller"), { status: 403 });
    }
    const scopeAuthorization = usesScopeAuthorization(this.authzMode, identity);
    if (mutating && !scopeAuthorization && this.adminAuthKey && !scopes.has("mcp:admin")) {
      throw Object.assign(new Error("Composition capability requires mcp:admin scope"), { status: 403 });
    }
    const executionArgs = { ...parsed };
    if (mutating && !scopeAuthorization && this.adminAuthKey && registration.requiresAuthorizationKey) {
      executionArgs.authorizationKey = this.adminAuthKey;
    }
    const result = await withAuthenticatedContext(
      { metadata: identity ?? null },
      () => registration.handler(executionArgs)
    );
    return redactObject(parseToolResult(result), false);
  }
}
