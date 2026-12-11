import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checksFor, tscProjects } from "./typecheck-staged.mjs";

const scriptsOf = (dir) =>
  JSON.parse(readFileSync(new URL(`../${dir}/package.json`, import.meta.url), "utf8")).scripts;

test("a package is checked with the tsc projects and flags its own typecheck script runs", () => {
  assert.deepEqual(tscProjects(scriptsOf("packages/cli"), "typecheck"), [
    { project: "tsconfig.json", flags: ["--rootDir", "../.."] },
  ]);
  assert.deepEqual(tscProjects(scriptsOf("packages/studio"), "typecheck"), [
    { project: "tsconfig.check.json", flags: [] },
  ]);
  assert.deepEqual(tscProjects(scriptsOf("packages/core"), "typecheck"), [
    { project: "tsconfig.json", flags: [] },
    { project: "tsconfig.runtime.json", flags: [] },
  ]);
  assert.deepEqual(tscProjects(scriptsOf("packages/player"), "typecheck"), [
    { project: "tsconfig.json", flags: [] },
    { project: "tests/perf/tsconfig.json", flags: [] },
    { project: "tests/playbench/tsconfig.json", flags: [] },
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
    { cwd: "packages/cli", project: "tsconfig.json", flags: ["--rootDir", "../.."] },
    { cwd: "packages/engine", project: "tsconfig.json", flags: [] },
    { cwd: ".", project: "scripts/tsconfig.json", flags: [] },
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
