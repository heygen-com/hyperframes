import { describe, expect, it } from "vitest";
import timings from "../scripts/engineTimings.json";
import { engineFileId, engineSeconds, packByMeasuredTime } from "../scripts/engineShards";

describe("engineShards", () => {
  it("partitions every measured unit and browser file into exactly one shard with tight balance", () => {
    const entries = Object.keys(timings).map((id) => ({ id }));
    const unit = entries.filter((e) => !e.id.includes(".browser."));
    const browser = entries.filter((e) => e.id.includes(".browser."));

    for (const group of [unit, browser]) {
      const s1 = packByMeasuredTime(group, 1, 2, (e) => engineSeconds(e.id));
      const s2 = packByMeasuredTime(group, 2, 2, (e) => engineSeconds(e.id));
      const seen = [...s1, ...s2].map((e) => e.id).sort();
      expect(seen).toEqual(group.map((e) => e.id).sort());
      const load1 = s1.reduce((sum, e) => sum + engineSeconds(e.id), 0);
      const load2 = s2.reduce((sum, e) => sum + engineSeconds(e.id), 0);
      expect(Math.abs(load1 - load2)).toBeLessThan(10);
    }

    const u1 = new Set(packByMeasuredTime(unit, 1, 2, (e) => engineSeconds(e.id)).map((e) => e.id));
    expect(
      u1.has("src/services/videoFrameExtractor.vfr.test.ts") !==
        u1.has("src/services/audioFxRender.test.ts"),
    ).toBe(true);
  });

  it("defaults unmeasured files to the median rather than the slowest file", () => {
    const maxMeasured = Math.max(...Object.values(timings));
    const fallback = engineSeconds("src/services/unmeasuredNewFile.test.ts");
    expect(fallback).toBeGreaterThan(0);
    expect(fallback).toBeLessThan(maxMeasured / 4);
  });

  it("normalizes Windows and POSIX module paths relative to package root", () => {
    expect(
      engineFileId("C:\\repo\\packages\\engine", "C:\\repo\\packages\\engine\\src\\a.test.ts"),
    ).toBe("src/a.test.ts");
    expect(engineFileId("/repo/packages/engine", "/repo/packages/engine/src/a.test.ts")).toBe(
      "src/a.test.ts",
    );
  });
});
