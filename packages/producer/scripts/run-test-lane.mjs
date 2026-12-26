import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverProducerTests, PRODUCER_ROOT } from "./test-classification.mjs";

const SHARD_WEIGHTS = JSON.parse(
  readFileSync(new URL("./integration-shard-weights.json", import.meta.url), "utf8"),
);

export const runsAlone = (file) =>
  /(^|\/)blur(Differential|Chunks)[^/]*\.integration\.test\.ts$/.test(file);

export function phaseOf(test) {
  if (test.runner === "bun") return "bun";
  return runsAlone(test.file) ? "alone" : "shared";
}

export function parseShardSpec(raw) {
  if (!raw) return null;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw);
  const index = match ? Number(match[1]) : 0;
  const total = match ? Number(match[2]) : 0;
  if (!index || !total || index > total) {
    throw new Error(`Invalid shard "${raw}": expected <1..N>/<N>`);
  }
  return { index, total };
}

export function bunConcurrency(lane, env = process.env, cpus = availableParallelism()) {
  const raw = env.PRODUCER_BUN_CONCURRENCY?.trim();
  if (raw) {
    if (!/^[1-9]\d*$/.test(raw)) {
      throw new Error(`Invalid PRODUCER_BUN_CONCURRENCY "${raw}": expected a positive integer`);
    }
    return Number(raw);
  }
  const cap = lane === "integration" ? 2 : 4;
  return Math.min(cap, Math.max(1, cpus));
}

function weightOf(test, weights) {
  if (Object.hasOwn(weights, test.file)) return weights[test.file];
  if (test.runner === "vitest") return runsAlone(test.file) ? 6 : 3;
  return 2;
}

function packPhase(tests, total, weights, startOffset) {
  const buckets = Array.from({ length: total }, () => []);
  const totals = Array.from({ length: total }, () => 0);
  const ordered = [...tests].sort(
    (left, right) =>
      weightOf(right, weights) - weightOf(left, weights) || left.file.localeCompare(right.file),
  );
  for (const test of ordered) {
    let minIndex = startOffset % total;
    for (let step = 1; step < total; step += 1) {
      const candidate = (startOffset + step) % total;
      if (totals[candidate] < totals[minIndex]) minIndex = candidate;
    }
    buckets[minIndex].push(test);
    totals[minIndex] += weightOf(test, weights);
  }
  return buckets;
}

export function selectShard(tests, shardSpec, weights = SHARD_WEIGHTS) {
  const parsed = parseShardSpec(shardSpec);
  if (!parsed) return tests;
  const phases = ["shared", "alone", "bun"];
  const selected = [];
  for (let phaseIndex = 0; phaseIndex < phases.length; phaseIndex += 1) {
    const phase = phases[phaseIndex];
    const phaseTests = tests.filter((test) => phaseOf(test) === phase);
    const buckets = packPhase(phaseTests, parsed.total, weights, phaseIndex);
    selected.push(...buckets[parsed.index - 1]);
  }
  return selected.sort((left, right) => left.file.localeCompare(right.file));
}

function readLane(lane) {
  if (lane === "unit" || lane === "integration") return lane;
  throw new Error(
    "Usage: node scripts/run-test-lane.mjs <unit|integration> [bun|vitest] [--shard=i/n]",
  );
}

function readRunner(runner) {
  if (!runner || runner === "bun" || runner === "vitest") return runner;
  throw new Error(`Unknown test runner: ${runner}`);
}

function parseCliArgs(argv) {
  const shardArg = argv.find((arg) => arg.startsWith("--shard=")) ?? "";
  const [lane, requestedRunner] = argv.filter((arg) => !arg.startsWith("--shard="));
  return {
    lane: readLane(lane),
    requestedRunner: readRunner(requestedRunner),
    shard: shardArg.slice("--shard=".length) || process.env.PRODUCER_TEST_SHARD?.trim() || "",
  };
}

function runCommand(lane, args, env = {}) {
  const result = spawnSync("bun", args, {
    cwd: PRODUCER_ROOT,
    env: { ...process.env, HYPERFRAMES_TEST_LANE: lane, ...env },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function spawnBufferedBunTest(lane, args, env = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const child = spawn("bun", args, {
      cwd: PRODUCER_ROOT,
      env: { ...process.env, HYPERFRAMES_TEST_LANE: lane, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk) => chunks.push(chunk));
    child.stderr?.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({
        status: code ?? (signal ? 1 : 0),
        output: Buffer.concat(chunks),
      });
    });
  });
}

export async function runBunTests(lane, tests, options = {}) {
  if (tests.length === 0) return 0;
  const weights = options.weights ?? SHARD_WEIGHTS;
  const concurrency = Math.max(1, options.concurrency ?? bunConcurrency(lane));
  const preload = options.preload ?? [];
  const ordered = [...tests].sort(
    (left, right) =>
      weightOf(right, weights) - weightOf(left, weights) || left.file.localeCompare(right.file),
  );
  if (!options.runOne && (concurrency === 1 || ordered.length === 1)) {
    for (const test of ordered) {
      runCommand(lane, ["test", ...preload, test.file]);
    }
    return 0;
  }
  const write = options.write ?? ((chunk) => process.stdout.write(chunk));
  const runOne =
    options.runOne ?? ((file) => spawnBufferedBunTest(lane, ["test", ...preload, file]));

  let nextIndex = 0;
  let failureCode = 0;
  const worker = async () => {
    while (failureCode === 0) {
      const current = ordered[nextIndex];
      nextIndex += 1;
      if (!current) return;
      const result = await runOne(current.file);
      if (result.output && result.output.length > 0) write(result.output);
      if (result.status !== 0 && failureCode === 0) {
        failureCode = result.status;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ordered.length) }, worker));
  return failureCode;
}

async function main() {
  const { lane, requestedRunner, shard } = parseCliArgs(process.argv.slice(2));
  const laneTests = discoverProducerTests().filter(
    (test) => test.lane === lane && (!requestedRunner || test.runner === requestedRunner),
  );
  const tests = selectShard(laneTests, shard);
  const noNetwork = new URL("./no-network.mjs", import.meta.url);
  const unit = lane === "unit";
  const vitestFiles = tests.filter((test) => test.runner === "vitest").map((test) => test.file);
  const vitestEnv = unit
    ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${noNetwork.href}`.trim() }
    : {};
  // Files that start many Chromes at once run alone, after the rest and one file at a time: next to
  // them, the Chrome node-count assertions in coreRuntimeBrowser.test.ts see a different
  // garbage-collection schedule.
  const shared = vitestFiles.filter((file) => !runsAlone(file));
  const alone = vitestFiles.filter(runsAlone);
  if (shared.length > 0) runCommand(lane, ["x", "vitest", "run", ...shared], vitestEnv);
  if (alone.length > 0)
    runCommand(lane, ["x", "vitest", "run", "--no-file-parallelism", ...alone], vitestEnv);

  // Bun's mock.module registry is process-global. Run each file in a fresh
  // process so mocks from one source test cannot mutate another test's imports.
  const bunTests = tests.filter((entry) => entry.runner === "bun");
  const bunExit = await runBunTests(lane, bunTests, {
    preload: unit ? ["--preload", fileURLToPath(noNetwork)] : [],
  });
  if (bunExit !== 0) process.exit(bunExit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
