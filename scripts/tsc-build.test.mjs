import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { shouldSkipDts, tscBuildArgs } from "./tsc-build.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRIPT_PATH = join(REPO_ROOT, "scripts", "tsc-build.mjs");

function getJobBlock(yaml, jobId) {
  const start = yaml.indexOf(`\n  ${jobId}:\n`);
  assert.notEqual(start, -1, `missing job ${jobId} in ci.yml`);
  const rest = yaml.slice(start + 1);
  const nextJob = rest.slice(1).search(/\n  [a-z][a-z0-9_-]*:\n/);
  return nextJob === -1 ? rest : rest.slice(0, nextJob + 1);
}

test("tscBuildArgs preserves plain tsc args by default and strips declarations when HF_SKIP_DTS=1", () => {
  assert.equal(shouldSkipDts({}), false);
  assert.equal(shouldSkipDts({ HF_SKIP_DTS: "0" }), false);
  assert.equal(shouldSkipDts({ HF_SKIP_DTS: "1" }), true);

  assert.deepEqual(tscBuildArgs(["-p", "tsconfig.json"], {}), ["-p", "tsconfig.json"]);
  assert.deepEqual(tscBuildArgs(["--declaration-only", "-p", "tsconfig.json"], {}), [
    "-p",
    "tsconfig.json",
  ]);
  assert.deepEqual(tscBuildArgs(["-p", "tsconfig.json"], { HF_SKIP_DTS: "1" }), [
    "-p",
    "tsconfig.json",
    "--noCheck",
    "--declaration",
    "false",
    "--declarationMap",
    "false",
  ]);
  assert.equal(
    tscBuildArgs(["--declaration-only", "-p", "tsconfig.json"], { HF_SKIP_DTS: "1" }),
    null,
  );
});

test("tsc-build.mjs emits JS without declarations when HF_SKIP_DTS=1 and emits both by default", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-tsc-build-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          declaration: true,
          outDir: "./dist",
          rootDir: "./src",
        },
        include: ["src/**/*"],
      }),
    );
    writeFileSync(join(dir, "src", "hello.ts"), "export const answer: number = 42;\n");

    execFileSync(process.execPath, [SCRIPT_PATH, "-p", join(dir, "tsconfig.json")], {
      cwd: dir,
      env: { ...process.env, HF_SKIP_DTS: "1" },
    });
    assert.equal(existsSync(join(dir, "dist", "hello.js")), true);
    assert.equal(existsSync(join(dir, "dist", "hello.d.ts")), false);

    rmSync(join(dir, "dist"), { recursive: true, force: true });
    execFileSync(process.execPath, [SCRIPT_PATH, "-p", join(dir, "tsconfig.json")], {
      cwd: dir,
      env: { ...process.env, HF_SKIP_DTS: "0" },
    });
    assert.equal(existsSync(join(dir, "dist", "hello.js")), true);
    assert.equal(existsSync(join(dir, "dist", "hello.d.ts")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime-only CI build jobs set HF_SKIP_DTS=1 while Build keeps full declarations", () => {
  const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  for (const jobId of [
    "edit-accuracy-cli",
    "edit-accuracy-cli-base",
    "smoke-global-install",
    "cli-smoke-required",
  ]) {
    const block = getJobBlock(ci, jobId);
    assert.match(block, /HF_SKIP_DTS:\s*"1"/, `${jobId} must set HF_SKIP_DTS: "1"`);
  }
  const buildBlock = getJobBlock(ci, "build");
  assert.doesNotMatch(buildBlock, /HF_SKIP_DTS/, "build job must keep full .d.ts generation");
});

test("Dockerfiles copy scripts/tsc-build.mjs before installing or building workspaces", () => {
  for (const rel of [
    "Dockerfile.test",
    "packages/gcp-cloud-run/Dockerfile",
    "examples/k8s-jobs/Dockerfile.example",
  ]) {
    const content = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.match(content, /COPY scripts\/tsc-build\.mjs/, `${rel} must copy scripts/tsc-build.mjs`);
  }
});
