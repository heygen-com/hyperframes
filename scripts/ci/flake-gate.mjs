#!/usr/bin/env node
// flake-gate.mjs --base <sha> [--list]: re-runs every package test file the PR adds or changes under CPU
// contention and fails on any failed run. --list only prints the files and sets the `any` step output.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const TEST_FILE = /^packages\/[^/]+\/.+\.(test|spec)\.(ts|tsx|mjs)$/;
const RETRY_ADDED =
  /^\+(?!\+\+).*(\bretry\s*:\s*(?:[1-9]|true)|\.retry\(\s*[1-9]|vi\.retryOnce|--retry\b)/m;

export function selectTestFiles(nameStatus) {
  const files = [];
  for (const line of nameStatus.split("\n").filter(Boolean)) {
    const [status, ...paths] = line.split("\t");
    if (status.startsWith("D")) continue;
    const file = paths.at(-1);
    if (TEST_FILE.test(file) && !file.includes("/node_modules/")) files.push(file);
  }
  return files;
}

export function addsRetry(patch) {
  return RETRY_ADDED.test(patch);
}

export function runnerFor(source) {
  if (/\bfrom\s+["']bun:test["']/.test(source)) return "bun";
  return /\bfrom\s+["']node:test["']/.test(source) ? "node" : "vitest";
}

// About 60 runs in total, between 2 and 10 per file; a render or browser integration file reruns at most twice.
export function runsFor(fileCount, integration = false) {
  const runs = Math.min(10, Math.max(2, Math.floor(60 / fileCount)));
  return integration ? Math.min(runs, INTEGRATION_RUNS) : runs;
}

const INTEGRATION_RUNS = 2;
// The job's 60 minutes less its setup; each file gets an equal share of what is left, and always one run.
export const RERUN_BUDGET_MS = 40 * 60_000;

// A run that hangs is a failing run, not a reason to wait for the job limit.
const RUN_TIMEOUT_MS = 120_000;

function git(...args) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

const MEDIA_USE = "packages/cli/src/media-use/";
const PRODUCER = "packages/producer/";

export function command(file) {
  const spec = runnerCommand(file);
  return file.startsWith(PRODUCER) ? inProducerLane(spec, file.slice(PRODUCER.length)) : spec;
}

// As packages/producer/scripts/run-test-lane.mjs runs it. An empty HYPERFRAMES_BROWSER_PATH leaves the engine its
// pinned headless shell, which BeginFrame capture needs (chromeHostCeiling.ts browserPathFromEnv takes it first).
function inProducerLane(spec, rel) {
  const lane = isProducerIntegration(rel) ? "integration" : "unit";
  const env = { ...spec.env, HYPERFRAMES_TEST_LANE: lane, HYPERFRAMES_BROWSER_PATH: "" };
  if (lane === "integration") return { ...spec, env };
  const noNetwork =
    spec.cwd === "." ? `./${PRODUCER}scripts/no-network.mjs` : "./scripts/no-network.mjs";
  if (spec.cmd === "bun" && spec.args[0] === "test")
    return { ...spec, env, args: ["test", "--preload", noNetwork, ...spec.args.slice(1)] };
  const nodeOptions = `${process.env.NODE_OPTIONS ?? ""} --import ${noNetwork}`.trim();
  return { ...spec, env: { ...env, NODE_OPTIONS: nodeOptions } };
}

function isProducerIntegration(rel) {
  return JSON.parse(readFileSync(`${PRODUCER}scripts/integration-tests.json`, "utf8")).includes(
    rel,
  );
}

export function isIntegration(file) {
  if (/\.integration\.(test|spec)\./.test(file)) return true;
  return file.startsWith(PRODUCER) && isProducerIntegration(file.slice(PRODUCER.length));
}

function runnerCommand(file) {
  const [, pkg, rel] = file.match(/^(packages\/[^/]+)\/(.+)$/);
  const runner = runnerFor(readFileSync(file, "utf8"));
  if (runner === "bun") return { cwd: pkg, cmd: "bun", args: ["test", rel], env: {} };
  if (runner === "node") return nodeCommand(file);
  return {
    cwd: pkg,
    cmd: "bun",
    args: ["x", "vitest", "run", "--maxWorkers=2", rel],
    env: {},
    vitest: true,
  };
}

// Same flags as the lanes that own these files: `test:skills` for media-use, `test:scripts` otherwise.
function nodeCommand(file) {
  const mediaUse = file.startsWith(MEDIA_USE);
  const env = mediaUse ? { HYPERFRAMES_MEDIA_HOME_REQUIRED: "1" } : {};
  const loader = mediaUse ? "./packages/cli/scripts/test-home.mjs" : "tsx";
  return { cwd: ".", cmd: "node", args: ["--import", loader, "--test", file], env };
}

// A vitest file outside the package's `include` has no lane that runs it, so there is nothing to re-run.
function isCollected(file) {
  const [, pkg, rel] = file.match(/^(packages\/[^/]+)\/(.+)$/);
  const list = spawnSync("bun", ["x", "vitest", "list", "--filesOnly", rel], {
    cwd: pkg,
    encoding: "utf8",
  });
  return list.stdout.includes(rel);
}

export function burnerCount() {
  return availableParallelism();
}

function startBurners() {
  return Array.from({ length: burnerCount() }, () =>
    spawn(process.execPath, ["-e", "for(;;);"], { stdio: "ignore" }),
  );
}

function runOnce({ cwd, cmd, args, env }) {
  const r = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 1 << 28,
    timeout: RUN_TIMEOUT_MS,
  });
  const timedOut =
    r.error?.code === "ETIMEDOUT" ? `timed out after ${RUN_TIMEOUT_MS / 1000}s\n` : "";
  return { ok: r.status === 0, output: `${timedOut}${r.stdout}${r.stderr}` };
}

export function verdictFor(failed, runs) {
  if (failed === 0) return "ok";
  return failed === runs ? "fails in the gate" : "flaky";
}

const CONFIG_AND_TESTS = [
  "packages/**/*.test.*",
  "packages/**/*.spec.*",
  "packages/**/vitest.config.*",
  "vitest.config.*",
  "vitest.workspace.*",
];

function prepareFile(file) {
  const spec = command(file);
  if (spec.vitest && !isCollected(file)) {
    console.log(`skipped: ${file}: not collected by the package's vitest config`);
    return null;
  }
  return () => runOnce(spec);
}

function runFile(file, runs, deadline, attempt, now) {
  let failed = 0;
  let ran = 0;
  while (ran < runs && (ran === 0 || now() < deadline)) {
    ran++;
    const { ok, output } = attempt();
    if (ok) continue;
    failed++;
    console.log(`::group::${file} run ${ran}/${runs} failed\n${output}\n::endgroup::`);
  }
  const cut = ran < runs ? `, stopped at its share of the time budget` : "";
  const verdict = verdictFor(failed, ran);
  console.log(`${verdict}: ${file}: ${ran - failed}/${ran} passed${cut}`);
  return failed === 0 ? [] : [`${file} (${verdict}, ${failed}/${ran} failed)`];
}

export function rerun(files, { prepare = prepareFile, now = Date.now } = {}) {
  console.log(`Re-running ${files.length} test file(s) under CPU contention`);
  const start = now();
  return files.flatMap((file, i) => {
    const attempt = prepare(file);
    if (!attempt) return [];
    const share = (RERUN_BUDGET_MS - (now() - start)) / (files.length - i);
    return runFile(file, runsFor(files.length, isIntegration(file)), now() + share, attempt, now);
  });
}

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

function rejectRetries(base) {
  if (!addsRetry(git("diff", "-M", "-U0", base, "HEAD", "--", ...CONFIG_AND_TESTS))) return;
  fail("This change adds a test retry. Retries hide flaky tests; fix the flake instead.");
}

function printList(files) {
  console.log(files.join("\n"));
  appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/null", `any=${files.length > 0}\n`);
}

const USAGE = "usage: flake-gate.mjs --base <sha> [--list]";

function options() {
  const flags = { base: { type: "string" }, list: { type: "boolean" }, help: { type: "boolean" } };
  let values;
  try {
    ({ values } = parseArgs({ args: process.argv.slice(2), options: flags, strict: true }));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exit(2);
  }
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!values.base) {
    console.error(`--base is required\n${USAGE}`);
    process.exit(2);
  }
  return values;
}

function main() {
  const { base: named, list } = options();
  const base = git("merge-base", named, "HEAD").trim();
  const files = selectTestFiles(git("diff", "-M", "--name-status", base, "HEAD", "--", "packages"));
  rejectRetries(base);
  if (list) return printList(files);
  const burners = startBurners();
  let failures;
  try {
    failures = rerun(files);
  } finally {
    for (const b of burners) b.kill();
  }
  if (failures.length > 0) fail(`Failing tests: ${failures.join(", ")}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
