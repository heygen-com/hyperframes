import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  classifyTestSource,
  discoverProducerTests,
  summarizeTests,
} from "./test-classification.mjs";
import {
  bunConcurrency,
  parseShardSpec,
  phaseOf,
  runBunTests,
  selectShard,
} from "./run-test-lane.mjs";

describe("producer test classification", () => {
  it("keeps the integration list out of the selection logic the reachability check pins", () => {
    const logic = readFileSync(new URL("./test-classification.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(logic, /["'][^"']*\/[^"']*\.test\.tsx?["']/);
    const listed = JSON.parse(
      readFileSync(new URL("./integration-tests.json", import.meta.url), "utf8"),
    );
    assert.equal(new Set(listed).size, listed.length);
  });

  it("classifies each supported runner into one lane", () => {
    assert.deepEqual(classifyTestSource("src/a.test.ts", 'import { it } from "bun:test";'), {
      file: "src/a.test.ts",
      runner: "bun",
      lane: "unit",
    });
    assert.deepEqual(
      classifyTestSource(
        "src/a.test.ts",
        'import { it } from "vitest";',
        new Set(["src/a.test.ts"]),
      ),
      { file: "src/a.test.ts", runner: "vitest", lane: "integration" },
    );
  });

  it("rejects missing and ambiguous runner imports", () => {
    assert.throws(() => classifyTestSource("src/a.test.ts", "export {};"), /neither runner/);
    assert.throws(
      () =>
        classifyTestSource(
          "src/a.test.ts",
          'import { it } from "bun:test"; import { expect } from "vitest";',
        ),
      /both bun:test and vitest/,
    );
  });

  it("classifies every current source test exactly once", () => {
    const tests = discoverProducerTests();
    assert.equal(new Set(tests.map((test) => test.file)).size, tests.length);
    const summary = summarizeTests(tests);
    assert.ok(summary.total > 0);
    assert.equal(
      summary.unit.bun + summary.unit.vitest + summary.integration.bun + summary.integration.vitest,
      summary.total,
    );
  });

  it("keeps the real-media natural-duration compiler test in the integration lane", () => {
    const test = discoverProducerTests().find(
      ({ file }) => file === "src/services/htmlCompiler.naturalDuration.test.ts",
    );
    assert.deepEqual(test, {
      file: "src/services/htmlCompiler.naturalDuration.test.ts",
      runner: "bun",
      lane: "integration",
    });
  });
});

it("runs every *.integration.test.ts in the integration lane, where sockets and real renders are allowed", () => {
  const stray = discoverProducerTests().filter(
    ({ file, lane }) => file.endsWith(".integration.test.ts") && lane !== "integration",
  );
  assert.deepEqual(
    stray.map(({ file }) => file),
    [],
    "add each to scripts/integration-tests.json",
  );
});

it("selects the distributed smoke and playback parity tests as integration tests", () => {
  const files = [
    "tests/distributed/_smoke/webm-concat-copy.test.ts",
    "tests/playback-rate-av-parity/playback-rate-av-parity.test.ts",
  ];
  const selected = discoverProducerTests().filter((entry) => files.includes(entry.file));
  assert.deepEqual(
    selected,
    files.map((file) => ({ file, runner: "bun", lane: "integration" })),
  );
});

// fails without the fix: run-test-lane.mjs had no shard partitioning or validation.
it("partitions every producer integration test across 3 balanced shards exactly once", () => {
  const integration = discoverProducerTests().filter((entry) => entry.lane === "integration");
  const shards = ["1/3", "2/3", "3/3"].map((spec) => selectShard(integration, spec));
  const seen = shards.flatMap((shard) => shard.map((entry) => entry.file)).sort();
  const expected = integration.map((entry) => entry.file).sort();
  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, expected.length);
  for (const shard of shards) assert.ok(shard.length > 0);
  assert.deepEqual(selectShard(integration, ""), integration);
  assert.throws(() => parseShardSpec("0/3"), /Invalid shard/);
  assert.throws(() => parseShardSpec("4/3"), /Invalid shard/);
  assert.throws(() => parseShardSpec("abc"), /Invalid shard/);
});

// fails without the fix: single-bucket selectShard stacked serial bun/alone work onto one shard,
// and run-test-lane.mjs had no concurrent bun process pool or phase-balanced sharding.
it("balances shared, alone, and bun phases independently across shards", () => {
  const integration = discoverProducerTests().filter((entry) => entry.lane === "integration");
  const shards = ["1/3", "2/3", "3/3"].map((spec) => selectShard(integration, spec));
  const weights = JSON.parse(
    readFileSync(new URL("./integration-shard-weights.json", import.meta.url), "utf8"),
  );
  const weightOf = (entry) =>
    Object.hasOwn(weights, entry.file)
      ? weights[entry.file]
      : entry.runner === "vitest"
        ? phaseOf(entry) === "alone"
          ? 6
          : 3
        : 2;

  for (const phase of ["shared", "alone", "bun"]) {
    const totals = shards.map((shard) =>
      shard
        .filter((entry) => phaseOf(entry) === phase)
        .reduce((sum, entry) => sum + weightOf(entry), 0),
    );
    const spread = Math.max(...totals) - Math.min(...totals);
    assert.ok(
      spread <= 30,
      `expected ${phase} shard totals to be balanced within 30s, got [${totals.join(", ")}]`,
    );
  }
});

it("resolves bounded bun concurrency defaults and validates overrides", () => {
  assert.equal(bunConcurrency("integration", {}, 4), 2);
  assert.equal(bunConcurrency("integration", {}, 1), 1);
  assert.equal(bunConcurrency("unit", {}, 8), 4);
  assert.equal(bunConcurrency("unit", {}, 2), 2);
  assert.equal(bunConcurrency("integration", { PRODUCER_BUN_CONCURRENCY: "3" }, 4), 3);
  assert.throws(() => bunConcurrency("integration", { PRODUCER_BUN_CONCURRENCY: "0" }, 4));
  assert.throws(() => bunConcurrency("unit", { PRODUCER_BUN_CONCURRENCY: "abc" }, 4));
});

it("runs bun test files concurrently in longest-first order and stops launching after a failure", async () => {
  const tests = [
    { file: "a.test.ts", runner: "bun", lane: "integration" },
    { file: "b.test.ts", runner: "bun", lane: "integration" },
    { file: "c.test.ts", runner: "bun", lane: "integration" },
    { file: "d.test.ts", runner: "bun", lane: "integration" },
  ];
  const weights = { "a.test.ts": 1, "b.test.ts": 30, "c.test.ts": 20, "d.test.ts": 10 };
  const started = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const output = [];

  const exitCode = await runBunTests("integration", tests, {
    concurrency: 2,
    weights,
    write: (chunk) => output.push(chunk),
    runOne: async (file) => {
      started.push(file);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((done) => setImmediate(done));
      inFlight -= 1;
      return { status: 0, output: `done:${file}\n` };
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(maxInFlight, 2);
  assert.deepEqual(started, ["b.test.ts", "c.test.ts", "d.test.ts", "a.test.ts"]);
  assert.equal(output.length, 4);

  const launchedOnFail = [];
  const failCode = await runBunTests("integration", tests, {
    concurrency: 2,
    weights,
    write: () => {},
    runOne: async (file) => {
      launchedOnFail.push(file);
      await new Promise((done) => setImmediate(done));
      return { status: file === "b.test.ts" ? 1 : 0, output: "" };
    },
  });
  assert.equal(failCode, 1);
  assert.deepEqual(launchedOnFail, ["b.test.ts", "c.test.ts"]);
});
