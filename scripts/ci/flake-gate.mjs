#!/usr/bin/env node
// flake-gate.mjs --base <sha> [--list]: re-runs every package test file the PR adds or changes under CPU
// contention and fails on any failed run. --list prints the files and sets step outputs for checkout/setup.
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

// A run that hangs is a failing run, not a reason to wait for the job limit. The CLI's history tests take about
// 100 s here when nothing is wrong.
const RUN_TIMEOUT_MS = 240_000;
const KILL_GRACE_MS = 2_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function git(...args) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

const MEDIA_USE = "packages/cli/src/media-use/";
const PRODUCER = "packages/producer/";

// Packages whose CI test jobs need neither LFS fixtures nor browser/engine/OpenCV setup.
const BROWSER_FREE_PACKAGES = new Set([
  "core",
  "studio",
  "studio-server",
  "aws-lambda",
  "gcp-cloud-run",
  "lint",
  "parsers",
  "sdk",
  "sdk-playground",
  "shader-transitions",
  "inspector",
  "share",
]);

const ALL_NEEDS = {
  lfs: true,
  chrome: true,
  engine: true,
  headless_shell: true,
  pinned_headless_shell: true,
  puppeteer_chrome: true,
  opencv: true,
};

export function workspaceNeeds(files) {
  const needs = {
    lfs: false,
    chrome: false,
    engine: false,
    headless_shell: false,
    pinned_headless_shell: false,
    puppeteer_chrome: false,
    opencv: false,
  };
  for (const file of files) {
    const pkg = file.match(/^packages\/([^/]+)\//)?.[1];
    if (!pkg) return { ...ALL_NEEDS };
    if (BROWSER_FREE_PACKAGES.has(pkg)) continue;
    if (pkg === "player") {
      needs.chrome = true;
    } else if (pkg === "engine") {
      needs.lfs = true;
      needs.chrome = true;
      needs.engine = true;
      needs.headless_shell = true;
      needs.pinned_headless_shell = true;
    } else if (pkg === "cli") {
      needs.lfs = true;
      needs.chrome = true;
      needs.engine = true;
      needs.headless_shell = true;
      needs.pinned_headless_shell = true;
      needs.puppeteer_chrome = true;
      needs.opencv = true;
    } else if (pkg === "producer") {
      needs.lfs = true;
      needs.chrome = true;
      needs.engine = true;
      needs.headless_shell = true;
      needs.pinned_headless_shell = true;
      if (isIntegration(file)) needs.puppeteer_chrome = true;
    } else {
      return { ...ALL_NEEDS };
    }
  }
  return needs;
}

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
  const noNetwork = "./scripts/no-network.mjs";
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
    rel,
  };
}

// Same flags as the lanes that own these files: `test:skills` for media-use, `test:scripts` otherwise.
function nodeCommand(file) {
  const mediaUse = file.startsWith(MEDIA_USE);
  const env = mediaUse ? { HYPERFRAMES_MEDIA_HOME_REQUIRED: "1" } : {};
  const loader = mediaUse ? "./packages/cli/scripts/test-home.mjs" : "tsx";
  return { cwd: ".", cmd: "node", args: ["--import", loader, "--test", file], env };
}

// Batch vitest collection per package so it runs once before CPU burners start.
export function collectedInPackage(pkg, rels) {
  const list = spawnSync("bun", ["x", "vitest", "list", "--filesOnly", ...rels], {
    cwd: pkg,
    encoding: "utf8",
  });
  if (list.error || list.status !== 0) {
    const reason = list.error?.message ?? list.signal ?? `exit ${list.status}`;
    throw new Error(`vitest list failed in ${pkg} (${reason})\n${list.stderr ?? ""}`);
  }
  const listed = new Set(
    list.stdout
      .split("\n")
      .map((line) =>
        line
          .trim()
          .replace(/^\[[^\]]+\]\s+/, "")
          .replaceAll("\\", "/"),
      )
      .filter(Boolean),
  );
  const matched = new Set();
  for (const rel of rels) {
    for (const entry of listed) {
      if (entry === rel || entry.endsWith(`/${rel}`)) {
        matched.add(rel);
        break;
      }
    }
  }
  return matched;
}

export function burnerCount() {
  return availableParallelism();
}

function startBurners() {
  return Array.from({ length: burnerCount() }, () =>
    spawn(process.execPath, ["-e", "for(;;);"], { stdio: "ignore" }),
  );
}

function killGroup(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // Process already exited.
  }
}

export function runOnce(
  { cwd, cmd, args, env },
  { timeoutMs = RUN_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS } = {},
) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let bytes = 0;
    const onData = (chunk) => {
      if (bytes >= MAX_OUTPUT_BYTES) return;
      const room = MAX_OUTPUT_BYTES - bytes;
      chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      bytes += Math.min(chunk.length, room);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    let timedOut = false;
    let killTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child, "SIGKILL"), killGraceMs);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    let settled = false;
    const finish = (ok, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const prefix = timedOut ? `timed out after ${timeoutMs / 1000}s\n` : "";
      resolve({
        ok: !timedOut && ok,
        output: `${prefix}${extra}${Buffer.concat(chunks).toString("utf8")}`,
      });
    };
    child.on("error", (err) => finish(false, `${err.message}\n`));
    child.on("close", (code) => finish(code === 0));
  });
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

export function prepareFiles(files) {
  const specs = files.map((file) => ({ file, spec: command(file) }));
  const vitestByPkg = new Map();
  for (const { spec } of specs) {
    if (!spec.vitest) continue;
    const rels = vitestByPkg.get(spec.cwd) ?? [];
    rels.push(spec.rel);
    vitestByPkg.set(spec.cwd, rels);
  }
  const collectedByPkg = new Map();
  for (const [pkg, rels] of vitestByPkg) {
    collectedByPkg.set(pkg, collectedInPackage(pkg, rels));
  }
  const attempts = new Map();
  for (const { file, spec } of specs) {
    if (spec.vitest && !collectedByPkg.get(spec.cwd)?.has(spec.rel)) {
      console.log(`skipped: ${file}: not collected by the package's vitest config`);
      attempts.set(file, null);
    } else {
      attempts.set(file, () => runOnce(spec));
    }
  }
  return attempts;
}

async function runFile(file, runs, deadline, attempt, now) {
  let failed = 0;
  let ran = 0;
  const logs = [];
  while (ran < runs && (ran === 0 || now() < deadline)) {
    ran++;
    const { ok, output } = await attempt();
    if (ok) continue;
    failed++;
    logs.push(`::group::${file} run ${ran}/${runs} failed\n${output}\n::endgroup::`);
  }
  const cut = ran < runs ? `, stopped at its share of the time budget` : "";
  const verdict = verdictFor(failed, ran);
  logs.push(`${verdict}: ${file}: ${ran - failed}/${ran} passed${cut}`);
  console.log(logs.join("\n"));
  return failed === 0 ? null : `${file} (${verdict}, ${failed}/${ran} failed)`;
}

export async function rerun(files, { prepare, now = Date.now, concurrency = burnerCount() } = {}) {
  const preparedMap = prepare ? null : prepareFiles(files);
  const items = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const attempt = prepare ? prepare(file) : preparedMap.get(file);
    if (attempt) items.push({ index, file, attempt, integration: isIntegration(file) });
  }
  console.log(`Re-running ${files.length} test file(s) under CPU contention`);
  const start = now();
  const failuresByIndex = new Map();
  let remaining = items.length;

  const runBatch = async (batch, poolSize) => {
    let cursor = 0;
    let batchRemaining = batch.length;
    const workers = Array.from({ length: Math.min(poolSize, batch.length) }, async () => {
      while (cursor < batch.length) {
        const item = batch[cursor++];
        const active = Math.min(poolSize, batchRemaining);
        const share = Math.max(0, ((RERUN_BUDGET_MS - (now() - start)) * active) / remaining);
        const failure = await runFile(
          item.file,
          runsFor(files.length, item.integration),
          now() + share,
          item.attempt,
          now,
        );
        batchRemaining--;
        remaining--;
        if (failure) failuresByIndex.set(item.index, failure);
      }
    });
    await Promise.all(workers);
  };

  // Distinct unit files run concurrently (each file's own runs stay sequential); heavy browser/render
  // integration files stay serial so they do not OOM each other on a 4-CPU runner.
  const unit = items.filter((item) => !item.integration);
  const integration = items.filter((item) => item.integration);
  if (unit.length) await runBatch(unit, Math.max(1, concurrency));
  if (integration.length) await runBatch(integration, 1);

  return files.flatMap((_, i) => (failuresByIndex.has(i) ? [failuresByIndex.get(i)] : []));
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
  const needs = workspaceNeeds(files);
  const lines = [`any=${files.length > 0}`, ...Object.entries(needs).map(([k, v]) => `${k}=${v}`)];
  appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/null", `${lines.join("\n")}\n`);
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

async function main() {
  const { base: named, list } = options();
  const base = git("merge-base", named, "HEAD").trim();
  const files = selectTestFiles(git("diff", "-M", "--name-status", base, "HEAD", "--", "packages"));
  rejectRetries(base);
  if (list) return printList(files);
  const prepared = prepareFiles(files);
  if (![...prepared.values()].some(Boolean)) return;
  const burners = startBurners();
  let failures;
  try {
    failures = await rerun(files, { prepare: (file) => prepared.get(file) });
  } finally {
    for (const b of burners) b.kill();
  }
  if (failures.length > 0) fail(`Failing tests: ${failures.join(", ")}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
