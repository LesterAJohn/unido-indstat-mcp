import assert from "node:assert/strict";
import test from "node:test";
import { assertModuleExports } from "../src/index.js";

test("conformance reports missing exports clearly", () => {
  assert.deepEqual(assertModuleExports({ example: true }, ["example"], "fixture"), {
    label: "fixture", exports: ["example"]
  });
  assert.throws(() => assertModuleExports({}, ["required"], "fixture"), /missing required exports: required/);
});
