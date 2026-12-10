import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCliArgs, parseShard, partitionLaneTests, runsAlone } from "./run-test-lane.mjs";
import { discoverProducerTests } from "./test-classification.mjs";

describe("producer test lane sharding", () => {
  it("parses valid shard specs and rejects invalid ones", () => {
    assert.deepEqual(parseShard(undefined), { index: 1, total: 1 });
    assert.deepEqual(parseShard(""), { index: 1, total: 1 });
    assert.deepEqual(parseShard("2/4"), { index: 2, total: 4 });
    for (const bad of ["0/4", "5/4", "1/0", "1", "a/b", "-1/2", "1.5/2"]) {
      assert.throws(() => parseShard(bad), /Invalid shard/);
    }
  });

  it("parses lane, optional runner, and shard from CLI args or env", () => {
    assert.deepEqual(parseCliArgs(["integration", "--shard=2/4"], {}), {
      lane: "integration",
      requestedRunner: undefined,
      shard: { index: 2, total: 4 },
    });
    assert.deepEqual(parseCliArgs(["unit", "bun"], { HYPERFRAMES_TEST_SHARD: "1/2" }), {
      lane: "unit",
      requestedRunner: "bun",
      shard: { index: 1, total: 2 },
    });
    assert.deepEqual(
      parseCliArgs(["integration", "--shard=3/4"], { HYPERFRAMES_TEST_SHARD: "1/2" }),
      {
        lane: "integration",
        requestedRunner: undefined,
        shard: { index: 3, total: 4 },
      },
    );
    assert.throws(() => parseCliArgs(["bad"], {}), /Usage:/);
    assert.throws(() => parseCliArgs(["unit", "--bogus"], {}), /Unknown argument/);
  });

  it("partitions every integration test into exactly one shard across 1/4..4/4", () => {
    const integration = discoverProducerTests().filter((entry) => entry.lane === "integration");
    const seen = [];
    const seenAlone = [];
    for (let index = 1; index <= 4; index += 1) {
      const part = partitionLaneTests(integration, { index, total: 4 });
      assert.ok(part.shared.every((file) => !runsAlone(file)));
      assert.ok(part.alone.every((file) => runsAlone(file)));
      seen.push(...part.shared, ...part.alone, ...part.bun);
      seenAlone.push(part.alone.length);
    }
    assert.equal(new Set(seen).size, seen.length, "shards must be pairwise disjoint");
    assert.deepEqual(
      [...seen].sort(),
      integration.map((entry) => entry.file).sort(),
      "shard union must equal the full integration lane",
    );
    assert.ok(
      Math.max(...seenAlone) - Math.min(...seenAlone) <= 1,
      "alone files must balance across shards",
    );
  });

  it("returns the full lane unchanged when shard is 1/1", () => {
    const unit = discoverProducerTests().filter((entry) => entry.lane === "unit");
    const part = partitionLaneTests(unit, { index: 1, total: 1 });
    assert.deepEqual(
      [...part.shared, ...part.alone, ...part.bun].sort(),
      unit.map((entry) => entry.file).sort(),
    );
  });
});
