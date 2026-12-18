import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createVitest, type TestSpecification, type Vitest } from "vitest/node";
import { BrowserTimeSequencer, browserSeconds, fileId } from "./browserShards";

const ROOT = resolve(import.meta.dirname, "..");
const SHARDS = 3;
const spec = (id: string, oneAtATime: boolean) =>
  ({
    moduleId: resolve(ROOT, id),
    project: { config: { fileParallelism: !oneAtATime } },
  }) as unknown as TestSpecification;
const sequencer = (config: object) =>
  new BrowserTimeSequencer({
    config: { root: ROOT, sequence: {}, ...config },
  } as unknown as Vitest);
const shardsOf = (files: TestSpecification[]) =>
  Promise.all(
    Array.from({ length: SHARDS }, (_, i) =>
      sequencer({ shard: { index: i + 1, count: SHARDS } }).shard(files),
    ),
  );
const idsOf = (files: TestSpecification[]) => files.map((f) => fileId(ROOT, f.moduleId)).sort();

describe("BrowserTimeSequencer", () => {
  // fails without the fix: the even split by path hash gives one shard 176 of the browser files' 334 s.
  it("plans no shard of Studio's own tests over a third of the browser files' time, give or take the longest", async () => {
    const vitest = await createVitest("test", { root: ROOT, watch: false });
    try {
      const files = await vitest.globTestSpecifications();
      const shards = await Promise.all(
        Array.from({ length: SHARDS }, (_, i) => {
          vitest.config.shard = { index: i + 1, count: SHARDS };
          return new vitest.config.sequence.sequencer(vitest).shard(files);
        }),
      );
      const browser = (ids: string[]) => ids.filter((id) => id.endsWith(".browser.test.ts"));
      const ids = browser(idsOf(files));
      const seconds = shards.map((s) =>
        browser(idsOf(s)).reduce((sum, id) => sum + browserSeconds(id), 0),
      );
      const total = ids.reduce((sum, id) => sum + browserSeconds(id), 0);
      const budget = Math.max((total / SHARDS) * 1.2, ...ids.map(browserSeconds));

      expect(idsOf(shards.flat())).toEqual(idsOf(files));
      expect(Math.max(...seconds)).toBeLessThanOrEqual(budget);
    } finally {
      await vitest.close();
    }
  }, 60_000);

  // fails without the fix: unmeasured files defaulted to the ~80 s max, starving shard 1 and overloading shards 2-3.
  it("estimates an unmeasured browser file by the median rather than the slowest file", () => {
    expect(browserSeconds("src/unmeasured.browser.test.ts")).toBeLessThan(15);
    expect(browserSeconds("src/components/desktop-card/auroraRing.browser.test.ts")).toBeLessThan(
      5,
    );
  });

  // fails without the fix: on Windows a file's id kept its backslashes, so no browser file found its measured time.
  it("names a file by its path from the root with / on every platform", () => {
    expect(
      fileId("C:\\hf\\packages\\studio", "C:\\hf\\packages\\studio\\src\\a.browser.test.ts"),
    ).toBe("src/a.browser.test.ts");
    expect(fileId("/hf/packages/studio", "/hf/packages/studio/src/a.browser.test.ts")).toBe(
      "src/a.browser.test.ts",
    );
  });

  it("splits the files that run in parallel evenly, each into one shard", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `src/f${i}.test.ts`);
    const shards = await shardsOf(ids.map((id) => spec(id, false)));

    expect(shards.map((files) => files.length).sort()).toEqual([3, 3, 4]);
    expect(idsOf(shards.flat())).toEqual([...ids].sort());
  });

  it("shuffles by the seed when asked, keeping every file", async () => {
    const files = Array.from({ length: 20 }, (_, i) => spec(`src/f${i}.test.ts`, false));
    const order = (seed: number) =>
      sequencer({ sequence: { shuffle: true, seed } })
        .sort(files)
        .then(idsOrder);
    const idsOrder = (sorted: TestSpecification[]) => sorted.map((f) => fileId(ROOT, f.moduleId));

    expect(await order(7)).toEqual(await order(7));
    expect(await order(7)).not.toEqual(await order(8));
    expect([...(await order(7))].sort()).toEqual(idsOf(files));
  });
});
