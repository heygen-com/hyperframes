import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checksFor, tscProjects } from "./typecheck-staged.mjs";

const scriptsOf = (dir) =>
  JSON.parse(readFileSync(new URL(`../${dir}/package.json`, import.meta.url), "utf8")).scripts;

test("a package is checked with the tsc projects its own typecheck script names", () => {
  assert.deepEqual(tscProjects(scriptsOf("packages/cli"), "typecheck"), ["tsconfig.json"]);
  assert.deepEqual(tscProjects(scriptsOf("packages/studio"), "typecheck"), ["tsconfig.check.json"]);
  assert.deepEqual(tscProjects(scriptsOf("packages/core"), "typecheck"), [
    "tsconfig.json",
    "tsconfig.runtime.json",
  ]);
  assert.deepEqual(tscProjects(scriptsOf("packages/player"), "typecheck"), [
    "tsconfig.json",
    "tests/perf/tsconfig.json",
    "tests/playbench/tsconfig.json",
  ]);
});

test("only the packages that own a staged file are checked, once each", () => {
  const checks = checksFor(
    [
      "packages/cli/src/cli.ts",
      "packages/cli/src/help.ts",
      "packages/engine/src/index.ts",
      "scripts/typecheck-staged.mjs",
      "docs/guide.md",
    ],
    scriptsOf,
  );
  assert.deepEqual(checks, [
    { cwd: "packages/cli", project: "tsconfig.json" },
    { cwd: "packages/engine", project: "tsconfig.json" },
    { cwd: ".", project: "scripts/tsconfig.json" },
  ]);
});

test("a package with no typecheck script is skipped", () => {
  assert.deepEqual(
    checksFor(["packages/none/src/a.ts"], () => ({ build: "tsup" })),
    [],
  );
  assert.deepEqual(
    checksFor(["packages/none/src/a.ts"], () => undefined),
    [],
  );
});
