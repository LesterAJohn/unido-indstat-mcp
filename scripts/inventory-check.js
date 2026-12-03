#!/usr/bin/env node
// Verifies that the committed inventory outputs are current, structurally
// valid, and provide 100% coverage of required callable operations.
// Runs fully offline against committed files; exits non-zero on any failure.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  REPO_ROOT,
  buildInventory,
  renderCoverage,
  serializeInventory
} from "./inventory-generate.js";

const failures = [];

function check(condition, message) {
  if (!condition) {
    failures.push(message);
  }
}

let expected;
try {
  expected = buildInventory();
} catch (error) {
  console.error(`Inventory generation failed: ${error.message}`);
  process.exit(1);
}

let committedJson = "";
let committedCoverage = "";
try {
  committedJson = readFileSync(join(REPO_ROOT, "inventory/unido-operations.json"), "utf8");
  committedCoverage = readFileSync(join(REPO_ROOT, "inventory/COVERAGE.md"), "utf8");
} catch (error) {
  console.error(`Missing committed inventory output: ${error.message}`);
  console.error("Run: npm run inventory:generate");
  process.exit(1);
}

check(
  committedJson === serializeInventory(expected),
  "inventory/unido-operations.json is stale; run npm run inventory:generate and commit the result"
);
check(
  committedCoverage === renderCoverage(expected),
  "inventory/COVERAGE.md is stale; run npm run inventory:generate and commit the result"
);

let committed;
try {
  committed = JSON.parse(committedJson);
} catch {
  committed = null;
}
check(Boolean(committed), "inventory/unido-operations.json is not valid JSON");

if (committed) {
  const toolNames = new Set();
  for (const operation of committed.operations ?? []) {
    check(
      /^[a-z][a-z0-9_]{0,63}$/.test(operation.toolName ?? ""),
      `Invalid tool name: ${operation.toolName}`
    );
    check(!toolNames.has(operation.toolName), `Duplicate tool mapping: ${operation.toolName}`);
    toolNames.add(operation.toolName);
    check(
      operation.implemented === true,
      `Uncovered required operation without approved exclusion: ${operation.method} ${operation.path}`
    );
    check(
      typeof operation.testFile === "string" && operation.testFile.length > 0,
      `Missing test mapping for ${operation.method} ${operation.path}`
    );
  }
  check(
    (committed.operations ?? []).length === committed.counts?.total,
    "Inventory counts.total does not match the number of operations"
  );
  check((committed.operations ?? []).length > 0, "Inventory contains no operations");
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAIL: ${failure}`);
  }
  process.exit(1);
}

console.log(
  `Inventory check passed: ${committed.counts.total} operations, ${committed.counts.implemented} implemented, ${committed.counts.mutating} mutating.`
);
