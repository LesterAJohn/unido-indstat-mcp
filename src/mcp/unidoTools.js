// Dedicated MCP tools for every documented UNIDO API operation.
//
// Tools, input schemas, and classifications are driven entirely by the
// generated inventory (inventory/unido-operations.json) so that endpoint
// coverage stays reproducible and verifiable. Mutating operations require
// the skeleton's admin authorization (authorizationKey / mcp:write scope).

import { z } from "zod";
import { UNIDO_OPERATIONS } from "../services/unidoOperations.js";

function scalarSchema(schema = {}) {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return z.enum(schema.enum.map(String));
  }
  switch (schema.type) {
    case "integer":
      return z.union([z.number().int(), z.string().regex(/^-?\d+$/, "must be an integer")]);
    case "number":
      return z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/, "must be a number")]);
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(scalarSchema(schema.items ?? { type: "string" }));
    default:
      return z.string().min(1);
  }
}

function bodySchema(schema = {}) {
  if (schema.type !== "object" || !schema.properties) {
    return z.record(z.string(), z.unknown());
  }
  const required = new Set(schema.required ?? []);
  const shape = {};
  for (const [key, property] of Object.entries(schema.properties)) {
    let field;
    if (property.type === "object") {
      field = bodySchema(property);
    } else {
      field = scalarSchema(property);
    }
    shape[key] = required.has(key) ? field : field.optional();
  }
  return z.object(shape).strict();
}

export function buildOperationInputSchema(operation) {
  const shape = {};
  for (const parameter of operation.parameters.path) {
    shape[parameter.name] = scalarSchema(parameter.schema);
  }
  for (const parameter of operation.parameters.query) {
    const field = scalarSchema(parameter.schema);
    shape[parameter.name] = parameter.required ? field : field.optional();
  }
  if (operation.requestBody) {
    const schema = bodySchema(operation.requestBody.schema);
    shape.body = operation.requestBody.required ? schema : schema.optional();
  }
  if (operation.requiresAuthorizationKey) {
    shape.authorizationKey = z.string().min(1).optional();
  }
  return z.object(shape);
}

function exampleValue(name, schema = {}) {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return String(schema.enum[0]);
  }
  switch (schema.type) {
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [exampleValue(name, schema.items ?? { type: "string" })];
    default:
      return `<${name}>`;
  }
}

export function buildExampleArguments(operation) {
  const example = {};
  for (const parameter of operation.parameters.path) {
    example[parameter.name] = exampleValue(parameter.name, parameter.schema);
  }
  for (const parameter of operation.parameters.query.filter((item) => item.required)) {
    example[parameter.name] = exampleValue(parameter.name, parameter.schema);
  }
  if (operation.requestBody?.required) {
    const body = {};
    const required = new Set(operation.requestBody.schema?.required ?? []);
    for (const [key, property] of Object.entries(operation.requestBody.schema?.properties ?? {})) {
      if (!required.has(key)) {
        continue;
      }
      body[key] = exampleValue(key, property);
    }
    example.body = body;
  }
  if (operation.requiresAuthorizationKey) {
    example.authorizationKey = "<admin-key-if-required>";
  }
  return example;
}

function describeOperation(operation) {
  const classification =
    operation.classification === "read-only"
      ? "Read-only"
      : "Mutating (admin authorization required)";
  const notes = [];
  if (operation.toolName === "unido_dataset_download_by_file_name") {
    notes.push(
      "Returns prepared export file content as text; call unido_dataset_download_check_by_file_name first and expect potentially large or non-JSON payloads."
    );
  }
  if (operation.classification === "mutating") {
    notes.push(
      "Creates a server-side export artifact on the public UNIDO service; use unido_dataset_download_check_by_file_name and unido_dataset_download_by_file_name afterwards."
    );
  }
  return [
    `${classification} UNIDO API operation ${operation.method} ${operation.path}` +
      (operation.operationId ? ` (operationId: ${operation.operationId})` : "") + ".",
    operation.summary ? operation.summary : "",
    `Source: ${operation.source} OpenAPI document. ${operation.classificationReason}`,
    notes.join(" ")
  ]
    .filter(Boolean)
    .join(" ");
}

export const UNIDO_TOOL_CATALOG = UNIDO_OPERATIONS.map((operation) => ({
  name: operation.toolName,
  category: operation.classification === "read-only" ? "read-only" : "mutating",
  risk: operation.classification === "read-only" ? "low" : "medium",
  description: describeOperation(operation),
  requiresAuthorizationKey: operation.requiresAuthorizationKey,
  parameters: [
    ...operation.parameters.path.map((parameter) => ({
      name: parameter.name,
      type: parameter.schema?.type ?? "string",
      required: true,
      notes: "path parameter"
    })),
    ...operation.parameters.query.map((parameter) => ({
      name: parameter.name,
      type: parameter.schema?.type ?? "string",
      required: Boolean(parameter.required),
      notes: "query parameter"
    })),
    ...(operation.requestBody
      ? [{
          name: "body",
          type: "object",
          required: Boolean(operation.requestBody.required),
          notes: `JSON request body (${operation.requestBody.schema?.["x-ref-name"] ?? "object"})`
        }]
      : []),
    ...(operation.requiresAuthorizationKey
      ? [{ name: "authorizationKey", type: "string", required: false, notes: "admin key when MCP_ADMIN_AUTH_KEY is configured" }]
      : [])
  ]
}));

export function registerUnidoTools({ server, serviceClient, assertAuthorized, withErrorHandling }) {
  for (const operation of UNIDO_OPERATIONS) {
    const inputSchema = buildOperationInputSchema(operation);
    server.registerTool(
      operation.toolName,
      {
        description: describeOperation(operation),
        inputSchema
      },
      withErrorHandling(async (args = {}) => {
        const { authorizationKey, body, ...rest } = args;
        if (operation.requiresAuthorizationKey) {
          assertAuthorized(authorizationKey);
        }

        const pathParams = {};
        const query = {};
        const pathNames = new Set(operation.parameters.path.map((parameter) => parameter.name));
        const queryNames = new Set(operation.parameters.query.map((parameter) => parameter.name));
        for (const [key, value] of Object.entries(rest)) {
          if (pathNames.has(key)) {
            pathParams[key] = value;
          } else if (queryNames.has(key)) {
            query[key] = value;
          }
        }

        const data = typeof serviceClient.executeOperation === "function"
          ? await serviceClient.executeOperation(operation, { pathParams, query, body })
          : await serviceClient.request({
              method: operation.method,
              path: operation.path.replace(/\{([^}]+)\}/g, (_match, name) => String(pathParams[name] ?? "")),
              query,
              body
            });

        return { ok: true, status: 200, data };
      })
    );
  }
}
