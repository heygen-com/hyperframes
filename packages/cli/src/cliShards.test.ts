import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createVitest, type TestSpecification, type Vitest } from "vitest/node";
import { CliTimeSequencer, cliFileId, cliSeconds } from "../scripts/cliShards";
import timings from "../scripts/cliTimings.json";

const ROOT = resolve(import.meta.dirname, "..");

const makeSpec = (id: string, serial: boolean, groupOrder: number) =>
  ({
    moduleId: resolve(ROOT, id),
    project: { config: { fileParallelism: !serial, sequence: { groupOrder } } },
  }) as unknown as TestSpecification;

const makeSequencer = (config: object) =>
  new CliTimeSequencer({
    config: { root: ROOT, sequence: {}, ...config },
  } as unknown as Vitest);

const idsOf = (files: TestSpecification[]) => files.map((f) => cliFileId(ROOT, f.moduleId)).sort();

const isSerial = (spec: TestSpecification) =>
  (spec.project.config as { fileParallelism?: boolean }).fileParallelism === false;

describe("CliTimeSequencer", () => {
  it("partitions every CLI test file into exactly one shard and balances serial and unit work for 3 and 4 shards", async () => {
    const vitest = await createVitest("test", { root: ROOT, watch: false });
    try {
      const files = await vitest.globTestSpecifications();
      for (const count of [3, 4]) {
        const shards = await Promise.all(
          Array.from({ length: count }, (_, i) => {
            vitest.config.shard = { index: i + 1, count };
            return new vitest.config.sequence.sequencer(vitest).shard(files);
          }),
        );
        expect(idsOf(shards.flat())).toEqual(idsOf(files));

        for (const serial of [false, true]) {
          const loads = shards.map((shard) =>
            shard
              .filter((spec) => isSerial(spec) === serial)
              .reduce((sum, spec) => sum + cliSeconds(cliFileId(ROOT, spec.moduleId), serial), 0),
          );
          expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(15);
        }

        const shard1Ids = new Set(idsOf(shards[0]!));
        expect(
          shard1Ids.has("src/timeline/timeline.e2e.test.ts") &&
            shard1Ids.has("src/utils/checkSweep.chromium.test.ts"),
        ).toBe(false);
      }
    } finally {
      await vitest.close();
    }
  }, 60_000);

  it("uses sensible fallback weights for unmeasured unit and serial files", () => {
    const slowest = Math.max(...Object.values(timings));
    const unitFallback = cliSeconds("src/unmeasuredUnit.test.ts", false);
    const serialFallback = cliSeconds("src/unmeasured.chromium.test.ts", true);

    expect(unitFallback).toBeGreaterThan(0);
    expect(unitFallback).toBeLessThan(1);
    expect(serialFallback).toBeGreaterThan(unitFallback);
    expect(serialFallback).toBeLessThan(slowest / 4);
  });

  it("normalizes Windows and POSIX module paths relative to package root", () => {
    expect(cliFileId("C:\\repo\\packages\\cli", "C:\\repo\\packages\\cli\\src\\a.test.ts")).toBe(
      "src/a.test.ts",
    );
    expect(cliFileId("/repo/packages/cli", "/repo/packages/cli/src/a.test.ts")).toBe(
      "src/a.test.ts",
    );
  });

  it("orders slowest files first within each groupOrder and shuffles deterministically when requested", async () => {
    const files = [
      makeSpec("src/fast.test.ts", false, 1),
      makeSpec("src/timeline/timeline.e2e.test.ts", false, 1),
      makeSpec("src/utils/checkSweep.chromium.test.ts", true, 2),
      makeSpec("src/cli.agentMode.test.ts", true, 3),
    ];

    const sorted = await makeSequencer({}).sort(files);
    expect(sorted.map((f) => cliFileId(ROOT, f.moduleId))).toEqual([
      "src/timeline/timeline.e2e.test.ts",
      "src/fast.test.ts",
      "src/utils/checkSweep.chromium.test.ts",
      "src/cli.agentMode.test.ts",
    ]);

    const shuffledA = await makeSequencer({ sequence: { shuffle: true, seed: 42 } }).sort(files);
    const shuffledB = await makeSequencer({ sequence: { shuffle: true, seed: 42 } }).sort(files);
    expect(shuffledA.map((f) => f.moduleId)).toEqual(shuffledB.map((f) => f.moduleId));
    expect(idsOf(shuffledA)).toEqual(idsOf(files));
  });

  // fails without the fix: timeline.e2e.test.ts spawns concurrent bun CLIs inside unit and starves ffmpeg tests.
  it("isolates heavy CLI-spawning suites in the serial spawn project", async () => {
    const vitest = await createVitest("test", { root: ROOT, watch: false });
    try {
      const files = await vitest.globTestSpecifications();
      for (const id of ["src/cli.agentMode.test.ts", "src/timeline/timeline.e2e.test.ts"]) {
        const spec = files.find((file) => cliFileId(ROOT, file.moduleId) === id);
        expect(spec, `${id} must be collected by Vitest`).toBeDefined();
        expect(spec!.project.name).toBe("spawn");
        expect(isSerial(spec!)).toBe(true);
      }
    } finally {
      await vitest.close();
    }
  }, 60_000);
});
