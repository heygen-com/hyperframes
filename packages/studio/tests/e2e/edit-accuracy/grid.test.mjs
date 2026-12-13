import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import baseline from "./baseline.json" with { type: "json" };
import parity from "../../sealed-parity/manifest.json" with { type: "json" };
import timings from "./timings.json" with { type: "json" };
import {
  FIXTURE_CDN,
  buildGrid,
  expectedSeconds,
  localAsset,
  shardCases,
  writeFixture,
} from "./grid.mjs";
import { slowRunner } from "./report.mjs";

function fixtureUrls(spec) {
  const dir = mkdtempSync(join(tmpdir(), "edit-bench-urls-"));
  writeFixture(spec, dir);
  const pages = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".html"));
  const urls = pages.flatMap((f) =>
    [...readFileSync(join(dir, String(f)), "utf8").matchAll(/https?:\/\/[^"'\s)]+/g)].map(
      (m) => m[0],
    ),
  );
  rmSync(dir, { recursive: true });
  return urls;
}

// Only the CDN host is intercepted, so a mapped URL anywhere else would still reach the network.
const servedLocally = (url) => url.startsWith(FIXTURE_CDN) && localAsset(url) !== undefined;

describe("grid fixtures", () => {
  it("reference only URLs the bench serves from the repo", () => {
    const unserved = buildGrid("full")
      .flatMap(fixtureUrls)
      .filter((url) => !servedLocally(url));
    expect([...new Set(unserved)]).toEqual([]);
  }, 30_000);
});

describe("grid size", () => {
  it("holds 751 cases, 286 of them in the pull request slice (including plain root zoom-50), each id once", () => {
    const full = buildGrid("full");
    expect(full).toHaveLength(751);
    expect(new Set(full.map((c) => c.id)).size).toBe(751);
    const pr = buildGrid("pr");
    expect(pr).toHaveLength(286);
    expect(pr.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        "move-none-px-r0-root-z50",
        "pathpause-none-px-r0-root-z50",
        "pathstray-none-px-r0-root-z50",
      ]),
    );
  });
});

describe("shards", () => {
  const seconds = (cases) => cases.reduce((sum, c) => sum + (timings[c.id] ?? 0), 0);

  it.each([
    ["full", 30],
    ["pr", 15],
  ])(
    "put each %s case in one of %i shards, all within one case's time of each other",
    (grid, shards) => {
      const cases = buildGrid(grid);
      const split = Array.from({ length: shards }, (_, i) => shardCases(cases, i + 1, shards));
      expect(
        split
          .flat()
          .map((c) => c.id)
          .sort(),
      ).toEqual(cases.map((c) => c.id).sort());
      const times = split.map(seconds);
      const slowestCase = Math.max(...cases.map((c) => timings[c.id] ?? 0));
      expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(slowestCase);
    },
  );

  // Each shard starts with its slowest cases; 1.68x is the slowest runner seen across 100 merge-queue shards.
  it.each([
    ["full", 30],
    ["pr", 15],
  ])(
    "let every %s shard of %i start its slowest cases on a 1.68x runner without a slow stop",
    (grid, shards) => {
      const cases = buildGrid(grid);
      for (let i = 1; i <= shards; i++) {
        const first = shardCases(cases, i, shards).map((c) => ({
          id: c.id,
          seconds: 1.68 * expectedSeconds(c),
        }));
        expect(slowRunner(first, expectedSeconds)).toBeNull();
        const slow = first.map((r) => ({ ...r, seconds: r.seconds * 2 }));
        expect(slowRunner(slow, expectedSeconds)).not.toBeNull();
      }
    },
  );

  it("still run a case with no timing", () => {
    const cases = buildGrid("pr");
    const untimed = Object.fromEntries(
      Object.entries(timings).filter(([id]) => id !== cases[0].id),
    );
    const split = [1, 2, 3].flatMap((i) => shardCases(cases, i, 3, untimed));
    expect(split.filter((c) => c.id === cases[0].id)).toHaveLength(1);
  });
});

describe("the scale-resize parity row", () => {
  const { cases } = parity.rows.find((r) => r.id === "scale-resize").tests[0];
  const resizes = (c) => [c, ...(c.steps ?? [])].some((s) => s.gesture === "resize");
  const scaled = buildGrid("full").filter((c) => c.gsap === "scale" && resizes(c));

  it("reads every case that resizes a scaled layer, a second resize of one included, and no other", () => {
    const read = buildGrid("full").filter((c) => new RegExp(cases).test(c.id));
    expect(read.map((c) => c.id).sort()).toEqual(scaled.map((c) => c.id).sort());
  });

  it("finds each of them in the banked baseline", () => {
    expect(scaled.map((c) => c.id).filter((id) => !Object.hasOwn(baseline.cases, id))).toEqual([]);
  });
});
