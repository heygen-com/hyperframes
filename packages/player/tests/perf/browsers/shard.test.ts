import { describe, expect, it } from "vitest";
import { parseShard, sliceForShard } from "./shard.ts";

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
    const fixtures = [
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
    const shards = [1, 2, 3].map((index) => sliceForShard(fixtures, { index, total: 3 }));
    expect(shards.map((s) => s.length)).toEqual([3, 3, 3]);
    const combined = shards.flat();
    expect(combined.length).toBe(fixtures.length);
    expect([...combined].sort()).toEqual([...fixtures].sort());
    expect(new Set(combined).size).toBe(fixtures.length);
  });

  it("returns all items unchanged when unsharded or total is 1", () => {
    const items = ["a", "b", "c"];
    expect(sliceForShard(items, null)).toEqual(items);
    expect(sliceForShard(items, { index: 1, total: 1 })).toEqual(items);
  });
});
