import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createVitest, type TestSpecification, type Vitest } from "vitest/node";
import { CliTimeSequencer, cliSeconds, fileId } from "../scripts/cliShards.js";

const ROOT = resolve(import.meta.dirname, "..");
const SHARDS = 3;

const spec = (id: string, oneAtATime: boolean, groupOrder = oneAtATime ? 2 : 1) =>
  ({
    moduleId: resolve(ROOT, id),
    project: { config: { fileParallelism: !oneAtATime, sequence: { groupOrder } } },
  }) as unknown as TestSpecification;

const sequencer = (config: object) =>
  new CliTimeSequencer({
    config: { root: ROOT, sequence: {}, ...config },
  } as unknown as Vitest);

const idsOf = (files: TestSpecification[]) => files.map((f) => fileId(ROOT, f.moduleId)).sort();

describe("CliTimeSequencer", () => {
  // fails without the fix: default Vitest sharding puts ~500s of unit and ~170s of serial chrome work on single shards.
  it("packs both serial and parallel CLI files within 1.2x of an even 3-shard split", async () => {
    const vitest = await createVitest("test", { root: ROOT, watch: false });
    try {
      const files = await vitest.globTestSpecifications();
      const shards = await Promise.all(
        Array.from({ length: SHARDS }, (_, i) => {
          vitest.config.shard = { index: i + 1, count: SHARDS };
          return new vitest.config.sequence.sequencer(vitest).shard(files);
        }),
      );
      const isSerial = (f: TestSpecification) =>
        (f.project.config as { fileParallelism?: boolean }).fileParallelism === false;

      expect(idsOf(shards.flat())).toEqual(idsOf(files));

      for (const serial of [true, false]) {
        const subset = files.filter((f) => isSerial(f) === serial);
        const total = subset.reduce(
          (sum, f) => sum + cliSeconds(fileId(ROOT, f.moduleId), serial),
          0,
        );
        const shardTotals = shards.map((s) =>
          s
            .filter((f) => isSerial(f) === serial)
            .reduce((sum, f) => sum + cliSeconds(fileId(ROOT, f.moduleId), serial), 0),
        );
        const maxSingle = Math.max(
          0,
          ...subset.map((f) => cliSeconds(fileId(ROOT, f.moduleId), serial)),
        );
        const budget = Math.max((total / SHARDS) * 1.2, maxSingle);
        expect(Math.max(...shardTotals)).toBeLessThanOrEqual(budget);
      }
    } finally {
      await vitest.close();
    }
  }, 60_000);

  it("normalizes Windows and POSIX paths to relative forward-slash ids", () => {
    expect(fileId("C:\\hf\\packages\\cli", "C:\\hf\\packages\\cli\\src\\a.test.ts")).toBe(
      "src/a.test.ts",
    );
    expect(fileId("/hf/packages/cli", "/hf/packages/cli/src/a.test.ts")).toBe("src/a.test.ts");
  });

  it("sorts slowest files first within each project group when unshuffled", async () => {
    const files = [
      spec("src/commands/init.test.ts", false, 1),
      spec("src/timeline/timeline.e2e.test.ts", false, 1),
      spec("src/utils/checkSweep.chromium.test.ts", true, 2),
      spec("src/unknown-fast.test.ts", false, 1),
    ];
    const sorted = await sequencer({ sequence: { shuffle: false } }).sort(files);
    expect(sorted.map((f) => fileId(ROOT, f.moduleId))).toEqual([
      "src/timeline/timeline.e2e.test.ts",
      "src/commands/init.test.ts",
      "src/unknown-fast.test.ts",
      "src/utils/checkSweep.chromium.test.ts",
    ]);
  });

  it("shuffles deterministically by seed when asked", async () => {
    const files = Array.from({ length: 20 }, (_, i) => spec(`src/f${i}.test.ts`, false));
    const order = (seed: number) =>
      sequencer({ sequence: { shuffle: true, seed } })
        .sort(files)
        .then((sorted) => sorted.map((f) => fileId(ROOT, f.moduleId)));

    expect(await order(7)).toEqual(await order(7));
    expect(await order(7)).not.toEqual(await order(8));
    expect([...(await order(7))].sort()).toEqual(idsOf(files));
  });
});
