// Loads the generated, committed UNIDO operation inventory.
// Regenerate with: npm run inventory:generate (verified by inventory:check).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const inventoryPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../inventory/unido-operations.json"
);

export const UNIDO_INVENTORY = JSON.parse(readFileSync(inventoryPath, "utf8"));
export const UNIDO_OPERATIONS = UNIDO_INVENTORY.operations;

const byToolName = new Map(UNIDO_OPERATIONS.map((operation) => [operation.toolName, operation]));
const byMethodPath = new Map(
  UNIDO_OPERATIONS.map((operation) => [`${operation.method} ${operation.path}`, operation])
);

export function getUnidoOperationByToolName(toolName) {
  return byToolName.get(toolName);
}

export function getUnidoOperationByMethodPath(method, path) {
  return byMethodPath.get(`${String(method).toUpperCase()} ${path}`);
}
