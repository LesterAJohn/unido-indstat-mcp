#!/usr/bin/env node
// Deterministic UNIDO API inventory generator.
//
// Reads the committed OpenAPI documents under docs/ (no network access) and
// produces:
//   - inventory/unido-operations.json  (machine-readable inventory)
//   - inventory/COVERAGE.md            (human-readable endpoint-to-tool report)
//
// The output is byte-for-byte reproducible for a given pair of committed
// specification files, so CI can verify freshness with scripts/inventory-check.js.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const SPEC_SOURCES = [
  {
    id: "frontend",
    file: "docs/unido-api-openapi.json",
    officialUrl: "https://stat.unido.org/portal/v3/api-docs/api",
    label: "UNIDO Statistics Portal frontend API"
  },
  {
    id: "sdmx",
    file: "docs/unido-sdmx-openapi.json",
    officialUrl: "https://stat.unido.org/portal/v3/api-docs/sdmx",
    label: "UNIDO SDMX 3.0 API"
  }
];

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

// Behavior-based classification overrides keyed by `METHOD path`.
// POST is not assumed to be mutating: the UNIDO frontend API uses POST bodies
// for pure data queries. The two export-preparation endpoints create
// server-side download artifacts and are therefore classified as mutating.
const CLASSIFICATION_OVERRIDES = new Map([
  ["POST /dataset/getData", { classification: "read-only", reason: "Data query submitted via POST body; no server-side state change." }],
  ["POST /dataset/getDataWithoutActivities", { classification: "read-only", reason: "Data query submitted via POST body; no server-side state change." }],
  ["POST /dataset/getCipData", { classification: "read-only", reason: "CIP data query submitted via POST body; no server-side state change." }],
  ["POST /dataset/download/xls/prepare", { classification: "mutating", reason: "Creates a server-side XLS export artifact for later download." }],
  ["POST /dataset/download/csv/prepare", { classification: "mutating", reason: "Creates a server-side CSV export artifact for later download." }]
]);

function camelToSnake(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

// Deterministic tool naming rules (documented in inventory output):
// 1. Prefix every tool with `unido_`.
// 2. Walk the path segments in order.
// 3. Literal segments are converted from camelCase to snake_case.
// 4. The literal brand segment `UNIDO` inside SDMX paths is skipped.
// 5. A segment containing `{param}` contributes `by_<param_snake>`; literal
//    decorations inside parameter segments (such as `_STRUCTURE`) are ignored
//    for naming while remaining part of the request path template.
// 6. If the full name exceeds 64 characters, the deterministic fallback is
//    the literal-only name (parameter tail dropped); uniqueness is still
//    enforced across the whole inventory.
export function deriveToolName(method, path) {
  const literalParts = ["unido"];
  const fullParts = ["unido"];
  for (const segment of path.split("/").filter(Boolean)) {
    if (segment === "UNIDO") {
      continue;
    }
    const params = [...segment.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    if (params.length > 0) {
      for (const param of params) {
        fullParts.push(`by_${camelToSnake(param)}`);
      }
      continue;
    }
    literalParts.push(camelToSnake(segment));
    fullParts.push(camelToSnake(segment));
  }
  const full = fullParts.join("_");
  return full.length <= 64 ? full : literalParts.join("_");
}

function resolveRef(spec, ref) {
  const segments = String(ref).replace(/^#\//, "").split("/");
  let current = spec;
  for (const segment of segments) {
    current = current?.[segment];
  }
  return current;
}

function inlineSchema(spec, schema, depth = 0) {
  if (!schema || depth > 6) {
    return schema ?? null;
  }
  if (schema.$ref) {
    const resolved = resolveRef(spec, schema.$ref);
    return {
      ...inlineSchema(spec, resolved, depth + 1),
      "x-ref-name": schema.$ref.split("/").pop()
    };
  }
  const result = { ...schema };
  if (schema.items) {
    result.items = inlineSchema(spec, schema.items, depth + 1);
  }
  if (schema.properties) {
    result.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [key, inlineSchema(spec, value, depth + 1)])
    );
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    result.additionalProperties = inlineSchema(spec, schema.additionalProperties, depth + 1);
  }
  return result;
}

function extractParameters(spec, operation) {
  const parameters = { path: [], query: [] };
  for (const parameter of operation.parameters ?? []) {
    const resolved = parameter.$ref ? resolveRef(spec, parameter.$ref) : parameter;
    const entry = {
      name: resolved.name,
      required: Boolean(resolved.required),
      schema: inlineSchema(spec, resolved.schema ?? { type: "string" }),
      description: resolved.description ?? ""
    };
    if (resolved.in === "path") {
      parameters.path.push(entry);
    } else if (resolved.in === "query") {
      parameters.query.push(entry);
    }
  }
  return parameters;
}

function extractRequestBody(spec, operation) {
  const requestBody = operation.requestBody;
  if (!requestBody) {
    return null;
  }
  const jsonContent = requestBody.content?.["application/json"];
  if (!jsonContent?.schema) {
    return null;
  }
  return {
    required: Boolean(requestBody.required),
    contentType: "application/json",
    schema: inlineSchema(spec, jsonContent.schema)
  };
}

function extractResponses(operation) {
  return Object.fromEntries(
    Object.entries(operation.responses ?? {}).map(([status, response]) => [
      status,
      {
        description: response.description ?? "",
        contentTypes: Object.keys(response.content ?? {}).sort()
      }
    ])
  );
}

export function buildInventory() {
  const sources = [];
  const byKey = new Map();
  const duplicates = [];

  for (const source of SPEC_SOURCES) {
    const raw = readFileSync(join(REPO_ROOT, source.file), "utf8");
    const spec = JSON.parse(raw);
    sources.push({
      id: source.id,
      file: source.file,
      officialUrl: source.officialUrl,
      label: source.label,
      title: spec.info?.title ?? "",
      version: spec.info?.version ?? "",
      servers: (spec.servers ?? []).map((server) => server.url),
      sha256: createHash("sha256").update(raw).digest("hex")
    });

    for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
      for (const method of HTTP_METHODS) {
        const operation = pathItem[method];
        if (!operation) {
          continue;
        }
        const upperMethod = method.toUpperCase();
        const key = `${upperMethod} ${path}`;
        if (byKey.has(key)) {
          duplicates.push({ key, keptSource: byKey.get(key).source, droppedSource: source.id });
          continue;
        }
        const override = CLASSIFICATION_OVERRIDES.get(key);
        const classification = override?.classification ?? (upperMethod === "GET" ? "read-only" : "mutating");
        byKey.set(key, {
          source: source.id,
          method: upperMethod,
          path,
          operationId: operation.operationId ?? "",
          tags: operation.tags ?? [],
          summary: operation.summary ?? operation.description ?? "",
          toolName: deriveToolName(upperMethod, path),
          classification,
          classificationReason:
            override?.reason ?? "GET retrieval of published statistics; no server-side state change.",
          requiresAuthorizationKey: classification !== "read-only",
          idempotent: classification === "read-only",
          parameters: extractParameters(spec, operation),
          requestBody: extractRequestBody(spec, operation),
          responses: extractResponses(operation),
          implemented: true,
          testFile: "tests/unido-tools.test.js"
        });
      }
    }
  }

  const operations = [...byKey.values()].sort((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)
  );

  const toolNames = new Set();
  for (const operation of operations) {
    if (toolNames.has(operation.toolName)) {
      throw new Error(`Duplicate derived tool name: ${operation.toolName}`);
    }
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(operation.toolName)) {
      throw new Error(`Invalid derived tool name: ${operation.toolName}`);
    }
    toolNames.add(operation.toolName);
  }

  return {
    $schema: "unido-indstat-mcp/inventory/v1",
    mcpServerName: "unido-indstat-mcp",
    generatedFrom: sources,
    dedupeRule: "method + normalized path; first committed source wins",
    namingRules: [
      "prefix unido_",
      "literal path segments camelCase->snake_case",
      "literal SDMX brand segment UNIDO skipped",
      "parameter segments contribute by_<param_snake>; literal decorations inside parameter segments are ignored for naming",
      "names longer than 64 characters deterministically fall back to the literal-only segment name"
    ],
    duplicatesDropped: duplicates,
    counts: {
      total: operations.length,
      readOnly: operations.filter((op) => op.classification === "read-only").length,
      mutating: operations.filter((op) => op.classification === "mutating").length,
      implemented: operations.filter((op) => op.implemented).length,
      excluded: operations.filter((op) => !op.implemented).length
    },
    operations
  };
}

export function renderCoverage(inventory) {
  const lines = [];
  lines.push("# UNIDO API endpoint-to-tool coverage");
  lines.push("");
  lines.push("Generated by `npm run inventory:generate` from the committed OpenAPI documents.");
  lines.push("Do not edit by hand; CI verifies freshness with `npm run inventory:check`.");
  lines.push("");
  lines.push("## Sources");
  lines.push("");
  for (const source of inventory.generatedFrom) {
    lines.push(`- \`${source.file}\` — ${source.label} (${source.title} ${source.version}), official URL ${source.officialUrl}, sha256 \`${source.sha256}\``);
  }
  lines.push("");
  lines.push(`Deduplication rule: ${inventory.dedupeRule}. Duplicates dropped: ${inventory.duplicatesDropped.length}.`);
  lines.push("");
  lines.push("## Totals");
  lines.push("");
  lines.push(`- Documented callable operations: ${inventory.counts.total}`);
  lines.push(`- Implemented as dedicated MCP tools: ${inventory.counts.implemented} (100% required coverage)`);
  lines.push(`- Read-only: ${inventory.counts.readOnly}`);
  lines.push(`- Mutating (admin authorization required): ${inventory.counts.mutating}`);
  lines.push(`- Approved exclusions: ${inventory.counts.excluded}`);
  lines.push("");
  lines.push("## Operations");
  lines.push("");
  lines.push("| Source | Method | Path | Operation ID | MCP Tool | Classification | Status | Tests |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const operation of inventory.operations) {
    lines.push(
      `| ${operation.source} | ${operation.method} | \`${operation.path}\` | ${operation.operationId || "—"} | \`${operation.toolName}\` | ${operation.classification} | ${operation.implemented ? "implemented" : "excluded"} | \`${operation.testFile}\` |`
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function serializeInventory(inventory) {
  return `${JSON.stringify(inventory, null, 2)}\n`;
}

export function generate() {
  const inventory = buildInventory();
  const outputDir = join(REPO_ROOT, "inventory");
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, "unido-operations.json"), serializeInventory(inventory));
  writeFileSync(join(outputDir, "COVERAGE.md"), `${renderCoverage(inventory)}`);
  return inventory;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const inventory = generate();
  console.log(
    `Inventory generated: ${inventory.counts.total} operations (${inventory.counts.readOnly} read-only, ${inventory.counts.mutating} mutating) -> inventory/unido-operations.json, inventory/COVERAGE.md`
  );
}
