import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverProducerTests, PRODUCER_ROOT } from "./test-classification.mjs";

const SHARD_WEIGHTS = JSON.parse(
  readFileSync(new URL("./integration-shard-weights.json", import.meta.url), "utf8"),
);

export const runsAlone = (file) =>
  /(^|\/)blur(Differential|Chunks)[^/]*\.integration\.test\.ts$/.test(file);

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

function weightOf(test, weights) {
  if (Object.hasOwn(weights, test.file)) return weights[test.file];
  if (test.runner === "vitest") return runsAlone(test.file) ? 6 : 3;
  return 2;
}

export function selectShard(tests, shardSpec, weights = SHARD_WEIGHTS) {
  const parsed = parseShardSpec(shardSpec);
  if (!parsed) return tests;
  const buckets = Array.from({ length: parsed.total }, () => []);
  const totals = Array.from({ length: parsed.total }, () => 0);
  const ordered = [...tests].sort(
    (left, right) =>
      weightOf(right, weights) - weightOf(left, weights) || left.file.localeCompare(right.file),
  );
  for (const test of ordered) {
    let minIndex = 0;
    for (let i = 1; i < parsed.total; i += 1) {
      if (totals[i] < totals[minIndex]) minIndex = i;
    }
    buckets[minIndex].push(test);
    totals[minIndex] += weightOf(test, weights);
  }
  return buckets[parsed.index - 1].sort((left, right) => left.file.localeCompare(right.file));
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

function main() {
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
  for (const test of tests.filter((entry) => entry.runner === "bun")) {
    runCommand(lane, ["test", ...(unit ? ["--preload", fileURLToPath(noNetwork)] : []), test.file]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
