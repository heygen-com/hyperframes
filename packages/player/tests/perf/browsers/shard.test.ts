import { describe, expect, it } from "vitest";
import { CONTROLS, parseShard, selectControlsForShard, sliceForShard } from "./shard.ts";

const ALL_HEAVY_FIXTURES = [
  "10-video-grid",
  "gsap-heavy",
  "heavy-16x1080",
  "heavy-4k",
  "heavy-alpha-hevc",
  "heavy-alpha-webm",
  "heavy-fx",
  "heavy-long-gsap",
  "heavy-subcomp-audio",
];

describe("player-safari browser bench sharding", () => {
  it("parses valid 1-based shard specs and rejects invalid ones", () => {
    expect(parseShard("1/3")).toEqual({ index: 1, total: 3 });
    expect(parseShard("3/3")).toEqual({ index: 3, total: 3 });
    expect(parseShard(" 2/4 ")).toEqual({ index: 2, total: 4 });
    for (const bad of ["", "0/3", "4/3", "1/0", "-1/3", "a/3", "1/3/4", "1.5/3"]) {
      expect(() => parseShard(bad), bad).toThrow(/Invalid --shard/);
    }
  });

  it("partitions fixtures across all shards with complete coverage and zero overlap", () => {
    const shards = [1, 2, 3].map((index) => sliceForShard(ALL_HEAVY_FIXTURES, { index, total: 3 }));
    expect(shards.map((s) => s.length)).toEqual([3, 3, 3]);
    const combined = shards.flat();
    expect(combined.length).toBe(ALL_HEAVY_FIXTURES.length);
    expect([...combined].sort()).toEqual([...ALL_HEAVY_FIXTURES].sort());
    expect(new Set(combined).size).toBe(ALL_HEAVY_FIXTURES.length);
  });

  // fails without the fix: sharding controls independently split 16x1080 and alpha-webm from their films.
  it("co-locates every decoder control on the same shard as its paired film with full coverage", () => {
    const shardPlans = [1, 2, 3].map((index) => {
      const shard = { index, total: 3 };
      const fixtures = sliceForShard(ALL_HEAVY_FIXTURES, shard);
      const controls = selectControlsForShard(CONTROLS, fixtures, shard, ALL_HEAVY_FIXTURES);
      return { index, fixtures, controls };
    });
    const allAssignedControls = shardPlans.flatMap((plan) => plan.controls.map((c) => c.name));
    expect(allAssignedControls.length).toBe(CONTROLS.length);
    expect([...allAssignedControls].sort()).toEqual(CONTROLS.map((c) => c.name).sort());

    for (const control of CONTROLS) {
      const owner = shardPlans.find((plan) => plan.controls.some((c) => c.name === control.name));
      expect(owner, `control ${control.name} must be assigned to a shard`).toBeDefined();
      expect(
        owner!.fixtures.includes(control.fixture),
        `control ${control.name} must share shard ${owner!.index} with ${control.fixture}`,
      ).toBe(true);
    }
  });

  it("returns all items unchanged when unsharded or total is 1", () => {
    const items = ["a", "b", "c"];
    expect(sliceForShard(items, null)).toEqual(items);
    expect(sliceForShard(items, { index: 1, total: 1 })).toEqual(items);
    expect(selectControlsForShard(CONTROLS, ["heavy-4k"], null, ["heavy-4k"])).toEqual(CONTROLS);
  });
});
