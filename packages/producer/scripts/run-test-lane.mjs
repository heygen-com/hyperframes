import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverProducerTests, PRODUCER_ROOT } from "./test-classification.mjs";

const USAGE =
  "Usage: node scripts/run-test-lane.mjs <unit|integration> [bun|vitest] [--shard=<index>/<total>]";

// Files that start many Chromes at once run alone, after the rest and one file at a time: next to
// them, the Chrome node-count assertions in coreRuntimeBrowser.test.ts see a different
// garbage-collection schedule.
export const runsAlone = (file) =>
  /(^|\/)blur(Differential|Chunks)[^/]*\.integration\.test\.ts$/.test(file);

export function parseShard(raw) {
  if (raw === undefined || raw === "") return { index: 1, total: 1 };
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(raw).trim());
  if (!match) throw new Error(`Invalid shard "${raw}": expected <index>/<total> (e.g. 1/4)`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (index > total) {
    throw new Error(`Invalid shard "${raw}": index ${index} exceeds total ${total}`);
  }
  return { index, total };
}

function selectShard(items, shard) {
  if (shard.total === 1) return items;
  return items.filter((_, position) => position % shard.total === shard.index - 1);
}

// Partition each execution bucket round-robin so every file runs in exactly one shard and
// heavy blur* files stay spread evenly across shards.
export function partitionLaneTests(tests, shard = { index: 1, total: 1 }) {
  const vitestFiles = tests.filter((test) => test.runner === "vitest").map((test) => test.file);
  const bunFiles = tests.filter((test) => test.runner === "bun").map((test) => test.file);
  return {
    shared: selectShard(
      vitestFiles.filter((file) => !runsAlone(file)),
      shard,
    ),
    alone: selectShard(vitestFiles.filter(runsAlone), shard),
    bun: selectShard(bunFiles, shard),
  };
}

export function parseCliArgs(argv, env = process.env) {
  const lane = argv[0];
  if (lane !== "unit" && lane !== "integration") throw new Error(USAGE);
  let requestedRunner;
  let shardRaw = env.HYPERFRAMES_TEST_SHARD;
  for (const arg of argv.slice(1)) {
    if (arg === "--") continue;
    if (arg.startsWith("--shard=")) {
      shardRaw = arg.slice("--shard=".length);
    } else if (arg === "bun" || arg === "vitest") {
      if (requestedRunner) throw new Error(`Duplicate test runner: ${arg}`);
      requestedRunner = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}. ${USAGE}`);
    }
  }
  return { lane, requestedRunner, shard: parseShard(shardRaw) };
}

function main() {
  const { lane, requestedRunner, shard } = parseCliArgs(process.argv.slice(2));
  const tests = discoverProducerTests().filter(
    (test) => test.lane === lane && (!requestedRunner || test.runner === requestedRunner),
  );
  const { shared, alone, bun } = partitionLaneTests(tests, shard);

  const noNetwork = new URL("./no-network.mjs", import.meta.url);
  const unit = lane === "unit";

  function run(args, env = {}) {
    const result = spawnSync("bun", args, {
      cwd: PRODUCER_ROOT,
      env: { ...process.env, HYPERFRAMES_TEST_LANE: lane, ...env },
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }

  const vitestEnv = unit
    ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${noNetwork.href}`.trim() }
    : {};
  if (shared.length > 0) run(["x", "vitest", "run", ...shared], vitestEnv);
  if (alone.length > 0) run(["x", "vitest", "run", "--no-file-parallelism", ...alone], vitestEnv);

  // Bun's mock.module registry is process-global. Run each file in a fresh
  // process so mocks from one source test cannot mutate another test's imports.
  for (const file of bun) {
    run(["test", ...(unit ? ["--preload", fileURLToPath(noNetwork)] : []), file]);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
